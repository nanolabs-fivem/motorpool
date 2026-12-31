import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import type { ConsoleLine, RunState, ServerRecord } from '@shared/domain'
import { AppError, messageOf } from './errors'
import { isInside, samePath } from './fsx'
import { commandFor, dataOf, ID_CONVAR, panelUrlOf, portsOf, type Command, type Context } from './launch'
import { isFree, isListening } from './ports'
import { identityOf, ProcIdentity, type Proc, type ProcessTable, type Snapshot } from './processes'
import type { JsonFile } from './store'

export const RunRecords = z.record(z.string(), ProcIdentity)
export type RunRecords = z.infer<typeof RunRecords>

const MAX_LINES = 5000
const MAX_LINE = 4000
const isFx = (p: Proc): boolean => /^FXServer\.exe$/i.test(p.name)

interface Session {
  child: ChildProcessWithoutNullStreams
  identity: ProcIdentity | null
  startedAt: number
  ready: boolean
  stopping: boolean
  exited: Promise<void>
  /** Processes seen below ours, so survivors can be found after it exits. */
  family: Map<number, ProcIdentity>
  game: boolean | null
}
interface Console {
  lines: ConsoleLine[]
  seq: number
  unsent: ConsoleLine[]
}

export interface SupervisorDeps extends Context {
  exeOf: (build: string) => string
  problems: (s: ServerRecord) => Promise<string[]>
  /** Writes what a server needs just before it starts. Returns lines for its console. */
  prepare: (s: ServerRecord) => Promise<string[]>
  /** True while a job is copying the server, tearing it down or making a worktree from it. */
  isLocked: (id: string) => boolean
  table: ProcessTable
  runs: JsonFile<RunRecords>
  graceMs: () => number
  onState: () => void
  onConsole: (id: string, lines: ConsoleLine[]) => void
  onCleared: (id: string) => void
  onStarted: (id: string) => Promise<void>
  /** Overridden in tests to run a stand-in server. */
  command?: (s: ServerRecord) => Command
}

export const BUSY = 'A job is using it: it is being copied or torn down, or a worktree is being made from it.'

interface Verdict {
  sure: ServerRecord | null
  /** Every server it might be. Empty when it is certainly someone else's. */
  maybe: ServerRecord[]
}

/** Full paths on a command line, without the program's own: that says where the build is, not what it runs. */
function pathsIn(p: Proc): string[] {
  const own = p.exe ? p.cmd.toLowerCase().indexOf(p.exe.toLowerCase()) : -1
  const args = own === 0 || own === 1 ? p.cmd.slice(own + p.exe!.length) : p.cmd
  return [...args.matchAll(/(^|[\s"=])([a-z]:[\\/](?:(?!\s[a-z]:[\\/])[^"])*)/gi)].flatMap(([, before, path]) => {
    // Unquoted, a path may end at any space.
    const shorter = before === '"' ? [] : [...path!.matchAll(/\s/g)].map((m) => path!.slice(0, m.index))
    return [path!.trim(), ...shorter]
  })
}

export class Supervisor {
  private readonly sessions = new Map<string, Session>()
  private readonly observed = new Map<string, RunState & { status: 'external' | 'unknown' }>()
  private readonly externals = new Map<string, ProcIdentity>()
  private readonly crashes = new Map<string, RunState & { status: 'crashed' }>()
  private readonly consoles = new Map<string, Console>()
  private readonly queues = new Map<string, Promise<unknown>>()
  /** Starts that have been asked for but not spawned yet. */
  private readonly pending = new Map<string, { cancelled: boolean; done: Promise<void> }>()
  private flushTimer: NodeJS.Timeout | null = null
  private closing = false

  constructor(private readonly deps: SupervisorDeps) {}

