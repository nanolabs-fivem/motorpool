import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { AppEvent, Input, Method, Output } from '@shared/contract'
import { Id, ServerRecord, Settings, type ServerPatch, type ServerView } from '@shared/domain'
import { agentClients, agentHandler, type AgentProgram } from './agents'
import { ArtifactService } from './artifacts'
import { PRIVATE_CFG, readCfgTree, replaceKey, rewriteCfgTree } from './cfg'
import { ConsoleLogs } from './consolelog'
import { Journal } from './creating'
import { DatabaseService } from './database'
import { describeServers, DiscoveryFile } from './discovery'
import { AppError } from './errors'
import { exists, newId, samePath, writeAtomic } from './fsx'
import { linkOf } from './git'
import { inspect } from './inspect'
import { Jobs } from './jobs'
import { cfgFactsOf, commandFor, dataOf, portsOf, prepareRun, problemsOf, type Command, type Context } from './launch'
import { suggestPort } from './ports'
import type { ProcessTable } from './processes'
import { Provisioner } from './provisioner'
import { rootProblem } from './roots'
import { ownCfgOf } from './runcfg'
import { JsonFile } from './store'
import { BUSY, RunRecords, Supervisor } from './supervisor'
import { Teardown } from './teardown'
import { Vault, type Cipher } from './vault'
import { parentOfFolder, worktreeOptions } from './worktrees'

export interface AppDeps {
  appDir: string
  homeDir: string
  cipher: Cipher
  table: ProcessTable
  trash: (path: string) => Promise<void>
  emit: (event: AppEvent) => void
  /** What agent clients run to reach us. Null when this build has none. */
  agentProgram: AgentProgram | null
  fetch?: typeof fetch
  /** Overridden in tests: how long an agent waits for a server to start or stop. */
  agentWaitMs?: number
  /** Overridden in tests to run a stand-in server with the real command. */
  command?: (real: Command) => Command
}
/** Methods that need a window or the Windows environment are handled in the shell instead. */
type ShellMethod = 'servers.open' | 'editors.list' | 'dialog.pickFolder' | 'dialog.pickProgram' | 'updates.get' | 'updates.check' | 'updates.install' | 'updates.setUnsaved'
export type CoreHandlers = { [M in Exclude<Method, ShellMethod>]: (input: Input<M>) => Promise<Output<M>> | Output<M> }

