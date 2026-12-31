// Tests finding editors, following the user's choice, starting one, and keeping the choice in the settings file.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { SettingsPatch } from '@shared/domain'
import { editorFor, editorList, openFolder } from '../src/main/core/editors'
import { harness } from './helpers/app'
import { tmp } from './helpers/tmp'

/** A PC with these programs. Paths start with `user`, `machine` or `machine32`. */
async function pc(...programs: string[]) {
  const dir = await tmp()
  const install = async (path: string, build?: string): Promise<string> => {
    const exe = join(dir, path)
    await mkdir(dirname(exe), { recursive: true })
    await writeFile(exe, '')
    if (build) await writeFile(join(dirname(exe), '..', 'product-info.json'), JSON.stringify({ buildNumber: build }))
    return exe
  }
  for (const path of programs) await install(path)
  return { dir, install, folders: { user: join(dir, 'user'), machine: join(dir, 'machine'), machine32: join(dir, 'machine32') } }
}
const VSCODE = 'user/Microsoft VS Code/Code.exe'
const ZED = 'user/Zed/Zed.exe'
const known = (id: string) => ({ type: 'known' as const, id })
const installedEditors = async (folders: Parameters<typeof editorList>[1]) => (await editorList(null, folders)).installed

it('starts the first editor in the list when none is chosen, and VS Code comes first', async () => {
  const { dir, folders, install } = await pc(ZED, 'machine/Notepad++/notepad++.exe')
  expect(await installedEditors(folders)).toEqual([{ id: 'zed', name: 'Zed' }, { id: 'notepad-plus-plus', name: 'Notepad++' }])
  expect(await editorFor(null, folders)).toMatchObject({ name: 'Zed', exe: join(dir, ZED) })

  await install(VSCODE)
  expect((await installedEditors(folders))[0]).toEqual({ id: 'vscode', name: 'Visual Studio Code' })
  expect(await editorFor(null, folders)).toMatchObject({ exe: join(dir, VSCODE) })
  expect(await editorFor(known('zed'), folders)).toMatchObject({ exe: join(dir, ZED) })
})

it('says what to do when there is no editor, also when Windows names no program folders', async () => {
  const { folders } = await pc()
  for (const none of [folders, {}]) {
    expect(await installedEditors(none)).toEqual([])
    await expect(editorFor(null, none)).rejects.toMatchObject({ code: 'no-editor', message: expect.stringContaining('Pick a program in Settings') })
  }
})

it('names a chosen editor that is gone, and never starts another one instead', async () => {
  const { dir, folders, install } = await pc(VSCODE)
  const custom = { type: 'custom' as const, exe: join(dir, 'Gone Editor.exe') }
  const cases = [[known('cursor'), 'Cursor', 'Cursor'], [known('from-a-newer-version'), 'from-a-newer-version', 'from-a-newer-version'], [custom, 'Gone Editor.exe', custom.exe]] as const
  for (const [choice, missing, named] of cases) {
    expect(await editorList(choice, folders)).toEqual({ installed: [{ id: 'vscode', name: 'Visual Studio Code' }], missing })
    await expect(editorFor(choice, folders)).rejects.toMatchObject({ code: 'no-editor', message: expect.stringMatching(/in Settings\.$/) })
    await expect(editorFor(choice, folders)).rejects.toThrow(named)
  }

  const cursor = await install('user/cursor/Cursor.exe')
  await install('Gone Editor.exe')
  expect((await editorList(known('cursor'), folders)).missing).toBeNull()
  expect(await editorFor(known('cursor'), folders)).toMatchObject({ exe: cursor })
  expect((await editorList(custom, folders)).missing).toBeNull()
  expect(await editorFor(custom, folders)).toEqual({ name: 'Gone Editor.exe', exe: custom.exe, args: [] })
})

it('names nothing as missing when none is chosen, even with no editor on the PC', async () => {
  const { folders } = await pc()
  expect(await editorList(null, folders)).toEqual({ installed: [], missing: null })
})

