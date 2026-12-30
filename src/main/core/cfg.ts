import { readdir, readFile, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { CfgPath } from '@shared/domain'
import { isErrno } from './errors'
import { isInside, writeAtomic } from './fsx'

interface Token {
  text: string
  start: number
  end: number
}
export interface CfgFile {
  path: string
  lines: string[]
  /** The data folder it was found in. */
  base: string
}
export interface CfgTree {
  files: CfgFile[]
  /** exec targets that do not exist. FXServer warns and carries on, so do we. */
  missing: string[]
  /** exec targets we refuse to open. */
  refused: string[]
  /** What each exec text opened. Files inside a resource are in `inResources` instead. */
  targets: Map<string, CfgFile>
  /** Files run with `exec @resource/file.cfg`, which FXServer opens itself. */
  inResources: Set<CfgFile>
  /** `exec @...` texts that opened nothing we could find. FXServer may still find it. */
  unresolved: string[]
  /** True when there were more files than we are willing to read, so the tree is incomplete. */
  capped: boolean
}
export interface CfgFacts {
  ports: number[]
  hostname: string | null
  hasLicenseKey: boolean
  /** Database names found in connection strings. Never the string itself. */
  databases: string[]
}

/** FXServer splits on `;` outside quotes, and on any carriage return, before it looks at anything else, comments included. */
function segments(line: string): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = []
  let start = 0
  let quoted = false
  for (let i = 0; i <= line.length; i++) {
    if (line[i] === '"') quoted = !quoted
    const ends = i === line.length || line[i] === '\r' || (line[i] === ';' && !quoted)
    if (!ends) continue
    found.push({ start, end: i })
    start = i + 1
    if (line[i] === '\r') quoted = false
  }
  return found
}

/**
 * Splits one command into tokens with their positions, as FXServer does. `#` and `//` start a comment outside quotes,
 * and `/*` does so only as the very first thing.
 */
export function tokenize(line: string, from = 0, to = line.length): Token[] {
  const tokens: Token[] = []
  let i = from
  if (line.startsWith('/*', from)) return tokens
  while (i < to) {
    if (/\s/.test(line[i]!)) {
      i++
      continue
    }
    if (line[i] === '#' || line.startsWith('//', i)) break
    const start = i
    if (line[i] === '"') {
      do i++
      while (i < to && (line[i] !== '"' || (line[i - 1] === '\\' && i - 1 > start)))
      const text = line.slice(start + 1, i).replaceAll('\\"', '"')
      i = Math.min(i + 1, to)
      tokens.push({ text, start, end: i })
    } else {
      while (i < to && !/[\s"]/.test(line[i]!)) i++
      tokens.push({ text: line.slice(start, i), start, end: i })
    }
  }
  return tokens
}

/** True when FXServer may read a line differently from us, so that a command could hide in it. */
function isUnclear(line: string): boolean {
  // FXServer takes every control character for a space.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(line)) return true
  // It steps over JSON as a whole, even in a comment, so an escaped quote in there does not count for where a command ends.
  const mayHideJson = line.includes('\\"') && /[[\]{}]/.test(line)
  return segments(line).some(({ start, end }) => {
    const tokens = tokenize(line, start, end)
    // Anywhere but at the very start, it skips two characters of a block comment and runs the rest.
    if (tokens.some((t) => line.startsWith('/*', t.start))) return true
    if (mayHideJson && line.slice(start, end).includes(';')) return true
    return hasUnclearJson(line.slice(start, tokens.at(-1)?.end ?? start))
  })
}
/** True when a command, without its comment, opens JSON that has an escaped quote or goes on after the line. */
function hasUnclearJson(command: string): boolean {
  let quoted = false
  let depth = 0
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!
    if (char === '"') quoted = !quoted
    if (quoted) continue
    if (/[[{]/.test(char)) {
      if (command.includes('\\"', i)) return true
      depth++
    } else if (/[\]}]/.test(char)) depth = Math.max(0, depth - 1)
  }
  return depth > 0
}

interface Command {
  start: number
  end: number
  name: string
  value: Token | undefined
  words: string[]
}
/** Every command on a line. One that sets a variable goes by the variable's name. */
function commands(line: string): Command[] {
  return segments(line).flatMap(({ start, end }) => {
    const all = tokenize(line, start, end)
    const [name, value] = /^(set[rsa]?|toggle)$/i.test(all[0]?.text ?? '') ? all.slice(1) : all
    return name ? [{ start, end, name: name.text, value, words: all.map((t) => t.text) }] : []
  })
}

/** Folders of a resource. As in FXServer, only [bracketed] folders are looked inside, linked ones too. */
async function resourceDirs(dir: string, name: string, seen = new Set<string>()): Promise<string[]> {
  const real = await realpath(dir).catch(() => dir)
  if (seen.has(real)) return []
  seen.add(real)
  const entries = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() || e.isSymbolicLink())
  const below = await Promise.all(entries.filter((e) => e.name.startsWith('[')).map((e) => resourceDirs(join(dir, e.name), name, seen)))
  return [...entries.filter((e) => e.name.toLowerCase() === name.toLowerCase()).map((e) => join(dir, e.name)), ...below.flat()]
}

