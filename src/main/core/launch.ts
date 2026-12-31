import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Launch, ServerRecord } from '@shared/domain'
import { argsForRun, factsOf, readCfgTree, type CfgFacts } from './cfg'
import { AppError } from './errors'
import { exists, isInside, sameFolder } from './fsx'
import { linkOf } from './git'
import { mainCfgOf, readRunView, writeRunCfgs, type RunView } from './runcfg'

/** What it takes to read a server's config. A worktree server's needs its parent's too. */
export interface Context {
  servers: () => ServerRecord[]
  appDir: string
}

export interface Command {
  exe: string
  args: string[]
  cwd: string
  env: Record<string, string>
}

/** What Windows programs need to work, and nothing else: tokens in our own environment stay here. */
const PASS = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'Path', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'COMPUTERNAME']

export function baseEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const wanted = new Set(PASS.map((n) => n.toLowerCase()))
  return Object.fromEntries(Object.entries(source).filter((e): e is [string, string] => wanted.has(e[0].toLowerCase()) && e[1] !== undefined))
}

export const ID_CONVAR = 'motorpool_id'

export function commandFor(server: ServerRecord, exeOf: (build: string) => string, appDir: string): Command {
  const l = server.launch
  switch (l.type) {
    case 'fxserver':
      return {
        exe: exeOf(l.build),
        args: [
          ...['+set', ID_CONVAR, server.id, '+set', 'onesync', l.onesync ? 'on' : 'off'],
          ...(server.worktree ? [...argsForRun(l.extraArgs).args, '+exec', mainCfgOf(appDir, server.id).replaceAll('\\', '/')] : [...l.extraArgs, '+exec', l.cfg])
        ],
        cwd: l.dataDir,
        env: baseEnv()
      }
    case 'txadmin':
      // No TXHOST_INTERFACE: txAdmin also sends its downloads from that address, and 127.0.0.1 can't reach the internet.
      return {
        exe: exeOf(l.build),
        args: ['+set', ID_CONVAR, server.id],
        cwd: l.dataDir,
        env: { ...baseEnv(), TXHOST_DATA_PATH: l.dataDir, TXHOST_TXA_PORT: String(l.txPort), ...(server.port ? { TXHOST_FXS_PORT: String(server.port) } : {}) }
      }
    case 'program':
      return { exe: l.exe, args: l.args, cwd: l.cwd, env: { ...baseEnv(), ...l.env } }
  }
}

export const buildOf = (l: Launch): string | null => l.build
/** Where the server data is, and every cfg it runs, in order. */
export function dataOf(l: Launch): { dir: string; cfgs: string[] } | null {
  if (l.type === 'fxserver') {
    const extra = l.extraArgs.flatMap((arg, i) => (l.extraArgs[i - 1]?.toLowerCase() === '+exec' ? [arg] : []))
    return { dir: l.dataDir, cfgs: [...extra, l.cfg] }
  }
  return l.type === 'program' && l.data ? { dir: l.data.dir, cfgs: [l.data.cfg] } : null
}
const parentOf = (server: ServerRecord, context: Context): ServerRecord | undefined => context.servers().find((s) => s.id === server.worktree?.parentId)

