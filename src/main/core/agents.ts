import { stripVTControlCharacters } from 'node:util'
import { ZodError } from 'zod'
import { AgentRequest, agentTools, PIPE_VERSION, type AgentInput, type AgentTool } from '@shared/agents'
import type { Reply } from '@shared/contract'
import { AbsPath, type AgentAccess, type AgentClient, type RunState, type ServerRecord } from '@shared/domain'
import { realFolder, requireSameCheckout, serverHere } from './checkouts'
import type { ServerDescription } from './discovery'
import { AppError, messageOf } from './errors'
import { newId } from './fsx'
import type { Supervisor } from './supervisor'

/** Codex gives a tool 60 seconds unless told otherwise. */
const WAIT_MS = 45_000
const MAX_CHARS = 20_000

export interface AgentDeps {
  access: () => AgentAccess
  servers: () => ServerRecord[]
  describe: () => Promise<ServerDescription[]>
  portOf: (server: ServerRecord) => Promise<number | null>
  supervisor: Supervisor
  /** Overridden in tests. */
  waitMs?: number
}
type Tools = { [T in AgentTool]: (input: AgentInput<T>, cwd: string) => Promise<unknown> }

/** Answers what agents ask through the pipe. Whoever sends it, every request is checked here. */
export function agentHandler({ access, servers, describe, portOf, supervisor, waitMs = WAIT_MS }: AgentDeps): (request: unknown) => Promise<Reply<unknown>> {
  /** Line numbers start again with the app, so a cursor from before must not match. */
  const session = newId()
  const cursorAt = (id: string, seq: number): string => `${session}.${id}.${seq}`

  const tools: Tools = {
    list_servers: async ({ folder: given }, cwd) => {
      const folder = given ?? drivePath(cwd)
      const { here, note } = await serverHere(servers(), folder)
      return { folder, here: here && { id: here.id, name: here.name }, note, servers: (await describe()).map(({ cfgs: _fileOnly, ...rest }) => rest) }
    },
    read_console: async ({ server: wanted, after, limit }) => {
      const server = find(servers(), wanted)
      const kept = supervisor.console(server.id)
      const last = supervisor.lastSeq(server.id)
      const tail = after === undefined
      const known = tail ? null : seqIn(after, cursorAt(server.id, 0))
      const from = known ?? 0
      const candidates = tail ? kept.toReversed() : kept.filter((l) => l.seq > from)
      const lines: string[] = []
      let next = last
      let chars = 0
      for (const [i, line] of candidates.entries()) {
        // Typed commands may hold secrets.
        if (line.stream === 'in') continue
        const text = plain(line.text)
        if (lines.length === limit || chars + text.length > MAX_CHARS) {
          if (!tail) next = candidates[i - 1]!.seq
          break
        }
        chars += text.length
        lines.push(text)
      }
      const oldest = kept[0]?.seq ?? last + 1
      return {
        server: whoIs(server),
        status: supervisor.state(server.id).status,
        lines: tail ? lines.reverse() : lines,
        next: cursorAt(server.id, next),
        missed: !tail && (known === null || oldest > from + 1)
      }
    },
    start_server: (input, cwd) => act(input, cwd, 'Started', (id) => supervisor.start(id)),
    stop_server: (input, cwd) => act(input, cwd, 'Stopped', (id) => supervisor.stop(id, { ownOnly: true })),
    restart_server: (input, cwd) => act(input, cwd, 'Restarted', (id) => supervisor.restart(id, { ownOnly: true }))
  }

  async function act({ server: wanted, folder }: AgentInput<'start_server'>, cwd: string, done: string, action: (id: string) => Promise<void>): Promise<unknown> {
    const deadline = Date.now() + waitMs
    const server = find(servers(), wanted)
    const { id } = server
    // The session may have begun somewhere else than where the agent works now, so both places count.
    for (const place of [folder, drivePath(cwd)]) await requireSameCheckout(servers(), server, place)
    if (done !== 'Started') requireStoppable(server)

    const before = supervisor.lastSeq(id)
    const at = await realFolder(folder)
    let late = false
    const work = action(id).then(
      () => {
        // A start that was stopped before it ran did not happen.
        if (done === 'Stopped' || supervisor.state(id).status !== 'stopped') supervisor.note(id, `${done} by an agent in ${at}.`)
      },
      (e: unknown) => {
        if (!late) throw e
        supervisor.note(id, `An agent in ${at} asked for this and it failed: ${messageOf(e)}`)
      }
    )
    late = !(await finishesWithin(deadline - Date.now(), work))
    while (!isSettled(id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))

    const run = supervisor.state(id)
    return { server: whoIs(server), status: run.status, port: await portOf(server), reason: reasonOf(run), next: cursorAt(id, before) }
  }
  /** A start that was asked for but has not run yet leaves a server neither down nor in a state of its own. */
  const isSettled = (id: string): boolean => supervisor.isDown(id) || ['running', 'external', 'unknown'].includes(supervisor.state(id).status)

  function requireStoppable(server: ServerRecord): void {
    if (server.launch.type === 'program') throw new AppError('not-ours', `${server.name} can only be ended by force, which agents may not do. Ask the user to do it in Motorpool.`)
    const { status } = supervisor.state(server.id)
    if (status === 'external' || status === 'unknown') throw new AppError('not-ours', `Motorpool did not start ${server.name}, so agents may not stop it. Ask the user to do it.`)
    if (supervisor.isDown(server.id)) throw new AppError('not-running', `${server.name} is not running.`)
  }

  return async (request) => {
    try {
      if (isFromOtherVersion(request)) throw new AppError('version', 'Motorpool was updated. Restart this session.')
      const allowed = access()
      if (allowed === 'off') throw new AppError('off', 'Agents may not use Motorpool. The user can allow it in its settings, under Agents.')
      const { tool, cwd, input } = AgentRequest.parse(request)
      if (!isTool(tool)) throw new AppError('bad-request', 'Unknown tool.')
      if (allowed !== 'control' && agentTools[tool].access !== allowed) throw new AppError('read-only', 'Agents may only look, not start or stop servers. The user can allow it in the settings of Motorpool, under Agents.')
      const run = tools[tool] as (input: unknown, cwd: string) => Promise<unknown>
      return { ok: true, value: await run(agentTools[tool].input.parse(input), cwd) }
    } catch (e) {
      return { ok: false, error: errorOf(e) }
    }
  }
}