export async function createApp(deps: AppDeps) {
  const notices: string[] = []
  const notice = (text: string): void => void notices.push(text)
  const file = (name: string): string => join(deps.appDir, name)
  await mkdir(deps.appDir, { recursive: true })

  const home = join(deps.homeDir, 'FiveM')
  const defaults: Settings = {
    serversDir: join(home, 'servers'),
    artifactsDir: join(home, 'artifacts'),
    backupsDir: join(home, 'backups'),
    stopGraceSeconds: 15,
    databaseHost: '127.0.0.1',
    databasePort: 3306,
    databaseBinDir: null,
    agents: 'off',
    editor: null
  }
  const settingsFile = await JsonFile.open(file('settings.json'), Settings, defaults, notice)
  let isListSound = true
  const serversFile = await JsonFile.open(file('servers.json'), z.array(ServerRecord), [], (text) => {
    isListSound = false
    notice(text)
  })
  const vault = await Vault.open(file('vault.json'), deps.cipher, notice)
  const runs = await JsonFile.open(file('runs.json'), RunRecords, {}, notice)
  /** Removed servers whose console log could not be deleted yet. Never worked out from the list: that can be damaged. */
  const leftLogs = await JsonFile.open(file('left-logs.json'), z.array(Id), [], notice)
  const journal = await JsonFile.open(file('creating.json'), Journal, [], notice)
  const settings = (): Settings => settingsFile.get()
  const servers = (): ServerRecord[] => serversFile.get()
  const context: Context = { servers, appDir: deps.appDir }

  const discovery = new DiscoveryFile(deps.appDir)
  /** Until the first look at running processes, every server would seem to be stopped. */
  let hasLooked = false

  let views: ServerView[] = []
  let publishing: Promise<void> | null = null
  let again = false
  /** Rebuilds the list for the UI. Calls that arrive meanwhile share one more pass. */
  const publish = (): Promise<void> => {
    if (publishing) {
      again = true
      return publishing
    }
    publishing = (async () => {
      do {
        again = false
        views = await Promise.all(servers().map(viewOf))
      } while (again)
      deps.emit({ type: 'servers.changed', servers: views })
      // Not waited for: a program that holds the file open must not hold up the list.
      if (hasLooked) void discovery.save(views)
    })().finally(() => (publishing = null))
    return publishing
  }
  const jobs = new Jobs((job) => {
    deps.emit({ type: 'job', job })
    if (job.status !== 'running') void publish()
  })
  const artifacts: ArtifactService = new ArtifactService({
    dir: () => settings().artifactsDir,
    jobs,
    usedBy: (build) => servers().filter((s) => s.launch.build === build).map(({ id, name }) => ({ id, name })),
    isRunningFrom: async (dir) => (await deps.table.snapshot()).anyInside(dir),
    changed: () => {
      deps.emit({ type: 'artifacts.changed' })
      void publish()
    },
    fetch: deps.fetch
  })
  const logs = new ConsoleLogs(deps.appDir, (id, text) => supervisor.note(id, text))
  const exeOf = (build: string): string => artifacts.exeOf(build)
  const supervisor: Supervisor = new Supervisor({
    ...context,
    exeOf,
    problems: async (s) => (jobs.isLocked(`server:${s.id}`) ? [BUSY] : problemsOf(s, exeOf, context)),
    prepare: (s) => prepareRun(s, context),
    command: deps.command && ((s) => deps.command!(commandFor(s, exeOf, deps.appDir))),
    isLocked: (id) => jobs.isLocked(`server:${id}`),
    table: deps.table,
    runs,
    graceMs: () => settings().stopGraceSeconds * 1000,
    onState: () => void publish(),
    onConsole: (id, lines) => {
      logs.append(id, lines)
      deps.emit({ type: 'console', id, lines })
    },
    onCleared: (id) => {
      logs.started(id)
      deps.emit({ type: 'console.cleared', id })
    },
    onStarted: async (id) => void (await edit(id, { lastStartedAt: new Date().toISOString() }))
  })
  const wantedPorts = async (s: ServerRecord): Promise<number[]> => {
    const { game, panel } = await portsOf(s, context).catch(() => ({ game: [], panel: null }))
    return panel ? [...game, panel] : game
  }
  const privatePathOf = async (s: ServerRecord): Promise<string | null> => {
    if (s.launch.type !== 'fxserver' || (s.origin !== 'created' && !s.worktree)) return null
    const path = s.worktree ? ownCfgOf(deps.appDir, s.id) : join(s.launch.dataDir, PRIVATE_CFG)
    return (await exists(path)) ? path : null
  }
  async function viewOf(s: ServerRecord): Promise<ServerView> {
    const [problems, facts, ports, keyEditable, link] = await Promise.all([
      problemsOf(s, exeOf, context).catch(() => ['Its files could not be read.']),
      cfgFactsOf(s, context).catch(() => null),
      wantedPorts(s),
      privatePathOf(s).then((p) => p !== null),
      s.worktree ? linkOf(s.rootDir).catch(() => null) : null
    ])
    let portHeldBy: ServerView['portHeldBy'] = null
    for (const other of servers()) {
      if (other.id === s.id || supervisor.isDown(other.id) || supervisor.state(other.id).status === 'unknown') continue
      if ((await wantedPorts(other)).some((p) => ports.includes(p))) portHeldBy = { id: other.id, name: other.name }
    }
    return { ...s, port: facts?.ports[0] ?? s.port, run: supervisor.state(s.id), problems, portHeldBy, usesDatabase: facts?.databases[0] ?? null, keyEditable, branch: link?.branch ?? null }
  }
  async function edit(id: string, change: Partial<ServerRecord>): Promise<ServerView> {
    const next = await serversFile.update((all) => all.map((s) => (s.id === id ? ServerRecord.parse({ ...s, ...change }) : s)))
    void publish()
    const found = next.find((s) => s.id === id)
    if (!found) throw new AppError('no-server', 'That server is no longer in the list.')
    return viewOf(found)
  }
  const addServer = async (s: ServerRecord): Promise<void> => {
    await serversFile.update((all) => [...all, ServerRecord.parse(s)])
    void publish()
  }
  const removeLogs = async (id: string): Promise<boolean> => {
    const left = await logs.remove(id)
    if (left.length) notice(`The console log of a server you removed could not be deleted, probably because another program has it open: ${left.join(', ')}. Motorpool tries again the next time it opens.`)
    return !left.length
  }
  const retryLeftLogs = async (): Promise<void> => {
    if (!isListSound || !leftLogs.get().length) return
    const still: string[] = []
    for (const id of leftLogs.get()) if (!servers().some((s) => s.id === id) && !(await removeLogs(id))) still.push(id)
    await leftLogs.update(() => still)
  }
  const removeServer = async (id: string): Promise<void> => {
    // Forgotten first, so that no line still on its way writes the log again.
    supervisor.forget(id)
    // Everything else is gone by now, so a log that is in use must not stop this.
    if (!(await removeLogs(id))) await leftLogs.update((ids) => [...ids.filter((other) => other !== id), id])
    await serversFile.update((all) => all.filter((s) => s.id !== id))
    void publish()
  }

  const database = new DatabaseService(settings, vault)
  const shared = { settings, appDir: deps.appDir, servers, removeServer, isDown: (id: string) => supervisor.isDown(id), observe: () => supervisor.observe(), database, jobs, journal, trash: deps.trash }
  const provisioner = new Provisioner({ ...shared, addServer, artifacts, vault, fetch: deps.fetch })
  const teardown = new Teardown(shared)

  const handlers: CoreHandlers = {
    'servers.list': async () => {
      await publish()
      return views
    },
    'servers.inspect': async ({ dir }) => inspect(dir, (await artifacts.installed()).map((a) => a.build)),
    'servers.adopt': async (req) => {
      const parent = await parentOfFolder(servers(), dataOf(req.launch)?.dir ?? req.rootDir)
      if (parent) throw new AppError('worktree', `That folder is a git worktree of ${parent.name}. Use New server and choose Git worktree, so it gets its own port and database.`)
      const problem = await rootProblem(req.rootDir, { servers: servers(), settings: settings(), appDir: deps.appDir })
      if (problem) throw new AppError('root', problem)
      const record: ServerRecord = { ...req, id: newId(), notes: '', origin: 'adopted', database: null, worktree: null, trusted: true, createdAt: new Date().toISOString(), lastStartedAt: null }
      await addServer(record)
      await supervisor.observe()
      return viewOf(record)
    },
    'servers.update': ({ id, patch }) => {
      const server = servers().find((s) => s.id === id)
      if (server?.worktree) requireWorktreePatch(server, patch, supervisor.isDown(id))
      else if (patch.launch && !supervisor.isDown(id)) throw new AppError('running', 'Stop it before changing how it starts.')
      return edit(id, patch)
    },
    'servers.setKey': async ({ id, keyId }) => {
      const server = servers().find((s) => s.id === id)
      const path = server && (await privatePathOf(server))
      if (!path) throw new AppError('no-private-cfg', 'Motorpool did not write this server\'s config, so change the key there.')
      // The new key goes in first, so a failure part way never leaves the server without one.
      await writeAtomic(path, replaceKey(await readFile(path, 'utf8'), vault.revealKey(keyId)))
      if (server.worktree) {
        // The run cfgs leave out every other key, and the files in the worktree are tracked by git.
        void publish()
        return viewOf(server)
      }
      // A key set again later in its own config would win over ours, so comment those out.
      const data = dataOf(server.launch)!
      const tree = await readCfgTree(data.dir, ...data.cfgs)
      await rewriteCfgTree({ ...tree, files: tree.files.filter((f) => !samePath(f.path, path)) }, { dropKey: true, dropConnection: false })
      void publish()
      return viewOf(server)
    },
    'servers.create': async (req) => ({ jobId: await provisioner.create(req) }),
    'worktrees.options': ({ id }) => worktreeOptions({ ...context, settings }, id),
    'servers.suggestPort': async () => {
      const taken = await Promise.all(servers().map(async (s) => (await cfgFactsOf(s, context).catch(() => null))?.ports ?? []))
      return suggestPort(new Set([...taken.flat(), ...servers().flatMap((s) => (s.port ? [s.port] : []))]))
    },
    'servers.trust': ({ id }) => edit(id, { trusted: true }),
    'servers.start': ({ id }) => supervisor.start(id),
    'servers.stop': ({ id }) => supervisor.stop(id),
    'servers.restart': ({ id }) => supervisor.restart(id),
    'servers.console': ({ id }) => supervisor.console(id),
    'servers.command': ({ id, text }) => supervisor.command(id, text),
    'servers.planTeardown': ({ id, options }) => teardown.plan(id, options),
    'servers.teardown': async ({ planId, typedName }) => ({ jobId: await teardown.execute(planId, typedName) }),
    'artifacts.catalog': ({ refresh }) => artifacts.catalog(refresh),
    'artifacts.install': async ({ build }) => ({ jobId: await artifacts.install(build) }),
    'artifacts.remove': ({ build }) => artifacts.remove(build),
    'jobs.list': () => jobs.list(),
    'jobs.cancel': ({ id }) => jobs.cancel(id),
    'settings.get': settings,
    'settings.update': async (patch) => {
      if (patch.artifactsDir && (jobs.busy || servers().some((s) => !supervisor.isDown(s.id)))) throw new AppError('busy', 'Stop all servers and jobs before moving the artifact folder.')
      const next = await settingsFile.update((s) => Settings.parse({ ...s, ...patch }))
      deps.emit({ type: 'artifacts.changed' })
      void publish()
      return next
    },
    'agents.clients': async () => (deps.agentProgram && (await exists(deps.agentProgram.script)) ? agentClients(deps.agentProgram) : []),
    'keys.list': () => vault.listKeys(),
    'keys.add': ({ label, key }) => vault.addKey(label, key),
    'keys.remove': ({ id }) => vault.removeKey(id),
    'database.status': () => database.status(),
    'database.setLogin': async ({ user, password }) => {
      await vault.setDatabaseLogin(user, password)
      return database.status()
    },
    'app.notices': () => notices.splice(0)
  }

  const answerAgent = agentHandler({
    access: () => settings().agents,
    servers,
    describe: async () => describeServers(await Promise.all(servers().map(viewOf)), deps.appDir),
    portOf: async (s) => (await viewOf(s)).port,
    supervisor,
    waitMs: deps.agentWaitMs
  })
  /** Looks at running processes. The first look also makes the discovery file true again. */
  const observe = async (): Promise<void> => {
    await supervisor.observe()
    if (hasLooked) return
    hasLooked = true
    await publish()
  }
  /** Stops everything and leaves the files on disk up to date. No server or job can start until `reopen`. */
  const close = async (): Promise<void> => {
    await jobs.cancelAll()
    await supervisor.stopAll()
    await logs.settled()
    await publish()
    if (hasLooked) await discovery.save(views)
  }

  const reopen = (): void => {
    jobs.allowStarts()
    supervisor.allowStarts()
  }

  await artifacts.sweep()
  await provisioner.reconcile(notice)
  await retryLeftLogs()

  return { handlers, settings, supervisor, jobs, servers, viewOf, publish, observe, close, reopen, answerAgent }
}
/** Its folder and config come from the worktree, and its port only from the record, so those rules differ. */
function requireWorktreePatch(server: ServerRecord, patch: ServerPatch, isDown: boolean): void {
  const { launch, port } = patch
  if (launch && server.launch.type === 'fxserver') {
    const allowed = launch.type === 'fxserver' && { ...server.launch, build: launch.build, onesync: launch.onesync, extraArgs: launch.extraArgs }
    if (!isDeepStrictEqual(allowed, launch)) throw new AppError('worktree', 'A git worktree server always runs from its worktree. Only its build, OneSync and extra arguments can change.')
  }
  if (port === null) throw new AppError('worktree', 'A git worktree server needs a port of its own.')
  const changes = (launch && !isDeepStrictEqual(launch, server.launch)) || (port !== undefined && port !== server.port)
  if (changes && !isDown) throw new AppError('running', 'Stop it before changing how it starts.')
}
export type App = Awaited<ReturnType<typeof createApp>>