/** Null unless this server runs a worktree. Its own files alone would give the parent's port and no key. */
export async function runViewOf(server: ServerRecord, context: Context): Promise<RunView | null> {
  const l = server.launch
  if (!server.worktree || l.type !== 'fxserver') return null
  const parent = parentOf(server, context)
  const { dir, cfgs } = dataOf(l)!
  return readRunView(context.appDir, { id: server.id, dataDir: dir, parentDataDir: (parent && dataOf(parent.launch)?.dir) ?? null, cfgs, extraArgs: l.extraArgs, port: server.port })
}
/** Writes the cfgs a worktree server is about to run. Returns what to tell the user about this start. */
export async function prepareRun(server: ServerRecord, context: Context): Promise<string[]> {
  if (server.launch.type === 'txadmin') return ["Other devices on your network may be able to open txAdmin's login page, unless Windows Firewall blocks them."]
  const view = await runViewOf(server, context)
  if (!view) return []
  if (view.problems.length) throw new AppError('not-ready', view.problems.join('\n'))
  await writeRunCfgs(context.appDir, server.id, view.files)
  const parent = parentOf(server, context)
  return view.fromParent.map((name) => `Using ${name} from ${parent?.name}, because the worktree does not have it.`)
}
export async function cfgFactsOf(server: ServerRecord, context: Context): Promise<CfgFacts | null> {
  const run = await runViewOf(server, context)
  if (run) return run.facts
  const data = dataOf(server.launch)
  return data && factsOf(await readCfgTree(data.dir, ...data.cfgs))
}
export function panelUrlOf(l: Launch): string | null {
  return l.type === 'txadmin' ? `http://localhost:${l.txPort}/` : l.type === 'program' ? l.panelUrl : null
}
const panelPort = (l: Launch): number | null => {
  const url = panelUrlOf(l)
  return url ? Number(new URL(url).port) || null : null
}

/** Every port this server will want, read from its config as it is right now. A worktree server's is in its record. */
export async function portsOf(server: ServerRecord, context: Context): Promise<{ game: number[]; panel: number | null }> {
  const found = server.worktree ? [] : ((await cfgFactsOf(server, context))?.ports ?? [])
  return { game: found.length ? found : server.port ? [server.port] : [], panel: panelPort(server.launch) }
}

/** Reasons it cannot start, in plain words. */
export async function problemsOf(server: ServerRecord, exeOf: (build: string) => string, context: Context): Promise<string[]> {
  const problems: string[] = []
  const l = server.launch
  if (!(await exists(server.rootDir))) return [`Its folder is gone: ${server.rootDir}`]
  if (l.type === 'program') {
    if (!(await exists(l.exe))) problems.push(`The program is missing: ${l.exe}`)
    if (!(await exists(l.cwd))) problems.push(`The working folder is missing: ${l.cwd}`)
    return problems
  }
  if (!(await exists(exeOf(l.build)))) problems.push(`Build ${l.build} is not installed.`)
  if (server.worktree) return [...problems, ...(await worktreeProblems(server, server.worktree, context))]
  if (l.type === 'fxserver') {
    if (!(await exists(join(l.dataDir, l.cfg)))) problems.push(`The config is missing: ${join(l.dataDir, l.cfg)}`)
    else if (!(await cfgFactsOf(server, context))?.hasLicenseKey) problems.push('No licence key is set in its config.')
  }
  return problems
}

/** Why a worktree's data folder is not its own, or null when it is. Through a link, it could be another server's. */
export async function dataFolderProblem(servers: ServerRecord[], rootDir: string, dataDir: string, selfId: string | null): Promise<string | null> {
  if (!isInside(await realpath(dataDir), await realpath(rootDir))) return 'Its server data folder is a link that leads outside the worktree.'
  for (const s of servers) {
    const theirs = s.id !== selfId && dataOf(s.launch)
    if (theirs && (await sameFolder(theirs.dir, dataDir))) return `${s.name} uses the same server data folder.`
  }
  return null
}

async function worktreeProblems(server: ServerRecord, { repo }: NonNullable<ServerRecord['worktree']>, context: Context): Promise<string[]> {
  const parent = parentOf(server, context)
  if (!parent) return ['The server it is a worktree of is no longer in the list.']
  if (!dataOf(parent.launch)) return [`${parent.name} has no known server data folder, so its config cannot be read.`]
  const link = await linkOf(server.rootDir)
  if (!link || !(await sameFolder(link.repo, repo))) return [`Its folder is no longer a git worktree of ${parent.name}: ${server.rootDir}`]
  const { dir } = dataOf(server.launch)!
  if (!(await exists(dir))) return [`Its server data folder is gone: ${dir}`]
  const shared = await dataFolderProblem(context.servers(), server.rootDir, dir, server.id)
  if (shared) return [shared]
  const view = (await runViewOf(server, context))!
  return [...view.problems, ...(view.facts.hasLicenseKey ? [] : ['No licence key is set in its config.'])]
}