  state(id: string): RunState {
    const s = this.sessions.get(id)
    if (s) {
      const base = { since: s.startedAt, pid: s.child.pid ?? 0 }
      if (s.stopping) return { status: 'stopping', ...base }
      return s.ready ? { status: 'running', ...base, game: s.game } : { status: 'starting', ...base }
    }
    return this.observed.get(id) ?? this.crashes.get(id) ?? { status: 'stopped' }
  }
  /** True only when we are sure nothing of this server is running. */
  isDown(id: string): boolean {
    return !this.pending.has(id) && this.idle(id)
  }
  private idle(id: string): boolean {
    return ['stopped', 'crashed'].includes(this.state(id).status)
  }
  console(id: string): ConsoleLine[] {
    return this.consoles.get(id)?.lines ?? []
  }
  /** Number of the newest console line. Numbers go on across starts. */
  lastSeq(id: string): number {
    return this.consoles.get(id)?.seq ?? 0
  }
  /** Adds a line of Motorpool's own to a server's console. */
  note(id: string, text: string): void {
    this.write(id, 'app', text)
  }
  forget(id: string): void {
    this.crashes.delete(id)
    this.consoles.delete(id)
  }

  /** Runs actions with the same key one after another, so a double click cannot start a server twice. */
  private exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(action, action)
    const settled = run.then(
      () => undefined,
      () => undefined
    )
    this.queues.set(id, settled)
    void settled.then(() => this.queues.get(id) === settled && this.queues.delete(id))
    return run
  }

  start(id: string): Promise<void> {
    // One at a time across all servers, so two that share a port cannot both pass the port check.
    const waiting = this.pending.get(id)
    if (waiting && !waiting.cancelled) return waiting.done
    // Started, stopped and started again: the stop applied to the first start only.
    if (waiting) return waiting.done.catch(() => undefined).then(() => this.start(id))
    const ticket = { cancelled: false, done: Promise.resolve() }
    this.pending.set(id, ticket)
    ticket.done = this.exclusive('start', () => this.doStart(id, ticket)).finally(() => this.pending.delete(id))
    return ticket.done
  }
  /** With `ownOnly`, refuses to end anything this app session did not start. */
  stop(id: string, { ownOnly = false } = {}): Promise<void> {
    // Not queued behind a slow start: stopping must always work.
    return this.doStop(id, ownOnly)
  }
  async restart(id: string, { ownOnly = false } = {}): Promise<void> {
    // It could be stopped but not started again, which is not what was asked for.
    if (this.deps.isLocked(id)) throw new AppError('busy', BUSY)
    await this.doStop(id, ownOnly)
    await this.start(id)
  }

  private record(id: string): ServerRecord {
    const server = this.deps.servers().find((s) => s.id === id)
    if (!server) throw new AppError('no-server', 'That server is no longer in the list.')
    return server
  }

  private async doStart(id: string, ticket: { cancelled: boolean }): Promise<void> {
    if (ticket.cancelled) return
    const server = this.record(id)
    if (!server.trusted) throw new AppError('untrusted', 'This server came from a repository. Confirm you trust its code first.')
    await this.observe()
    const now = this.state(id)
    if (now.status === 'unknown') throw new AppError('unknown', 'Something is already running that may be this server. Close it first.')
    if (!this.idle(id)) throw new AppError('running', `${server.name} is already running.`)
    const problems = await this.deps.problems(server)
    if (problems.length) throw new AppError('not-ready', problems.join('\n'))
    await this.checkPorts(server)
    const notes = await this.deps.prepare(server)

    // Checked last, with nothing awaited before the spawn, so a stop, quit or teardown cannot slip in between.
    if (ticket.cancelled) return
    if (this.closing) throw new AppError('closing', 'Motorpool is closing.')
    if (this.deps.isLocked(id)) throw new AppError('busy', BUSY)
    const command = this.deps.command?.(server) ?? commandFor(server, this.deps.exeOf, this.deps.appDir)
    this.crashes.delete(id)
    // What the last run printed must reach the log before the console is emptied.
    this.flush()
    this.consoles.set(id, { lines: [], seq: this.consoles.get(id)?.seq ?? 0, unsent: [] })
    this.deps.onCleared(id)
    for (const note of notes) this.write(id, 'app', note)

    const child = spawn(command.exe, command.args, { cwd: command.cwd, env: command.env, windowsHide: true })
    let exited!: () => void
    const session: Session = {
      child,
      identity: null,
      startedAt: Date.now(),
      ready: false,
      stopping: false,
      exited: new Promise((r) => (exited = r)),
      family: new Map(),
      game: null
    }
    this.sessions.set(id, session)
    this.attach(id, child)
    // 'close' waits for the pipes, which a surviving grandchild can hold open for ever; so give it a moment only.
    let ended = false
    const end = (code: number | null): void => {
      if (ended) return
      ended = true
      // A run record that could not be removed is harmless: it no longer matches any process.
      void this.ended(id, session, code)
        .catch((e) => this.write(id, 'app', messageOf(e)))
        .finally(exited)
    }
    child.once('error', (e) => {
      this.write(id, 'app', messageOf(e))
      end(null)
    })
    child.once('close', end)
    child.once('exit', (code) => setTimeout(() => end(code), 1000))
    this.deps.onState()

    if (child.pid === undefined) return
    void this.awaitReady(server, session)
    // If this look fails, the next observe tries again.
    const snap = await this.deps.table.snapshot().catch(() => null)
    if (snap) await this.identify(id, session, snap)
    await this.deps.onStarted(id)
  }

  private async identify(id: string, session: Session, snap: Snapshot): Promise<void> {
    const proc = snap.get(session.child.pid ?? -1)
    if (session.identity || !proc?.exe || this.sessions.get(id) !== session) return
    session.identity = identityOf(proc)
    await this.deps.runs.update((r) => ({ ...r, [id]: session.identity! }))
    if (this.sessions.get(id) !== session) await this.dropRun(id)
  }

  private async checkPorts(server: ServerRecord): Promise<void> {
    const mine = await portsOf(server, this.deps)
    const wanted = [...mine.game, ...(mine.panel ? [mine.panel] : [])]
    // Compare with our own servers first: one that is still starting is not listening yet.
    for (const other of this.deps.servers()) {
      if (other.id === server.id || this.idle(other.id) || this.state(other.id).status === 'unknown') continue
      const theirs = await portsOf(other, this.deps)
      const port = wanted.find((p) => theirs.game.includes(p) || theirs.panel === p)
      if (port) throw new AppError('port', `Port ${port} is in use by ${other.name}. Stop it first, or change one of the ports.`)
    }
    for (const port of wanted) if (!(await isFree(port))) throw new AppError('port', `Port ${port} is in use by another program.`)
  }

  private async awaitReady(server: ServerRecord, session: Session): Promise<void> {
    const ports = await portsOf(server, this.deps).catch(() => ({ game: [], panel: null }))
    const url = panelUrlOf(server.launch)
    const port = url ? Number(new URL(url).port) : ports.game[0]
    while (this.sessions.get(server.id) === session && !session.ready) {
      await new Promise((r) => setTimeout(r, port ? 500 : 3000))
      if (!port || (await isListening(port))) session.ready = true
    }
    if (this.sessions.get(server.id) === session) this.deps.onState()
  }

  private async ended(id: string, session: Session, code: number | null): Promise<void> {
    // A manager can die and leave its game server holding the port.
    await this.killSurvivors(id, session).catch((e) => this.write(id, 'app', messageOf(e)))
    if (this.sessions.get(id) !== session) return
    this.sessions.delete(id)
    if (session.stopping || code === 0) this.write(id, 'app', 'Stopped.')
    else {
      this.crashes.set(id, { status: 'crashed', at: Date.now(), exitCode: code, reason: this.reason(id) })
      this.write(id, 'app', code === null ? 'It could not run.' : `It stopped unexpectedly with code ${code}.`)
    }
    this.deps.onState()
    await this.dropRun(id)
  }

  private async killSurvivors(id: string, session: Session): Promise<void> {
    if (!session.family.size) return
    const snap = await this.deps.table.snapshot()
    for (const member of session.family.values()) {
      if (!snap.find(member)) continue
      this.write(id, 'app', 'Stopping a process it left behind.')
      await this.deps.table.killTree(member)
    }
  }

  private reason(id: string): string | null {
    const lines = this.console(id).filter((l) => l.stream === 'out' || l.stream === 'err')
    const plain = lines.map((l) => l.text.replace(/\u001b\[[0-9;]*m/g, '').trim())
    const fatal = plain.findLast((t) => /fatal error/i.test(t)) ?? plain.findLast((t) => /\berror\b/i.test(t))
    return fatal ? fatal.replace(/^.*?fatal error:\s*/i, '').slice(0, 400) : null
  }

  private async doStop(id: string, ownOnly = false): Promise<void> {
    const server = this.record(id)
    const waiting = this.pending.get(id)
    if (waiting && !this.sessions.has(id)) {
      waiting.cancelled = true
      await waiting.done.catch(() => undefined)
    }
    const session = this.sessions.get(id)
    if (!session && ownOnly) {
      if (waiting) return
      throw new AppError('not-ours', `${server.name} is not running under Motorpool.`)
    }
    if (!session) {
      await this.observe()
      const state = this.state(id)
      if (state.status === 'unknown') throw new AppError('unknown', 'Motorpool cannot tell whether that process is this server, so it will not stop it. Close it where you started it.')
      const target = this.externals.get(id)
      if (state.status === 'external' && target) {
        await this.deps.table.killTree(target)
        await this.dropRun(id)
        await this.observe()
      }
      return
    }
    if (session.stopping) return session.exited
    session.stopping = true
    this.deps.onState()
    // Learn the family now, while the links to it still exist.
    await this.observe().catch(() => undefined)
    if (server.launch.type !== 'program') {
      this.write(id, 'app', 'Stopping…')
      session.child.stdin.write('quit\n')
      const gone = await Promise.race([session.exited.then(() => true), new Promise<false>((r) => setTimeout(r, this.deps.graceMs(), false))])
      if (gone) return
      this.write(id, 'app', 'It did not stop in time, so it is being ended by force.')
    }
    try {
      if (session.identity) await this.deps.table.killTree(session.identity)
      else session.child.kill()
    } catch (e) {
      // It is still running, so say so and let the user try again.
      session.stopping = false
      this.write(id, 'app', messageOf(e))
      this.deps.onState()
      throw e
    }
    await session.exited
  }

  command(id: string, text: string): void {
    const session = this.sessions.get(id)
    if (!session || session.stopping) throw new AppError('no-console', 'It is not running under Motorpool, so it cannot take commands.')
    if (this.record(id).launch.type === 'program') throw new AppError('no-console', 'This program does not read commands from its console. Use its panel.')
    this.write(id, 'in', text)
    session.child.stdin.write(`${text}\n`)
  }

  async stopAll(): Promise<void> {
    this.closing = true
    const all = Promise.allSettled([...new Set([...this.pending.keys(), ...this.sessions.keys()])].map((id) => this.doStop(id)))
    // Quitting must not hang on a process Windows will not end.
    await Promise.race([all, new Promise((r) => setTimeout(r, this.deps.graceMs() + 30_000))])
    this.flush()
  }

  /** Ends the refusal that `stopAll` leaves behind, for when the app stays open after all. */
  allowStarts(): void {
    this.closing = false
  }

  /** Looks at running processes and works out which servers were started elsewhere. */
  observe(): Promise<void> {
    // One at a time, so an older look can never overwrite a newer one.
    return this.exclusive('observe', () => this.look())
  }
  private async look(): Promise<void> {
    const snap = await this.deps.table.snapshot()
    // One list for the whole look. A settings save replaces the records, so they are only ever compared by id.
    const servers = this.deps.servers()
    const before = JSON.stringify([...this.observed, ...[...this.sessions].map(([id, s]) => [id, s.game])])
    const claimed = new Set<Proc>()

    for (const [id, session] of this.sessions) {
      await this.identify(id, session, snap)
      const proc = session.identity ? snap.find(session.identity) : undefined
      if (!proc) continue
      const family = snap.descendants(proc)
      for (const p of [proc, ...family]) claimed.add(p)
      for (const p of family) if (p.exe) session.family.set(p.pid, identityOf(p))
      const server = servers.find((s) => s.id === id)
      session.game = server && server.launch.type !== 'fxserver' ? family.some(isFx) : null
    }

    const verdicts = new Map<Proc, Verdict>()
    for (const p of snap.all) if (isFx(p) && !claimed.has(p)) verdicts.set(p, await this.judge(p, snap, servers))

    // Nothing is awaited until every server is judged, or one could look stopped for a moment.
    const gone: string[] = []
    this.observed.clear()
    this.externals.clear()
    const idle = servers.filter((s) => !this.sessions.has(s.id))
    const claim = (server: ServerRecord, proc: Proc): void => {
      const family = snap.descendants(proc)
      for (const p of [proc, ...family]) claimed.add(p)
      this.externals.set(server.id, identityOf(proc))
      this.observed.set(server.id, { status: 'external', pid: proc.pid, since: proc.created || null, game: server.launch.type === 'fxserver' ? null : family.some(isFx) })
    }

    const runs = this.deps.runs.get()
    for (const server of idle) {
      const recorded = runs[server.id] && snap.find(runs[server.id]!)
      const proc = recorded ?? this.recognise(server, snap, claimed, idle, verdicts)
      if (proc) claim(server, proc)
      else if (runs[server.id]) gone.push(server.id)
    }
    for (const server of idle) {
      if (this.observed.has(server.id)) continue
      const managers = server.launch.type === 'program' ? this.runningAs(server.launch.exe, snap, claimed) : []
      const strays = [...verdicts].filter(([p, v]) => !claimed.has(p) && v.maybe.some((s) => s.id === server.id)).map(([p]) => p)
      const pids = [...managers, ...strays].map((p) => p.pid)
      if (pids.length) this.observed.set(server.id, { status: 'unknown', pids })
    }
    if (before !== JSON.stringify([...this.observed, ...[...this.sessions].map(([id, s]) => [id, s.game])])) this.deps.onState()
    for (const id of gone) if (!this.sessions.has(id)) await this.dropRun(id)
  }

  /**
   * Which server an FXServer belongs to, strongest evidence first: our own id, then where it runs and what it was
   * told to run, then the script that launched it. A script's window can outlive its server and start another,
   * so it only counts when the process itself says nothing.
   */
  private async judge(p: Proc, snap: Snapshot, servers: ServerRecord[]): Promise<Verdict> {
    // Without a path we could not prove later that it is still the same process.
    if (!p.exe) return { sure: null, maybe: servers }
    const decide = (found: ServerRecord[]): Verdict => ({ sure: found.length === 1 ? found[0]! : null, maybe: found })

    const id = new RegExp(`${ID_CONVAR}"?\\s+"?(\\w+)`).exec(p.cmd)?.[1]
    const named = servers.filter((s) => s.id === id)
    if (named.length) return decide(named)

    // Links, substituted drives and short names can all make one folder look like two.
    const cwd = p.cwd && (await realpath(p.cwd).catch(() => null))
    const places = [p.cwd, cwd, ...pathsIn(p)].filter((x) => x !== null)
    const pointed = await this.serversAt(places, servers)
    if (pointed.length) return decide(pointed)

    const scripts = snap.ancestors(p).filter((a) => /^cmd\.exe$/i.test(a.name))
    const hinted = await this.serversAt(scripts.flatMap(pathsIn), servers)
    if (!cwd || isInside(cwd, await realpath(dirname(p.exe)).catch(() => dirname(p.exe!)))) return hinted.length ? decide(hinted) : { sure: null, maybe: servers }
    // It runs in a folder that is none of ours, so it is someone else's unless something still hints at one.
    return { sure: null, maybe: servers.filter((s) => hinted.includes(s) || isInside(p.exe!, s.rootDir)) }
  }

  private async serversAt(paths: string[], servers: ServerRecord[]): Promise<ServerRecord[]> {
    if (!paths.length) return []
    const both = async (path: string): Promise<string[]> => [path, await realpath(path).catch(() => path)]
    const places = await Promise.all(paths.map(both))
    const roots = await Promise.all(
      servers.map(async (server) => {
        // Its data folder belongs inside its worktree. Through a link it could be the parent's, and so not its own.
        if (server.worktree) return { server, dirs: await both(server.rootDir) }
        const l = server.launch
        const data = dataOf(l)?.dir ?? (l.type === 'txadmin' ? l.dataDir : server.rootDir)
        return { server, dirs: [...(await both(server.rootDir)), ...(await both(data))] }
      })
    )
    const found = new Set<string>()
    for (const place of places) {
      const here = roots.filter(({ dirs }) => dirs.some((dir) => place.some((path) => isInside(path, dir)))).map((r) => r.server)
      // A worktree may sit inside its parent's folder. What is in the worktree is not the parent's.
      for (const server of here) if (!here.some((s) => s.worktree?.parentId === server.id)) found.add(server.id)
    }
    return servers.filter((s) => found.has(s.id))
  }

  private runningAs(exe: string, snap: Snapshot, claimed: Set<Proc>): Proc[] {
    const matches = snap.all.filter((p) => p.exe && !claimed.has(p) && samePath(p.exe, exe))
    // Some programs relaunch themselves; the outermost one is the one to stop.
    return matches.filter((p) => !snap.ancestors(p).some((a) => matches.includes(a)))
  }

  /** Finds the process that certainly is this server, whatever build it runs from. */
  private recognise(server: ServerRecord, snap: Snapshot, claimed: Set<Proc>, idle: ServerRecord[], verdicts: Map<Proc, Verdict>): Proc | undefined {
    const l = server.launch
    if (l.type === 'program') {
      const rivals = idle.filter((s) => s.launch.type === 'program' && samePath(s.launch.exe, l.exe))
      const running = this.runningAs(l.exe, snap, claimed)
      if (running.length === 1 && rivals.length === 1) return running[0]
      if (running.length) return undefined
    }
    const mine = [...verdicts].filter(([p, v]) => v.sure?.id === server.id && !claimed.has(p)).map(([p]) => p)
    return mine.find((p) => !snap.ancestors(p).some((a) => mine.includes(a)))
  }

  private async dropRun(id: string): Promise<void> {
    await this.deps.runs.update(({ [id]: _gone, ...rest }) => rest)
  }

  private attach(id: string, child: ChildProcessWithoutNullStreams): void {
    child.stdin.on('error', () => undefined)
    for (const stream of ['out', 'err'] as const) {
      const pipe = stream === 'out' ? child.stdout : child.stderr
      const decoder = new StringDecoder('utf8')
      let rest = ''
      pipe.on('data', (chunk: Buffer) => {
        const parts = (rest + decoder.write(chunk)).split(/\r?\n/)
        rest = parts.pop()!
        for (const line of parts) this.write(id, stream, line)
        if (rest.length > MAX_LINE) {
          this.write(id, stream, rest)
          rest = ''
        }
      })
      pipe.on('end', () => rest && this.write(id, stream, rest))
    }
  }

  private write(id: string, stream: ConsoleLine['stream'], text: string): void {
    const console = this.consoles.get(id) ?? { lines: [], seq: 0, unsent: [] }
    this.consoles.set(id, console)
    const line = { seq: ++console.seq, at: Date.now(), stream, text: text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text }
    console.lines.push(line)
    if (console.lines.length > MAX_LINES + 500) console.lines = console.lines.slice(-MAX_LINES)
    console.unsent.push(line)
    this.flushTimer ??= setTimeout(() => this.flush(), 60)
  }
  private flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    for (const [id, console] of this.consoles) {
      if (console.unsent.length) this.deps.onConsole(id, console.unsent.slice(-MAX_LINES))
      console.unsent = []
    }
  }
}
