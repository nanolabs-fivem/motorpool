// Finds the code editors on this PC, works out which one the user chose, and opens a folder in it.
import { spawn } from 'node:child_process'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { EditorChoice, EditorList } from '@shared/domain'
import { AppError, isErrno, messageOf } from './errors'

/** Where Windows installs programs. One that is not set is skipped. */
export interface ProgramFolders {
  /** `%LOCALAPPDATA%\Programs`: installed for one user. */
  user?: string
  /** `%ProgramFiles%`: installed for everyone. */
  machine?: string
  /** `%ProgramFiles(x86)%`: 32-bit programs. */
  machine32?: string
}
export interface Editor {
  name: string
  exe: string
  /** Go before the folder. */
  args: string[]
}
interface KnownEditor {
  id: string
  name: string
  /** Tried in order. A `*` stands for the version in a folder name; the newest version of all of those wins. */
  places: [keyof ProgramFolders, string][]
  args?: string[]
}

const perUserOrMachine = (path: string): KnownEditor['places'] => [['user', path], ['machine', path]]
/** The installer names the folder after the product and its version. Toolbox leaves the version out. */
const jetBrains = (exe: string, ...products: string[]): KnownEditor['places'] =>
  products.flatMap((product): KnownEditor['places'] => [['user', join(`${product}*`, 'bin', exe)], ['machine', join('JetBrains', `${product}*`, 'bin', exe)]])

/** The first one that is installed is used when the user has not chosen. */
const KNOWN: KnownEditor[] = [
  { id: 'vscode', name: 'Visual Studio Code', places: perUserOrMachine('Microsoft VS Code\\Code.exe') },
  // Not bin\zed.exe: that is the terminal helper. Zed.exe passes the folder on by itself when Zed is already running.
  { id: 'zed', name: 'Zed', places: [['user', 'Zed\\Zed.exe']] },
  { id: 'vscode-insiders', name: 'Visual Studio Code Insiders', places: perUserOrMachine('Microsoft VS Code Insiders\\Code - Insiders.exe') },
  { id: 'vscodium', name: 'VSCodium', places: perUserOrMachine('VSCodium\\VSCodium.exe') },
  { id: 'cursor', name: 'Cursor', places: perUserOrMachine('cursor\\Cursor.exe') },
  // Windsurf was renamed. An updated one keeps its old folder until the full installer runs again.
  { id: 'windsurf', name: 'Devin Desktop (Windsurf)', places: ['Devin\\Devin.exe', 'Windsurf\\Devin.exe'].flatMap(perUserOrMachine) },
  { id: 'sublime-text', name: 'Sublime Text', places: [['machine', 'Sublime Text\\subl.exe'], ['machine32', 'Sublime Text\\subl.exe']] },
  // Without the last flag it opens every file in the folder. A window that is already open ignores that flag, so it gets its own.
  { id: 'notepad-plus-plus', name: 'Notepad++', places: [['machine', 'Notepad++\\notepad++.exe'], ['machine32', 'Notepad++\\notepad++.exe']], args: ['-multiInst', '-nosession', '-openFoldersAsWorkspace'] },
  { id: 'webstorm', name: 'WebStorm', places: jetBrains('webstorm64.exe', 'WebStorm') },
  { id: 'intellij-idea', name: 'IntelliJ IDEA', places: jetBrains('idea64.exe', 'IntelliJ IDEA') },
  { id: 'phpstorm', name: 'PhpStorm', places: jetBrains('phpstorm64.exe', 'PhpStorm') },
  { id: 'rider', name: 'JetBrains Rider', places: jetBrains('rider64.exe', 'JetBrains Rider', 'Rider') }
]

/** The known editors on this PC, in the order of the list above, and the name of the chosen one if it is gone. */
export async function editorList(choice: EditorChoice | null, folders: ProgramFolders): Promise<EditorList> {
  const [installed, chosen] = await Promise.all([findAll(folders), choice && locate(choice, folders)])
  return { installed: installed.map(({ id, name }) => ({ id, name })), missing: chosen && !chosen.editor ? chosen.name : null }
}

