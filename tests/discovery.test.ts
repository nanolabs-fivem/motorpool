import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { addServer, allow, ask, statusOf, until } from './helpers/agents'
import { fakeFx, harness } from './helpers/app'
import { harbour, named, type App } from './helpers/harbour'

const read = async (x: App) => JSON.parse(await readFile(join(x.dir, 'app', 'discovery.json'), 'utf8')) as { version: number; servers: Record<string, any>[] }

it('waits for the first look, follows every change, and is right after quitting', async () => {
  const x = await harness(undefined, { command: fakeFx })
  const { id, rootDir } = await addServer(x, 'a', 30141)
  await x.app.publish()
  expect(existsSync(join(x.dir, 'app', 'discovery.json'))).toBe(false)
  await x.app.observe()
  await until(() => existsSync(join(x.dir, 'app', 'discovery.json')))
  expect(await read(x)).toEqual({
    version: 1,
    servers: [{ id, name: 'a', launch: 'fxserver', status: 'stopped', port: 30141, rootDir, dataDir: rootDir, worktreeOf: null, log: join(x.dir, 'app', 'logs', `${id}.log`), cfgs: [join(rootDir, 'server.cfg')] }]
  })
  await x.h['servers.start']({ id })
  await until(async () => (await read(x)).servers[0]!.status === 'running')
  await x.app.close()
  expect((await read(x)).servers[0]!.status).toBe('stopped')
})
it('names the run cfgs of a worktree server in order, and never holds a secret', async () => {
  const x = await harness(undefined, { command: fakeFx })
  const d = await harbour(x)
  const key = await x.h['keys.add']({ label: 'planted_label', key: 'cfxk_planted_own' })
  await d.pick({ port: 30142, licenseKeyId: key.id })
  const s = await named(x, 'Ferry')
  await addServer(x, 'plain', 30143)
  await x.h['servers.update']({ id: s.id, patch: { notes: 'planted_notes' } })
  await x.app.observe()
  await x.h['servers.start']({ id: s.id })
  await until(() => statusOf(x, s.id) === 'running')
  await until(async () => (await read(x)).servers.find((o) => o.id === s.id)?.status === 'running')
  const run = join(x.dir, 'app', 'worktrees', s.id, 'run')
  const found = await read(x)
  expect(found.servers.find((o) => o.id === s.id)).toMatchObject({ worktreeOf: d.parent.id, port: 30142, dataDir: join(d.ferry, 'server-data'), cfgs: ['main.cfg', '0.cfg', '1.cfg', '2.cfg'].map((f) => join(run, f)) })
  await allow(x, 'read')
  const listed = await ask(x, 'list_servers', { folder: d.ferry })
  expect(listed).toMatchObject({ ok: true, value: { here: { id: s.id } } })
  for (const text of [JSON.stringify(found), JSON.stringify(listed)]) expect(text).not.toMatch(/planted|cfxk_|mysql|live|motorpool\.cfg|steam/)
  expect(JSON.stringify(listed)).not.toContain('cfgs')
  await x.app.close()
})
