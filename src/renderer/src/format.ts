import type { ServerView, UpdateStatus } from '@shared/domain'

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} m`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h} h ${m % 60} m` : `${Math.floor(h / 24)} d ${h % 24} h`
}
export const clock = (at: number): string => new Date(at).toLocaleTimeString('en-GB')
export const clockShort = (at: number): string => clock(at).slice(0, 5)
export const day = (at: number | string): string => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
export const when = (at: number | string): string => `${new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${clockShort(new Date(at).getTime())}`
export const megabytes = (bytes: number | null): string => (bytes === null ? 'Unknown' : `${Math.round(bytes / 1_048_576)} MB`)
export const daysUntil = (iso: string, now = Date.now()): number => Math.ceil((new Date(iso).getTime() - now) / 86_400_000)
export const slug = (name: string): string => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
export const fileName = (path: string): string => path.split(/[\\/]/).at(-1) ?? path

/** What a manager is called in sentences. */
export function programName(s: ServerView): string {
  if (s.launch.type === 'txadmin') return 'txAdmin'
  if (s.launch.type !== 'program') return 'FXServer'
  return /fxmanager/i.test(s.launch.exe) ? 'fxManager' : fileName(s.launch.exe)
}

export interface DescribedUpdate {
  version: string
  text: string
  action: 'Update' | 'Install' | 'Try again' | null
  percent: number | null
}
export function describeUpdate(u: UpdateStatus): DescribedUpdate | null {
  if (u.status === 'none') return null
  const shown = { version: u.version, action: null, percent: null }
  switch (u.status) {
    case 'available':
      return { ...shown, text: `Motorpool ${u.version} is available`, action: 'Update' }
    case 'downloading':
      return { ...shown, text: `Downloading ${u.version}`, percent: Math.floor(u.percent) }
    case 'ready':
      return { ...shown, text: `${u.version} is ready to install`, action: 'Install' }
    case 'installing':
      return { ...shown, text: `Installing ${u.version}. Motorpool will close and reopen by itself.` }
    case 'failed':
      return { ...shown, text: u.message, action: 'Try again' }
  }
}

/** Later hides a version only while it is waiting for you, never while it is being worked on. */
export function updatePrompt(u: UpdateStatus, dismissed: string | null): DescribedUpdate | null {
  const shown = describeUpdate(u)
  return shown?.action && shown.version === dismissed ? null : shown
}

/** The shape and colour that stand for a state. */
export type Mark = 'off' | 'start' | 'run' | 'rundown' | 'stopping' | 'ext' | 'extdown' | 'unk' | 'crash'
export interface Described {
  mark: Mark
  /** Second line in the list. */
  line: string
  title: string
  /** Shown beside the title. Empty when there is nothing to add. */
  detail: string
  /** Set when there is something to act on. */
  notice: { tone: 'fault' | 'wait' | 'ext' | 'info'; text: string } | null
}
/** One place that turns a state into shape, colour and words. */
export function describe(s: ServerView, now: number, graceSeconds: number): Described {
  const r = s.run
  const program = programName(s)
  switch (r.status) {
    case 'stopped': {
      const line = s.problems.length ? "Stopped. Can't start" : s.portHeldBy ? `Stopped. ${s.portHeldBy.name} has its port` : s.trusted ? 'Stopped' : 'Stopped. Not run before'
      return { mark: 'off', line, title: 'Stopped', detail: s.lastStartedAt ? `Last run ${when(s.lastStartedAt)}` : 'Not run yet', notice: startNotice(s) }
    }
    case 'starting': {
      const ran = duration(now - r.since)
      return { mark: 'start', line: `Starting, ${ran}`, title: 'Starting', detail: ran, notice: now - r.since > 60_000 ? { tone: 'wait', text: 'It is not answering yet. The console may say why.' } : null }
    }
    case 'running':
      if (r.game === false)
        return { mark: 'rundown', line: `${program} on, game down`, title: 'Game server is down', detail: '', notice: { tone: 'info', text: `${program} is running, ${duration(now - r.since)}. Start the game from its panel.` } }
      return { mark: 'run', line: `Running ${duration(now - r.since)}`, title: 'Running', detail: duration(now - r.since) + (r.game ? '. Game server is up' : ''), notice: null }
    case 'stopping':
      return { mark: 'stopping', line: 'Stopping', title: 'Stopping', detail: s.launch.type === 'program' ? '' : `It will be forced to stop after ${graceSeconds} s.`, notice: null }
    case 'external':
      return r.game === false
        ? { mark: 'extdown', line: 'On, game down', title: 'Game server is down', detail: '', notice: { tone: 'info', text: `${program} is running outside Motorpool.` } }
        : { mark: 'ext', line: 'Running, not started here', title: 'Running outside Motorpool', detail: 'No console here until you restart it.', notice: null }
    case 'unknown':
      return { mark: 'unk', line: 'Might be running', title: 'Might be running', detail: '', notice: { tone: 'ext', text: `A running process (PID ${r.pids.join(', ')}) could be this server. Motorpool won't stop it, start another or tear this down. Close it yourself first.` } }
    case 'crashed':
      return {
        mark: 'crash',
        line: `Crashed ${clockShort(r.at)}${r.exitCode === null ? '' : `, exit code ${r.exitCode}`}`,
        title: `Crashed at ${clockShort(r.at)}`,
        detail: '',
        notice: { tone: 'fault', text: `${r.reason ?? 'It stopped without giving a reason.'}${r.exitCode === null ? '' : ` Exit code ${r.exitCode}.`}` }
      }
  }
}

/** Why a server that is not running can't be started yet. */
export function startNotice(s: ServerView): { tone: 'wait'; text: string } | null {
  if (s.problems[0]) return { tone: 'wait', text: `Can't start yet. ${s.problems[0]}` }
  const held = s.portHeldBy
  return held && { tone: 'wait', text: `Can't start yet. ${held.name} is using its port${s.port ? `, ${s.port}` : ''}. ${held.name} will be stopped if you go on.` }
}