it('takes the newest JetBrains build, wherever it is installed', async () => {
  const { folders, install } = await pc('machine/JetBrains/WebStorm 2027.1/readme.txt')
  await install('machine/JetBrains/WebStorm 2025.3/bin/webstorm64.exe', '253.30387.83')
  const newest = await install('machine/JetBrains/WebStorm 2026.3.2/bin/webstorm64.exe', '263.10005.87')
  await install('user/WebStorm/bin/webstorm64.exe', '263.9005.87')
  expect(await installedEditors(folders)).toEqual([{ id: 'webstorm', name: 'WebStorm' }])
  expect(await editorFor(known('webstorm'), folders)).toMatchObject({ exe: newest })

  const toolbox = await install('user/WebStorm/bin/webstorm64.exe', '271.1.1')
  expect(await editorFor(known('webstorm'), folders)).toMatchObject({ exe: toolbox })
  await rm(join(dirname(toolbox), '..', 'product-info.json'))
  expect(await editorFor(known('webstorm'), folders)).toMatchObject({ exe: newest })
})

it('hands the editor its own arguments and then the folder as one more', async () => {
  const { dir, folders } = await pc('machine32/Notepad++/notepad++.exe')
  expect(await editorFor(known('notepad-plus-plus'), folders)).toMatchObject({ args: ['-multiInst', '-nosession', '-openFoldersAsWorkspace'] })

  const folder = join(dir, 'my server & co %PATH%')
  const out = join(dir, 'args.json')
  const script = join(dir, 'editor.cjs')
  await writeFile(script, `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(`${out}.tmp`)}, JSON.stringify(process.argv.slice(2))); fs.renameSync(${JSON.stringify(`${out}.tmp`)}, ${JSON.stringify(out)})`)
  await openFolder({ name: 'Stand-in', exe: process.execPath, args: [script, '--flag'] }, folder)
  await expect.poll(() => readFile(out, 'utf8').catch(() => ''), { timeout: 10_000 }).not.toBe('')
  expect(JSON.parse(await readFile(out, 'utf8'))).toEqual(['--flag', folder])
})

it('says in plain words why an editor did not start', async () => {
  const { dir } = await pc('empty.exe')
  await writeFile(join(dir, 'broken.exe'), 'not a program')
  const damaged = 'Broken could not be started. The file is damaged or is not a Windows program.'
  for (const [file, message] of [['empty.exe', damaged], ['broken.exe', damaged], ['gone.exe', 'Broken could not be started. It is no longer there.']] as const) {
    await expect(openFolder({ name: 'Broken', exe: join(dir, file), args: [] }, dir)).rejects.toMatchObject({ code: 'no-editor', message })
  }
})

it('reads settings from before editors could be chosen, and keeps the choice when another one is saved', async () => {
  const dir = await tmp()
  const appDir = join(dir, 'app')
  await mkdir(appDir)
  const old = { serversDir: 'C:\\s', artifactsDir: 'C:\\a', backupsDir: 'C:\\b', stopGraceSeconds: 20, databaseHost: '127.0.0.1', databasePort: 3306, databaseBinDir: null, agents: 'read' }
  await writeFile(join(appDir, 'settings.json'), JSON.stringify({ version: 1, data: old }))
  const first = await harness(dir)
  expect(await first.h['settings.get'](undefined)).toMatchObject({ editor: null, stopGraceSeconds: 20, agents: 'read' })
  expect(await first.h['app.notices'](undefined)).toEqual([])
  expect((await readdir(appDir)).filter((f) => f.includes('damaged'))).toEqual([])

  // An id from a newer version must not cost the user their other settings.
  await first.h['settings.update']({ editor: known('from-a-newer-version') })
  await first.h['settings.update'](SettingsPatch.parse({ stopGraceSeconds: 30 }))
  const { h } = await harness(dir)
  expect(await h['settings.get'](undefined)).toMatchObject({ editor: known('from-a-newer-version'), stopGraceSeconds: 30, agents: 'read' })
})