const MAX_FILES = 200

/** Reads one or more cfgs in the order FXServer would run them, following exec. */
export const readCfgTree = (dataDir: string, ...cfgs: string[]): Promise<CfgTree> => readCfgTreeFrom([dataDir], cfgs)

/** Looks for each file in several data folders, first match wins. Resources only load from the first. */
export async function readCfgTreeFrom(dataDirs: string[], cfgs: string[]): Promise<CfgTree> {
  const tree: CfgTree = { files: [], missing: [], refused: [], targets: new Map(), inResources: new Set(), unresolved: [], capped: false }
  const visited = new Set<string>()
  const opened = new Map<string, CfgFile>()
  const places = await Promise.all(dataDirs.map(async (base) => ({ base, dir: base, root: await realpath(base).catch(() => base) })))

  const visit = async (text: string): Promise<void> => {
    if (visited.has(text)) return
    visited.add(text)
    // `exec @resource/file.cfg` runs a file from inside a resource.
    const inResource = /^@([^\\/]+)[\\/]+(.+)$/.exec(text)
    if (!inResource) {
      if (text.startsWith('@')) tree.unresolved.push(text)
      const file = await open(text, text, places)
      if (file) tree.targets.set(text, file)
      return
    }
    const own = places[0]!
    const dirs = await resourceDirs(join(own.dir, 'resources'), inResource[1]!)
    if (!dirs.length) tree.missing.push(text)
    let found = false
    for (const dir of dirs) {
      const file = await open(text, inResource[2]!, [{ ...own, dir }])
      if (file) {
        tree.inResources.add(file)
        found = true
      }
    }
    if (!found && !tree.refused.includes(text)) tree.unresolved.push(text)
  }
  const open = async (text: string, target: string, from: typeof places): Promise<CfgFile | null> => {
    const clean = target.replace(/^(\.[\\/])+/, '')
    const refuse = (): null => (tree.refused.push(text), null)
    if (!CfgPath.safeParse(clean).success) return refuse()
    for (const { base, dir, root } of from) {
      const path = join(dir, clean)
      const known = opened.get(path.toLowerCase())
      if (known) return known
      let content: string
      try {
        // A link may point anywhere, so check where it really leads before opening it.
        if (!isInside(await realpath(path), root)) return refuse()
        if (opened.size >= MAX_FILES) {
          tree.capped = true
          return null
        }
        content = await readFile(path, 'utf8')
      } catch (e) {
        if (isErrno(e, 'ENOENT') || isErrno(e, 'EISDIR') || isErrno(e, 'ENOTDIR')) continue
        throw e
      }
      const file: CfgFile = { path, base, lines: content.split('\n') }
      opened.set(path.toLowerCase(), file)
      tree.files.push(file)
      for (const c of file.lines.flatMap(commands)) if (c.name.toLowerCase() === 'exec' && c.value) await visit(c.value.text)
      return file
    }
    if (!tree.missing.includes(clean)) tree.missing.push(clean)
    return null
  }
  for (const cfg of cfgs) await visit(cfg)
  return tree
}