/** The editor to start. One that was chosen and is gone is an error, never a reason to start another. */
export async function editorFor(choice: EditorChoice | null, folders: ProgramFolders): Promise<Editor> {
  if (!choice) {
    const [first] = await findAll(folders)
    if (!first) throw new AppError('no-editor', 'No code editor was found on this PC. Pick a program in Settings.')
    return first
  }
  const { editor, gone } = await locate(choice, folders)
  if (!editor) throw new AppError('no-editor', gone)
  return editor
}

/** Looks for the chosen editor. `gone` says what is wrong when it is not there. */
async function locate(choice: EditorChoice, folders: ProgramFolders): Promise<{ name: string; editor: Editor | null; gone: string }> {
  if (choice.type === 'custom') {
    const { exe } = choice
    const name = basename(exe)
    return { name, editor: (await isProgram(exe)) ? { name, exe, args: [] } : null, gone: `${exe} is no longer there. Pick another editor in Settings.` }
  }
  const known = KNOWN.find((k) => k.id === choice.id)
  if (!known) return { name: choice.id, editor: null, gone: `This version of Motorpool does not know the editor "${choice.id}". Pick another one in Settings.` }
  return { name: known.name, editor: await find(known, folders), gone: `${known.name} is no longer on this PC. Pick another editor in Settings.` }
}

/** Resolves once the editor has started. It keeps running when Motorpool closes. */
export async function openFolder({ name, exe, args }: Editor, folder: string): Promise<void> {
  try {
    await new Promise<void>((started, failed) => {
      // Not started in the server's folder, or in ours: Windows locks the folder a program was started in.
      const child = spawn(exe, [...args, folder], { cwd: dirname(exe), detached: true, stdio: 'ignore' })
      child.once('spawn', started).once('error', failed)
      child.unref()
    })
  } catch (e) {
    throw new AppError('no-editor', `${name} could not be started. ${whyNot(e)}`)
  }
}

function whyNot(e: unknown): string {
  if (isErrno(e, 'EACCES')) return 'Windows did not allow it.'
  if (isErrno(e, 'ENOENT')) return 'It is no longer there.'
  // What Windows says about a file that is not a working program has no code of its own.
  if (isErrno(e, 'UNKNOWN') || isErrno(e, 'EFTYPE')) return 'The file is damaged or is not a Windows program.'
  return messageOf(e)
}

const findAll = async (folders: ProgramFolders) => (await Promise.all(KNOWN.map((known) => find(known, folders)))).filter((e) => e !== null)

async function find({ id, name, places, args = [] }: KnownEditor, folders: ProgramFolders): Promise<(Editor & { id: string }) | null> {
  let best: { exe: string; version: number[] } | null = null
  for (const [base, path] of places) {
    const root = folders[base]
    if (!root) continue
    const versioned = path.includes('*')
    for (const exe of versioned ? await matches(root, path) : [join(root, path)]) {
      if (!(await isProgram(exe))) continue
      if (!versioned) return { id, name, exe, args }
      const version = await versionOf(exe)
      if (!best || isNewer(version, best.version)) best = { exe, version }
    }
  }
  return best && { id, name, exe: best.exe, args }
}

/** Fills in the `*`, which is always at the end of one folder name. */
async function matches(root: string, pattern: string): Promise<string[]> {
  const [before = '', after = ''] = pattern.split('*')
  const start = join(root, before)
  const names = await readdir(dirname(start)).catch(() => [])
  return names.filter((n) => n.toLowerCase().startsWith(basename(start).toLowerCase())).map((n) => join(dirname(start), n, after))
}

/** The build number JetBrains writes next to `bin`. The folder name can't be used: Toolbox leaves the version out of it. */
async function versionOf(exe: string): Promise<number[]> {
  try {
    const { buildNumber } = JSON.parse(await readFile(join(dirname(exe), '..', 'product-info.json'), 'utf8')) as { buildNumber?: unknown }
    return String(buildNumber).split('.').map((part) => Number(part) || 0)
  } catch {
    return []
  }
}
function isNewer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference) return difference > 0
  }
  return false
}

/** Does not follow links, because programs from the Microsoft Store are links that Windows only lets you start. */
const isProgram = (path: string): Promise<boolean> => lstat(path).then((s) => !s.isDirectory(), () => false)