const isFromOtherVersion = (request: unknown): boolean => typeof request === 'object' && request !== null && 'v' in request && request.v !== PIPE_VERSION
/** Where the program was started. A network path is never opened: that can leak Windows credentials. */
function drivePath(cwd: string): string {
  if (AbsPath.safeParse(cwd).success) return cwd
  throw new AppError('no-folder', 'This session was not started in a folder on a drive, so Motorpool cannot tell which server it belongs to. Ask the user to start it in one.')
}
const isTool = (name: string): name is AgentTool => Object.hasOwn(agentTools, name)
async function finishesWithin(ms: number, work: Promise<void>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const tooLate = new Promise<false>((r) => (timer = setTimeout(r, Math.max(0, ms), false)))
  return Promise.race([work.then(() => true), tooLate]).finally(() => clearTimeout(timer))
}
const whoIs = ({ id, name, rootDir }: ServerRecord) => ({ id, name, rootDir })
const plain = (text: string): string => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')

function errorOf(e: unknown): { code: string; message: string } {
  if (e instanceof AppError) return { code: e.code, message: e.code === 'untrusted' ? 'This server came from a repository and the user has not trusted its code yet. Ask them to start it in Motorpool.' : e.message }
  if (e instanceof ZodError) return { code: 'invalid', message: e.issues.map((i) => [...i.path, i.message].join(': ')).join('\n') }
  console.error('agent request', e)
  return { code: 'internal', message: 'Something went wrong in Motorpool.' }
}

/** There is never a default, and an id always wins, so a name can never stand in for another server's id. */
function find(servers: ServerRecord[], wanted: string): ServerRecord {
  const exact = servers.find((s) => s.id === wanted)
  if (exact) return exact
  const named = servers.filter((s) => s.name === wanted)
  if (named.length > 1) throw new AppError('ambiguous', `More than one server is called ${wanted}. Use an id: ${named.map((s) => `${s.id} (${s.rootDir})`).join(', ')}.`)
  if (!named[0]) throw new AppError('no-server', `There is no server ${wanted}. Use list_servers to see them.`)
  return named[0]
}

/** The line number in a cursor, or null when it is not from this app session and server. */
function seqIn(cursor: string, sample: string): number | null {
  const own = sample.slice(0, sample.lastIndexOf('.') + 1)
  const seq = cursor.startsWith(own) ? cursor.slice(own.length) : ''
  return /^\d{1,15}$/.test(seq) ? Number(seq) : null
}

function reasonOf(run: RunState): string | null {
  if (run.status !== 'crashed') return null
  return run.reason === null ? `It stopped unexpectedly${run.exitCode === null ? '' : ` with code ${run.exitCode}`}.` : plain(run.reason)
}

export interface AgentProgram {
  /** Our own exe, which runs the script as plain Node. */
  exe: string
  script: string
  /** Set when the app does not use its normal data folder. */
  dataDir: string | null
}
/** PowerShell takes everything in single quotes as it is, apart from its own quotes. It counts typographic ones too. */
const quote = (text: string): string => `'${text.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`
/**
 * Commands to paste in PowerShell. The `--` is quoted because PowerShell drops a bare one when the client is a `.ps1`
 * script, as npm installs them.
 */
export function agentClients({ exe, script, dataDir }: AgentProgram): AgentClient[] {
  const env = ['ELECTRON_RUN_AS_NODE=1', ...(dataDir ? [quote(`MOTORPOOL_DATA=${dataDir}`)] : [])]
  const program = `'--' ${quote(exe)} ${quote(script)}`
  return [
    { name: 'Claude Code', command: `claude mcp add motorpool -s user ${env.map((e) => `-e ${e}`).join(' ')} ${program}` },
    { name: 'Codex', command: `codex mcp add motorpool ${env.map((e) => `--env ${e}`).join(' ')} ${program}` }
  ]
}