/** The one file that holds a created server's secrets. */
export const PRIVATE_CFG = 'motorpool.cfg'

const ENDPOINT = /^endpoint_add_(tcp|udp)$/i
const portOf = (endpoint: string): number | null => Number(/:(\d{1,5})$/.exec(endpoint)?.[1]) || null
const isKey = (name: string): boolean => /^sv_licensekey$/i.test(name)
const isConnection = (name: string): boolean => /connection_?string$/i.test(name)

/** Understands both `mysql://user:pass@host/db` and `server=...;database=db;...`. */
export function databaseIn(connection: string): string | null {
  if (/^(mysql|mariadb):\/\//i.test(connection)) {
    const db = /^[a-z]+:\/\/.*[^/]\/([^/?]+)(\?.*)?$/i.exec(connection)?.[1]
    try {
      return db ? decodeURIComponent(db) : null
    } catch {
      return db ?? null
    }
  }
  return /(?:^|;)\s*(?:database|initial catalog)\s*=\s*([^;]+)/i.exec(connection)?.[1]?.trim() ?? null
}

export const factsOf = (tree: CfgTree): CfgFacts => factsIn(tree.files.flatMap((f) => f.lines))
/** Facts of one cfg alone, without following exec. */
export const parseCfg = (text: string): CfgFacts => factsIn(text.split('\n'))
function factsIn(lines: string[]): CfgFacts {
  const facts: CfgFacts = { ports: [], hostname: null, hasLicenseKey: false, databases: [] }
  for (const { name, value } of lines.flatMap(commands)) {
    if (!value) continue
    const port = ENDPOINT.test(name) ? portOf(value.text) : null
    if (port && !facts.ports.includes(port)) facts.ports.push(port)
    if (/^sv_hostname$/i.test(name)) facts.hostname = value.text.replace(/\^\d/g, '').trim() || null
    if (isKey(name) && value.text.length > 9) facts.hasLicenseKey = true
    const db = isConnection(name) ? databaseIn(value.text) : null
    if (db && !facts.databases.includes(db)) facts.databases.push(db)
  }
  return facts
}

export interface CfgRewrite {
  /** Undefined leaves ports alone. */
  port?: number
  /** Comment out licence keys, because one is supplied elsewhere. */
  dropKey: boolean
  /** Comment out connection strings, so nothing can reach another server's database. */
  dropConnection: boolean
}

/** Edits only the affected lines; every other byte of the user's files stays as it was. Never writes a secret. */
export async function rewriteCfgTree(tree: CfgTree, change: CfgRewrite): Promise<void> {
  for (const file of tree.files) {
    const lines = file.lines.map((line) => {
      let text = line
      // Right to left, so earlier positions stay valid.
      for (const { start, end, name, value } of commands(line).reverse()) {
        if (!value) continue
        const put = (from: number, to: number, by: string): void => void (text = text.slice(0, from) + by + text.slice(to))
        if (change.port !== undefined && ENDPOINT.test(name) && portOf(value.text)) put(value.start, value.end, `"${value.text.replace(/:\d+$/, `:${change.port}`)}"`)
        // A comment ends at the next `;`, so other commands on the line still run.
        else if (change.dropKey && isKey(name)) put(start, end, `# Licence key moved to ${PRIVATE_CFG} by Motorpool.`)
        else if (change.dropConnection && isConnection(name)) put(start, end, `# Connection string removed by Motorpool. See ${PRIVATE_CFG}.`)
      }
      return text
    })
    if (lines.some((l, i) => l !== file.lines[i])) {
      file.lines = lines
      await writeAtomic(file.path, lines.join('\n'))
    }
  }
}

