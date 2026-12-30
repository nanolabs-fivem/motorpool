import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Id } from '@shared/domain'
import { argsForRun, buildRunCfgs, factsOf, nameIn, parseCfg, PRIVATE_CFG, readCfgTreeFrom, type CfgFacts } from './cfg'
import { isErrno } from './errors'
import { samePath } from './fsx'

/** Everything Motorpool keeps for one worktree server, outside the worktree so git never sees it. */
export const ownDirOf = (appDir: string, id: string): string => join(appDir, 'worktrees', Id.parse(id))
export const ownCfgOf = (appDir: string, id: string): string => join(ownDirOf(appDir, id), PRIVATE_CFG)
const runDirOf = (appDir: string, id: string): string => join(ownDirOf(appDir, id), 'run')
const MAIN = 'main.cfg'
export const mainCfgOf = (appDir: string, id: string): string => join(runDirOf(appDir, id), MAIN)
/** The run cfgs as they were last written, the entry first. Empty before the first start. */
export async function runCfgsOf(appDir: string, id: string): Promise<string[]> {
  const dir = runDirOf(appDir, id)
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.cfg'))
  const place = (name: string): number => (name === MAIN ? -1 : parseInt(name))
  return names.sort((a, b) => place(a) - place(b)).map((name) => join(dir, name))
}

export const removeOwnDir = (appDir: string, id: string): Promise<void> => rm(ownDirOf(appDir, id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })

export interface RunSource {
  id: string
  dataDir: string
  /** Where cfgs git ignores are found. Null when the parent is gone. */
  parentDataDir: string | null
  cfgs: string[]
  extraArgs: string[]
  port: number | null
}
/** What a worktree server would run right now. */
export interface RunView {
  facts: CfgFacts
  problems: string[]
  files: Record<string, string>
  /** Names of the cfgs taken from the parent. */
  fromParent: string[]
}

export async function readRunView(appDir: string, source: RunSource): Promise<RunView> {
  const { id, dataDir, parentDataDir, cfgs, port } = source
  const privateCfg = ownCfgOf(appDir, id)
  const ownText = await readFile(privateCfg, 'utf8').catch((e: unknown) => {
    if (isErrno(e, 'ENOENT')) return null
    throw e
  })
  const own = parseCfg(ownText ?? '')
  const tree = await readCfgTreeFrom(parentDataDir ? [dataDir, parentDataDir] : [dataDir], cfgs)
  const found = factsOf(tree)
  const main = cfgs.at(-1)!
  const run = buildRunCfgs(tree, cfgs, { port: port ?? 0, hasKey: own.hasLicenseKey, privateCfg, dir: runDirOf(appDir, id) })
  const problems = [
    ...(port === null ? ['It has no port.'] : []),
    ...(ownText === null ? [`Its private config is gone: ${privateCfg}`] : []),
    ...(tree.targets.has(main) || tree.refused.includes(main) ? [] : [`The config is missing: ${join(dataDir, main)}`]),
    ...run.problems,
    ...argsForRun(source.extraArgs).problems
  ]
  return {
    facts: { ports: port === null ? [] : [port], hostname: found.hostname, hasLicenseKey: own.hasLicenseKey || found.hasLicenseKey, databases: own.databases },
    problems,
    files: run.files,
    fromParent: tree.files.filter((f) => !samePath(f.base, dataDir)).map(nameIn)
  }
}

export async function writeRunCfgs(appDir: string, id: string, files: Record<string, string>): Promise<void> {
  const dir = runDirOf(appDir, id)
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  await mkdir(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text)
}
