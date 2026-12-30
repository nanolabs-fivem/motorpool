import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import type { AdoptProposal, Launch } from '@shared/domain'
import { factsOf, readCfgTree } from './cfg'
import { exists } from './fsx'

const SKIP = /^(node_modules|resources|cache|\.git|citizen|db|stream)$/i

/** Finds files by name near the top of a folder. Never descends into resources or links. */
export async function findNear(dir: string, match: (name: string) => boolean, depth: number): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const here = entries.filter((e) => e.isFile() && match(e.name)).map((e) => join(dir, e.name))
  if (depth <= 0) return here
  const below = await Promise.all(entries.filter((e) => e.isDirectory() && !SKIP.test(e.name)).map((e) => findNear(join(dir, e.name), match, depth - 1)))
  return [...here, ...below.flat()]
}
export const findServerCfgs = (dir: string): Promise<string[]> => findNear(dir, (n) => n.toLowerCase() === 'server.cfg', 3)

/**
 * Finds servers in a folder: the folder itself, or each of its subfolders when it only holds servers.
 * Several proposals for one rootDir are alternatives, best guess first.
 */
export async function inspect(dir: string, installedBuilds: string[]): Promise<AdoptProposal[]> {
  const managers = await findNear(dir, (n) => /^fxmanager.*\.exe$/i.test(n), 0)
  const cfgs = await findNear(dir, (n) => n.toLowerCase() === 'server.cfg', 1)
  // One config just below is this server's data folder. Several, or a manager below, means it holds servers.
  const below = await findNear(dir, (n) => /^fxmanager.*\.exe$/i.test(n), 1)
  const isServer = managers.length > 0 || (await exists(join(dir, 'txData'))) || (cfgs.length === 1 && !below.length)
  if (isServer) return inspectRoot(dir, installedBuilds)
  const children = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && !SKIP.test(e.name) && !e.name.startsWith('.'))
  const found = (await Promise.all(children.map((e) => inspectRoot(join(dir, e.name), installedBuilds)))).flat()
  return found.length ? found : inspectRoot(dir, installedBuilds)
}

/** Reads only. */
async function inspectRoot(rootDir: string, installedBuilds: string[]): Promise<AdoptProposal[]> {
  const proposals: AdoptProposal[] = []
  const at = (p: string): string => relative(rootDir, p) || '.'
  const cfg = (await findServerCfgs(rootDir))[0]
  const facts = cfg ? factsOf(await readCfgTree(dirname(cfg), basename(cfg))) : null
  const name = facts?.hostname?.slice(0, 60) || basename(rootDir)
  const port = facts?.ports[0] ?? null
  const cfgEvidence = cfg ? [`Config found at ${at(cfg)}`, ...(port ? [`Port ${port} read from the config`] : [])] : []

  let scriptBuild: string | null = null
  let onesync = true
  const evidence: string[] = []
  for (const script of await findNear(rootDir, (n) => /\.(bat|cmd|ps1)$/i.test(n), 1)) {
    const text = await readFile(script, 'utf8')
    const build = /[\\/](\d{4,8})[\\/]FXServer\.exe/i.exec(text)?.[1]
    if (!build) continue
    scriptBuild = build
    onesync = !/onesync\s+"?(off|false|0)\b/i.test(text)
    evidence.push(`${at(script)} runs build ${build}`)
    break
  }
  const fallbackBuild = installedBuilds[0] ?? null
  const guessWarning = scriptBuild ? [] : [fallbackBuild ? `Could not tell which build it uses. Build ${fallbackBuild} is a guess.` : 'Could not tell which build it uses, and none is installed yet.']

  const add = (launch: Launch, found: string[], warnings: string[]): void => void proposals.push({ rootDir, name, launch, port, evidence: found, warnings })

  const manager = (await findNear(rootDir, (n) => /^fxmanager.*\.exe$/i.test(n), 1))[0]
  if (manager) {
    add(
      { type: 'program', exe: manager, args: [], cwd: dirname(manager), env: {}, data: cfg ? { dir: dirname(cfg), cfg: basename(cfg) } : null, build: scriptBuild ?? fallbackBuild, panelUrl: 'http://localhost:3000/' },
      [`fxManager found at ${at(manager)}`, ...cfgEvidence],
      guessWarning
    )
  }
  const build = scriptBuild ?? fallbackBuild
  if (build && (await exists(join(rootDir, 'txData')))) {
    add({ type: 'txadmin', build, dataDir: join(rootDir, 'txData'), txPort: 40120 }, ['txAdmin data found at txData', ...cfgEvidence], guessWarning)
  }
  if (build && cfg) {
    add({ type: 'fxserver', build, dataDir: dirname(cfg), cfg: basename(cfg), onesync, extraArgs: [] }, [...evidence, ...cfgEvidence], guessWarning)
  }
  return proposals
}