const slashes = (path: string): string => path.replaceAll('\\', '/')
export const nameIn = (file: CfgFile): string => slashes(relative(file.base, file.path))

/** A port, a login or a stored command that is not where we could remove it. */
function leakIn(words: string[]): string | null {
  if (words.some((w) => /^\+?endpoint_add_(tcp|udp)/i.test(w))) return 'opens a port in a way Motorpool cannot change'
  if (words.some((w) => /^"?(mysql|mariadb):\/\//i.test(w) || databaseIn(w) !== null)) return 'has a database login under a name Motorpool does not know'
  if (/^\+?vstr$/i.test(words[0] ?? '')) return 'runs a stored command with vstr, which Motorpool cannot check'
  return null
}

export interface RunCfgs {
  /** File name to content, all for one folder. FXServer is given main.cfg. */
  files: Record<string, string>
  /** Reasons not to start with them. Never holds a value from a config. */
  problems: string[]
}
/**
 * Copies of every cfg a worktree server runs, without ports and database logins, and without the licence key when
 * we have our own. The originals are only read. Anything that cannot be made safe is a problem.
 */
export function buildRunCfgs(tree: CfgTree, cfgs: string[], own: { port: number; hasKey: boolean; privateCfg: string; dir: string }): RunCfgs {
  const problems = tree.refused.map((text) => `Its config runs a file outside its server data folder (${text}).`)
  for (const text of tree.unresolved) problems.push(`Its config runs ${text}, which Motorpool cannot find to check.`)
  for (const file of tree.files) {
    const line = file.lines.findIndex(isUnclear)
    if (line >= 0) problems.push(`${nameIn(file)} line ${line + 1} uses characters or comments that FXServer may read differently from Motorpool.`)
  }
  if (tree.capped) problems.push(`Its config runs more than ${MAX_FILES} files, so Motorpool cannot check them all.`)

  const copied = new Set(tree.targets.values())
  const copies = tree.files.filter((file) => copied.has(file))
  const execOf = (path: string): string => `"${slashes(path)}"`
  const copyOf = (text: string): string | null => {
    const file = tree.targets.get(text)
    return file ? execOf(join(own.dir, `${copies.indexOf(file)}.cfg`)) : null
  }

  // FXServer opens these itself, and whatever they run, so what they hold cannot be changed.
  const untouched = new Set(tree.inResources)
  for (const file of untouched) {
    for (const { name, value, words } of file.lines.flatMap(commands)) {
      const next = /^exec$/i.test(name) && value ? tree.targets.get(value.text) : undefined
      if (next) untouched.add(next)
      if (ENDPOINT.test(name) || isKey(name) || isConnection(name) || leakIn(words)) problems.push(`${nameIn(file)} is run from inside a resource and sets a port, a licence key or a database login. Motorpool cannot keep that apart.`)
    }
  }

  const rewrite = (file: CfgFile, line: string): string => {
    let text = line
    // Right to left, so earlier positions stay valid.
    for (const { start, end, name, value, words } of commands(line).reverse()) {
      const put = (from: number, to: number, by: string): void => void (text = text.slice(0, from) + by + text.slice(to))
      const leaveOut = (what: string): void => put(start, end, `# ${what} left out by Motorpool.`)
      if (ENDPOINT.test(name)) leaveOut('Port')
      else if (isConnection(name)) leaveOut('Connection string')
      else if (own.hasKey && isKey(name)) leaveOut('Licence key')
      else if (/^exec$/i.test(name) && value) {
        if (value.text.startsWith('@')) continue
        const copy = copyOf(value.text)
        if (copy) put(value.start, value.end, copy)
        else leaveOut('Missing file')
      } else {
        const leak = leakIn(words)
        if (leak) problems.push(`${nameIn(file)} ${leak}.`)
      }
    }
    return text
  }

  const files = Object.fromEntries(copies.map((file, i) => [`${i}.cfg`, file.lines.map((line) => rewrite(file, line)).join('\n')]))
  files['main.cfg'] = [
    endpoints(own.port),
    `exec ${execOf(own.privateCfg)}`,
    ...cfgs.flatMap((text) => {
      const target = text.startsWith('@') ? `"${text}"` : copyOf(text)
      return target ? [`exec ${target}`] : []
    }),
    ''
  ].join('\n')
  return { files, problems: [...new Set(problems)] }
}

export const endpoints = (port: number): string => `endpoint_add_tcp "127.0.0.1:${port}"\nendpoint_add_udp "127.0.0.1:${port}"`

/** Swaps the key in a private cfg we wrote, keeping everything else in it. */
export function replaceKey(text: string, licenseKey: string): string {
  const line = `sv_licenseKey ${quote(licenseKey)}`
  return /^sv_licenseKey .*$/m.test(text) ? text.replace(/^sv_licenseKey .*$/m, () => line) : `${text.trimEnd()}\n${line}\n`
}
/** Launch arguments without the ones `drop` names. Each `+command` goes together with its values. */
function withoutArgs(args: string[], drop: (name: string, value: string | undefined) => boolean): string[] {
  const kept: string[] = []
  for (let i = 0; i < args.length; ) {
    let end = i + 1
    while (end < args.length && !args[end]!.startsWith('+')) end++
    const group = args.slice(i, end)
    const verb = group[0]!.replace(/^\+/, '')
    const [name, value] = /^(set[rsa]?|toggle)$/i.test(verb) ? [group[1] ?? '', group[2]] : [verb, group[1]]
    if (!drop(name, value)) kept.push(...group)
    i = end
  }
  return kept
}
const isExec = (name: string): boolean => /^exec$/i.test(name)
/**
 * Extra launch arguments that are safe to give a copy: without connection strings and ports, which belong to
 * the original, and without its key when another is supplied.
 */
export const argsForCopy = (args: string[], dropKey: boolean): string[] =>
  withoutArgs(args, (name, value) => (isExec(name) && value === PRIVATE_CFG) || isConnection(name) || ENDPOINT.test(name) || (dropKey && isKey(name)))
/** For a worktree server's record. Its exec arguments stay: they say which cfgs to read. */
export const argsForWorktree = (args: string[]): string[] => withoutArgs(args, (name) => isConnection(name) || ENDPOINT.test(name) || isKey(name))
/** What may reach a worktree server's command line. Its cfgs run from the run cfgs instead. */
export function argsForRun(args: string[]): { args: string[]; problems: string[] } {
  const kept = withoutArgs(argsForWorktree(args), isExec)
  const leak = kept.map((arg) => leakIn([arg])).find((found) => found !== null)
  const problems = leak ? [`One of its launch arguments ${leak}.`] : []
  // FXServer joins the arguments into one quoted line and splits that again, so these could start a new argument.
  if (kept.some((arg) => /["\x00-\x1f]|\\$/.test(arg))) problems.push('One of its launch arguments has a quote, a control character or a backslash at its end, which FXServer would read differently.')
  return { args: kept, problems }
}
const quote = (v: string): string => `"${v.replace(/["\r\n]/g, '')}"`
export function privateCfg(secrets: { licenseKey: string | null; connection: string | null }): string {
  const lines = ['# Written by Motorpool. Holds secrets: keep it out of git.']
  if (secrets.licenseKey) lines.push(`sv_licenseKey ${quote(secrets.licenseKey)}`)
  if (secrets.connection) lines.push(`set mysql_connection_string ${quote(secrets.connection)}`)
  return `${lines.join('\n')}\n`
}
