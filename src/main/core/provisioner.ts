import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { CreateRequest, Launch, ServerRecord } from '@shared/domain'
import { argsForCopy, endpoints, factsOf, PRIVATE_CFG, privateCfg, readCfgTree, rewriteCfgTree } from './cfg'
import { closeJournal, copyTree, databaseNameFor, databaseStep, installSteps, type ProvisionerDeps } from './creating'
import { AppError, messageOf } from './errors'
import { exists, newId, renameRetry } from './fsx'
import { clone } from './git'
import { findServerCfgs } from './inspect'
import type { Step, StepContext } from './jobs'
import { dataOf } from './launch'
import { request } from './net'
import { rootProblem } from './roots'
import { runTool } from './run'
import { cleanUpWorktree, planWorktree } from './worktrees'

const BASE_URL = 'https://codeload.github.com/citizenfx/cfx-server-data/zip/refs/heads/master'
const BASE_MAX_AGE = 7 * 86_400_000
const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
const MARKER = '.motorpool-creating'

export class Provisioner {
  constructor(private readonly deps: ProvisionerDeps) {}

  async create(req: CreateRequest): Promise<string> {
    const d = this.deps
    if (req.source.type === 'worktree') return d.jobs.start(await planWorktree(d, req, req.source))
    const settings = d.settings()
    const rootDir = join(settings.serversDir, req.folder)
    if (await exists(rootDir)) throw new AppError('exists', `${rootDir} already exists. Choose another folder name.`)
    const overlap = await rootProblem(rootDir, { servers: d.servers(), settings, appDir: d.appDir })
    if (overlap) throw new AppError('root', overlap)
    if (req.licenseKeyId) d.vault.revealKey(req.licenseKeyId)
    if (req.database === 'clone' && req.source.type !== 'copy') throw new AppError('bad-request', 'Only a copy can clone a database.')
    if (req.database !== 'none' && req.source.type === 'txadmin') throw new AppError('bad-request', 'txAdmin sets up the database itself while it runs the recipe.')

    const id = newId()
    const dbName = databaseNameFor(req.folder)
    if (req.database !== 'none' && (await d.database.exists(dbName))) throw new AppError('db-exists', `A database called ${dbName} already exists. Choose another name.`)

    // Filled in by one step, used by later ones.
    const made: { root: boolean; data: string; cfg: string; extraCfgs: string[]; connection: string | null; database: ServerRecord['database'] } = {
      root: false,
      data: join(rootDir, 'server-data'),
      cfg: 'server.cfg',
      extraCfgs: [],
      connection: null,
      database: null
    }
    const steps: Step[] = await installSteps(d, req.build)
    steps.push({
      title: 'Make the folder',
      run: async () => {
        await mkdir(settings.serversDir, { recursive: true })
        await d.journal.update((j) => [...j, { id, rootDir, database: null, worktree: null }])
        await mkdir(rootDir)
        made.root = true
        await writeFile(join(rootDir, MARKER), id)
      },
      undo: async () => {
        if (made.root) await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        // Still naming a database means dropping it failed. Leave the entry, so the next launch tries again.
        if (!d.journal.get().some((e) => e.id === id && e.database)) await closeJournal(d, id)
      }
    })

    let lock = `create:${rootDir.toLowerCase()}`
    let sourceDatabase: string | null = null
    const sourceId = req.source.type === 'copy' ? req.source.serverId : null
    switch (req.source.type) {
      case 'blank':
        steps.push({ title: 'Download the base resources', run: (ctx) => this.fetchBase(made.data, ctx) })
        break
      case 'git': {
        const { url, branch, cfg } = req.source
        const repo = join(rootDir, /([\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1]?.replace(/^\.+/, '') || 'repo')
        steps.push({ title: 'Clone the repository', run: ({ signal, progress }) => clone(url, branch, repo, signal, progress) })
        steps.push({
          title: 'Find its server config',
          run: async () => {
            const path = cfg ? join(repo, cfg) : (await findServerCfgs(repo))[0]
            if (!path || !(await exists(path))) throw new AppError('no-cfg', cfg ? `${cfg} is not in the repository.` : 'No server.cfg was found in the repository. Say where it is and try again.')
            made.data = dirname(path)
            made.cfg = basename(path)
          }
        })
        break
      }
      case 'copy': {
        const source = d.servers().find((s) => s.id === sourceId)
        if (source?.worktree) throw new AppError('is-worktree', `${source.name} is a git worktree. Copy the server it belongs to instead.`)
        const from = source && dataOf(source.launch)
        if (!source || !from) throw new AppError('no-source', 'That server has no known server data folder to copy.')
        const requireStopped = async (): Promise<void> => {
          await d.observe()
          if (!d.isDown(source.id)) throw new AppError('running', `Stop ${source.name} first. Copying open files can corrupt them.`)
        }
        await requireStopped()
        // Holding the source's lock keeps it from being started or torn down while it is read.
        lock = `server:${source.id}`
        made.cfg = from.cfgs.at(-1)!
        made.extraCfgs = from.cfgs.slice(0, -1).filter((c) => c !== PRIVATE_CFG)
        steps.push({
          title: `Copy ${source.name}`,
          run: async (ctx) => {
            await requireStopped()
            sourceDatabase = factsOf(await readCfgTree(from.dir, ...from.cfgs)).databases[0] ?? null
            if (req.database === 'clone' && !sourceDatabase) throw new AppError('no-source-db', `No database was found in ${source.name}'s config, so there is nothing to clone.`)
            await copyTree(from.dir, made.data, ctx, { skipCache: true, links: 'skip' })
          }
        })
        break
      }
      case 'txadmin':
        steps.push({ title: 'Prepare the txAdmin folder', run: async () => void (await mkdir(join(rootDir, 'txData'))) })
        break
    }

    if (req.database !== 'none') {
      const clone = req.database === 'clone' ? { source: async () => sourceDatabase!, file: join(rootDir, '.clone.sql') } : null
      steps.push(databaseStep(d, id, dbName, made, clone))
    }
    if (req.source.type !== 'txadmin') steps.push({ title: 'Write the config', run: () => this.configure(req, made) })
    steps.push({
      title: 'Add it to the list',
      run: async () => {
        await d.addServer({
          id,
          name: req.name,
          client: req.client,
          notes: '',
          rootDir,
          origin: 'created',
          launch: await this.launchFor(req, rootDir, made),
          port: req.port,
          database: made.database,
          worktree: null,
          // A copy runs the same code, so it needs the same consent.
          trusted: req.source.type === 'copy' ? (d.servers().find((s) => s.id === sourceId)?.trusted ?? false) : req.source.type !== 'git',
          createdAt: new Date().toISOString(),
          lastStartedAt: null
        })
        await rm(join(rootDir, MARKER), { force: true })
        await closeJournal(d, id)
      },
      undo: () => d.removeServer(id)
    })
    return d.jobs.start({ kind: 'create', title: `Create ${req.name}`, lock, steps, resultId: id })
  }

  private async launchFor(req: CreateRequest, rootDir: string, made: { data: string; cfg: string }): Promise<Launch> {
    if (req.source.type === 'txadmin') {
      const used = this.deps.servers().flatMap((s) => (s.launch.type === 'txadmin' ? [s.launch.txPort] : []))
      let txPort = 40120
      while (used.includes(txPort)) txPort++
      return { type: 'txadmin', build: req.build, dataDir: join(rootDir, 'txData'), txPort }
    }
    const sourceId = req.source.type === 'copy' ? req.source.serverId : null
    const source = this.deps.servers().find((s) => s.id === sourceId)?.launch
    const inherited = source?.type === 'fxserver' ? argsForCopy(source.extraArgs, req.licenseKeyId !== null) : []
    return {
      type: 'fxserver',
      build: req.build,
      dataDir: made.data,
      cfg: made.cfg,
      onesync: source?.type === 'fxserver' ? source.onesync : true,
      // Runs first, so the key and connection exist before any resource starts.
      extraArgs: ['+exec', PRIVATE_CFG, ...inherited]
    }
  }

  private async configure(req: CreateRequest, made: { data: string; cfg: string; extraCfgs: string[]; connection: string | null }): Promise<void> {
    const licenseKey = req.licenseKeyId ? this.deps.vault.revealKey(req.licenseKeyId) : null
    const privatePath = join(made.data, PRIVATE_CFG)
    if (req.source.type === 'blank') {
      await writeFile(join(made.data, 'server.cfg'), blankCfg(req.name, req.port), { flag: 'wx' })
      await writeFile(join(made.data, '.gitignore'), `${PRIVATE_CFG}\ncache/\n`)
    } else {
      const isCopy = req.source.type === 'copy'
      // A copied private file belongs to the original: keep its key if none was chosen, never its database.
      const inherited = isCopy ? await keyIn(privatePath) : null
      if (isCopy) await rm(privatePath, { force: true })
      const cfgs = [...made.extraCfgs, made.cfg]
      const tree = await readCfgTree(made.data, ...cfgs)
      if (isCopy && tree.refused.length) throw new AppError('outside', `Its config runs a file outside its server data folder (${tree.refused[0]}), which could still point at the original. Move that file inside first.`)
      await rewriteCfgTree(tree, { port: req.port, dropKey: licenseKey !== null, dropConnection: isCopy || made.connection !== null })
      const after = factsOf(await readCfgTree(made.data, ...cfgs))
      if (after.ports.some((p) => p !== req.port)) throw new AppError('ports', 'Could not change every port in its config.')
      if (isCopy && after.databases.length) throw new AppError('connection', "Its config still points at the original's database.")
      if (!after.ports.length) await appendEndpoints(join(made.data, made.cfg), req.port)
      await writeFile(privatePath, privateCfg({ licenseKey: licenseKey ?? inherited, connection: made.connection }))
      await excludeFromGit(made.data)
      return
    }
    await writeFile(privatePath, privateCfg({ licenseKey, connection: made.connection }))
  }

  /** Uses a saved copy when it is recent, or when GitHub cannot be reached. */
  private async fetchBase(data: string, { signal, progress }: StepContext): Promise<void> {
    progress(null)
    const saved = join(this.deps.appDir, 'base-resources.zip')
    const age = await stat(saved).then((s) => Date.now() - s.mtimeMs, () => Infinity)
    if (age > BASE_MAX_AGE) {
      try {
        const res = await request(this.deps.fetch ?? fetch, BASE_URL, { signal, timeoutMs: 120_000 })
        const fresh = `${saved}.${newId()}.tmp`
        await writeFile(fresh, Buffer.from(await res.arrayBuffer()))
        await renameRetry(fresh, saved)
      } catch (e) {
        signal.throwIfAborted()
        if (age === Infinity) throw e
        progress(null, 'GitHub could not be reached, so the saved copy is used')
      }
    }
    const work = join(dirname(data), '.base')
    await mkdir(work)
    try {
      await runTool(TAR, ['-xf', saved, '-C', work], { signal })
    } catch (e) {
      // A damaged copy would fail every time, so do not keep it.
      await rm(saved, { force: true })
      throw e
    }
    const [top] = await readdir(work)
    const resources = join(work, top ?? '', 'resources')
    if (!(await exists(resources))) throw new AppError('download', 'The base resources download did not contain any resources.')
    await mkdir(data)
    await renameRetry(resources, join(data, 'resources'))
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }

  /** Cleans up creations a crash cut short. Removes only what carries our marker. */
  async reconcile(notice: (text: string) => void): Promise<void> {
    for (const entry of this.deps.journal.get()) {
      try {
        if (entry.worktree) {
          const told = await cleanUpWorktree(this.deps, { ...entry, worktree: entry.worktree })
          if (told) notice(told)
          await closeJournal(this.deps, entry.id)
          continue
        }
        if (!this.deps.servers().some((s) => s.id === entry.id)) {
          const marker = await readFile(join(entry.rootDir, MARKER), 'utf8').catch(() => null)
          const inUse = this.deps.servers().some((s) => s.database?.name === entry.database)
          if (entry.database && !inUse) await this.deps.database.drop(entry.database, entry.database)
          if (marker === entry.id) await this.deps.trash(entry.rootDir)
          notice(`Creating a server in ${entry.rootDir} was interrupted, so what it had made was removed.`)
        } else await rm(join(entry.rootDir, MARKER), { force: true })
        await closeJournal(this.deps, entry.id)
      } catch (e) {
        notice(`An interrupted creation in ${entry.rootDir} still needs cleaning up. ${messageOf(e)}`)
      }
    }
  }
}

async function keyIn(path: string): Promise<string | null> {
  const text = await readFile(path, 'utf8').catch(() => '')
  return /^sv_licenseKey "([^"]+)"/m.exec(text)?.[1] ?? null
}
async function appendEndpoints(path: string, port: number): Promise<void> {
  await writeFile(path, `${endpoints(port)}\n${await readFile(path, 'utf8')}`)
}
/** Uses the clone's private exclude list, so the repository's own .gitignore stays untouched. */
async function excludeFromGit(dataDir: string): Promise<void> {
  const file = (await runTool('git', ['-C', dataDir, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']).catch(() => '')).trim()
  if (!file) return
  const current = await readFile(file, 'utf8').catch(() => '')
  if (current.split(/\r?\n/).includes(PRIVATE_CFG)) return
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${PRIVATE_CFG}\n`)
}

const blankCfg = (name: string, port: number): string => `# Listens on this PC only. Change 127.0.0.1 to 0.0.0.0 to let your network join.
${endpoints(port)}
sv_master1 ""

sv_hostname "${name.replace(/["\r\n]/g, '')}"
sv_maxclients 8

ensure mapmanager
ensure chat
ensure spawnmanager
ensure sessionmanager
ensure basic-gamemode
ensure hardcap
`
