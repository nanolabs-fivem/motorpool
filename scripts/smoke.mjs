// Drives the built app against a copy of a real server. The source folder is only read.
import { _electron } from 'playwright-core'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const source = process.env.SMOKE_SOURCE
const artifactsDir = process.env.SMOKE_ARTIFACTS
if (!source || !artifactsDir) throw new Error('Set SMOKE_SOURCE to a server folder and SMOKE_ARTIFACTS to an artifact library.')
const root = mkdtempSync(join(tmpdir(), 'motorpool-smoke-'))
const data = join(root, 'data')
mkdirSync(data)
const settings = { serversDir: join(root, 'servers'), artifactsDir, backupsDir: join(root, 'backups'), stopGraceSeconds: 15, databaseHost: '127.0.0.1', databasePort: 3306, databaseBinDir: null }
writeFileSync(join(data, 'settings.json'), JSON.stringify({ version: 1, data: settings }))

const launch = () => _electron.launch({ args: ['.'], env: { ...process.env, MOTORPOOL_DATA: data } })
let app = await launch()
let page = await app.firstWindow()
const button = (name) => page.getByRole('button', { name, exact: true })
const state = (text, timeout = 90_000) => page.locator('.titlebar strong', { hasText: text }).waitFor({ timeout })
const row = (name) => page.locator('.item-main', { has: page.locator('b', { hasText: name }) })
const create = async (kind, name, more) => {
  await page.keyboard.press('Control+n')
  await page.locator('.sources label', { hasText: kind }).click()
  await page.getByLabel('Name', { exact: true }).fill(name)
  await more?.()
  await page.locator('button[type=submit]:not([aria-disabled])').waitFor()
  await button('Create server').click()
}
let failed = false
const step = async (name, run) => {
  if (failed) return
  try {
    await run()
    console.log('ok  ', name)
  } catch (e) {
    failed = true
    await page.screenshot({ path: join(tmpdir(), 'motorpool-smoke-failure.png') }).catch(() => {})
    console.log('FAIL', name, '\n', e.message, `\n Screenshot: ${join(tmpdir(), 'motorpool-smoke-failure.png')}`)
  }
}
const expect = (ok, what) => {
  if (!ok) throw new Error(what)
}

await step('create a blank server and explain why it cannot start', async () => {
  await page.getByText('No servers yet').waitFor()
  await create('Blank', 'Blank')
  await state('Stopped')
  await page.locator('.notice-row', { hasText: 'No licence key' }).waitFor()
})
await step('add an existing server without touching it', async () => {
  await app.evaluate(({ dialog }, dir) => void (dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] })), source)
  await page.keyboard.press('Control+o')
  await button('Pick a folder').click()
  await page.getByLabel('Name', { exact: true }).fill('Source')
  await button('Add 1 server').click()
  await row('Source').waitFor()
})
await step('copy it, start it, send a command, restart it', async () => {
  await create('Copy', 'Copied', () => page.getByLabel('Copy from').selectOption({ label: 'Source' }))
  await state('Stopped', 120_000)
  await button('Start').click()
  await state('Running')
  await page.getByLabel('Command').fill('version')
  await page.keyboard.press('Enter')
  await page.locator('.line-in', { hasText: 'version' }).waitFor()
  await button('Restart').click()
  await page.locator('.titlebar strong', { hasText: 'Running' }).waitFor({ state: 'detached' })
  await state('Running')
})
await step('quitting asks, and "Keep running" keeps it running', async () => {
  await app.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
    app.quit()
  })
  await page.waitForTimeout(1000)
  await state('Running')
})
await step('"Stop and quit" stops the server, then exits', async () => {
  const pid = Number(/PID\s*(\d+)/.exec(await page.locator('.facts').innerText())[1])
  const closed = app.waitForEvent('close', { timeout: 40_000 })
  await app.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
    app.quit()
  })
  await closed
  let alive = true
  try {
    process.kill(pid, 0)
  } catch {
    alive = false
  }
  expect(!alive, 'FXServer is still running after quitting')
})
await step('relaunch remembers everything, and teardown removes the folder', async () => {
  app = await launch()
  page = await app.firstWindow()
  await row('Copied').waitFor()
  await row('Blank').click()
  await button('More for Blank').click()
  await page.getByRole('menuitem', { name: 'Tear down' }).click()
  await page.locator('dialog button[type=submit]:not([aria-disabled])').click()
  await row('Blank').waitFor({ state: 'detached', timeout: 60_000 })
  expect(!existsSync(join(root, 'servers', 'blank')), 'The folder is still there')
})
await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
setTimeout(() => {
  // The copy holds the source's licence key, so it must not be left behind.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  process.exit(failed ? 1 : 0)
}, 1500)
