import { create } from 'zustand'
import type { Input, Method, MotorpoolApi, Output } from '@shared/contract'
import type { ConsoleLine, CreateRequest, Job, ServerView, Settings, Source, UpdateStatus } from '@shared/domain'
import type { Checkout } from './worktree'

declare global {
  interface Window {
    motorpool: MotorpoolApi
  }
}
export function call<M extends Method>(method: M, ...args: Input<M> extends undefined ? [] : [Input<M>]): Promise<Output<M>> {
  return window.motorpool.call(method, ...args)
}

export type Pane = { type: 'server' } | { type: 'new' } | { type: 'add'; dir: string | null } | { type: 'job'; id: string }
export interface Toast {
  id: number
  text: string
  tone: 'ok' | 'fault'
  serverId: string | null
}
export type DraftSource = Exclude<Source, { type: 'worktree' }> | { type: 'worktree'; parentId: string; checkout?: Checkout; carry: string[] }
/** The optional fields are unset until the user chooses; until then the form shows a default that follows the source. */
export interface Draft {
  source: DraftSource
  client: string
  port: string
  touched: boolean
  name?: string
  folder?: string
  build?: string
  licenseKeyId?: string | null
  database?: CreateRequest['database']
}

interface State {
  loaded: boolean
  servers: ServerView[]
  jobs: Record<string, Job>
  settings: Settings | null
  page: 'servers' | 'artifacts' | 'settings'
  pane: Pane
  selected: string | null
  tab: 'console' | 'settings'
  consoles: Record<string, ConsoleLine[]>
  history: Record<string, string[]>
  /** Last failed action per server, shown under its state bar. */
  errors: Record<string, string | null>
  askTrust: string | null
  tearingDown: string | null
  artifactsVersion: number
  draft: Draft | null
  toasts: Toast[]
  version: string | null
  update: UpdateStatus | null
  dismissedUpdate: string | null
}
export const useApp = create<State>()(() => ({
  loaded: false, servers: [], jobs: {}, settings: null, page: 'servers', pane: { type: 'server' }, selected: null, tab: 'console',
  consoles: {}, history: {}, errors: {}, askTrust: null, tearingDown: null, artifactsVersion: 0, draft: null, toasts: [],
  version: null, update: null, dismissedUpdate: null
}))
const set = useApp.setState
const get = useApp.getState

export const textOf = (e: unknown): string => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : String(e))

let toastId = 0
export function toast(text: string, tone: Toast['tone'], serverId: string | null = null): void {
  set((s) => ({ toasts: [...s.toasts.slice(-3), { id: ++toastId, text, tone, serverId }] }))
}
export const dismiss = (id: number): void => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))

export function select(id: string): void {
  set({ page: 'servers', pane: { type: 'server' }, selected: id, askTrust: null })
  if (!get().consoles[id]) void loadConsole(id)
}
async function loadConsole(id: string): Promise<void> {
  const lines = await call('servers.console', { id }).catch(() => [])
  // Lines may have arrived by event while we were asking.
  set((s) => {
    const live = s.consoles[id] ?? []
    const from = live[0]?.seq ?? Infinity
    return { consoles: { ...s.consoles, [id]: [...lines.filter((l) => l.seq < from), ...live] } }
  })
}

const fail = (id: string, text: string | null): void => set((s) => ({ errors: { ...s.errors, [id]: text } }))
async function act(id: string, action: () => Promise<unknown>): Promise<void> {
  fail(id, null)
  try {
    await action()
  } catch (e) {
    fail(id, textOf(e))
  }
}
export const clearError = (id: string): void => fail(id, null)
export async function start(id: string): Promise<void> {
  const server = get().servers.find((s) => s.id === id)
  if (server && !server.trusted) {
    select(id)
    return set({ askTrust: id })
  }
  await act(id, () => call('servers.start', { id }))
}
export const trustAndStart = (id: string): Promise<void> =>
  act(id, async () => {
    await call('servers.trust', { id })
    set({ askTrust: null })
    await call('servers.start', { id })
  })
export const stop = (id: string): Promise<void> => act(id, () => call('servers.stop', { id }))
export const restart = (id: string): Promise<void> => act(id, () => call('servers.restart', { id }))
export const swap = (stopId: string, startId: string): Promise<void> =>
  act(startId, async () => {
    await call('servers.stop', { id: stopId })
    await call('servers.start', { id: startId })
  })
export const open = (id: string, target: 'folder' | 'editor' | 'game' | 'panel'): Promise<void> => act(id, () => call('servers.open', { id, target }))
export const send = (id: string, text: string): Promise<void> => {
  set((s) => ({ history: { ...s.history, [id]: [...(s.history[id] ?? []).filter((h) => h !== text), text].slice(-100) } }))
  return act(id, () => call('servers.command', { id, text }))
}

export const dismissUpdate = (version: string): void => set({ dismissedUpdate: version })
export function installUpdate(): Promise<void> {
  set({ dismissedUpdate: null })
  return call('updates.install')
}
export async function checkForUpdates(): Promise<UpdateStatus> {
  const update = await call('updates.check')
  set({ update })
  return update
}

const unsaved = new Set<string>()
/** Main asks before an update closes the app while anything here would be lost. */
export function reportUnsaved(source: string, dirty: boolean): void {
  const before = unsaved.size > 0
  if (dirty) unsaved.add(source)
  else unsaved.delete(source)
  const after = unsaved.size > 0
  if (after !== before) void call('updates.setUnsaved', after).catch((e) => toast(textOf(e), 'fault'))
}
/** The draft outlives its form, so it counts until it is discarded or created. */
useApp.subscribe((s, previous) => {
  const touched = !!s.draft?.touched
  if (touched !== !!previous.draft?.touched) reportUnsaved('draft', touched)
})

export function connect(): void {
  window.motorpool.on((event) => {
    switch (event.type) {
      case 'servers.changed': {
        const before = new Map(get().servers.map((s) => [s.id, s.run.status]))
        for (const s of event.servers) {
          const looking = get().page === 'servers' && get().pane.type === 'server' && get().selected === s.id
          if (s.run.status === 'crashed' && before.has(s.id) && before.get(s.id) !== 'crashed' && !looking) toast(`${s.name} crashed. ${s.run.reason ?? ''}`, 'fault', s.id)
        }
        const gone = get().selected && !event.servers.some((s) => s.id === get().selected)
        set({ servers: event.servers, loaded: true, ...(gone || !get().selected ? { selected: event.servers[0]?.id ?? null } : {}) })
        const selected = get().selected
        if (selected && !get().consoles[selected]) void loadConsole(selected)
        break
      }
      case 'console':
        set((s) => ({ consoles: { ...s.consoles, [event.id]: [...(s.consoles[event.id] ?? []), ...event.lines].slice(-5000) } }))
        break
      case 'console.cleared':
        set((s) => ({ consoles: { ...s.consoles, [event.id]: [] } }))
        break
      case 'artifacts.changed':
        set((s) => ({ artifactsVersion: s.artifactsVersion + 1 }))
        void call('settings.get').then((settings) => set({ settings }))
        break
      case 'update':
        set({ update: event.update })
        break
      case 'job': {
        const { job } = event
        const was = get().jobs[job.id]?.status
        set((s) => ({ jobs: { ...s.jobs, [job.id]: job } }))
        if (was === 'running' && job.status !== 'running') finished(job)
      }
    }
  })
  void Promise.all([call('servers.list'), call('jobs.list'), call('settings.get'), call('app.notices')])
    .then(([servers, jobs, settings, notices]) => {
      set({ servers, settings, jobs: Object.fromEntries(jobs.map((j) => [j.id, j])), loaded: true })
      if (servers[0] && !get().selected) select(servers[0].id)
      showNotices(notices)
    })
    .catch((e) => toast(textOf(e), 'fault'))
  void call('updates.get').then(
    // An event that got here first is newer than this answer.
    ({ current, update }) => set((s) => ({ version: current, update: s.update ?? update })),
    (e) => toast(textOf(e), 'fault')
  )
}

const showNotices = (notices: string[]): void => notices.forEach((n) => toast(n, 'fault'))

function finished(job: Job): void {
  void call('app.notices').then(showNotices, (e) => toast(textOf(e), 'fault'))
  const { pane, page } = get()
  const open = pane.type === 'job' && pane.id === job.id
  const watching = open && page === 'servers'
  if (job.status === 'done') {
    if (job.kind === 'create') {
      set({ draft: null })
      if (watching && job.resultId) select(job.resultId)
      else if (open) set({ pane: { type: 'server' }, selected: job.resultId })
    } else if (open) set({ pane: { type: 'server' } })
    if (!(watching && job.kind === 'create')) toast(`${job.title.replace(/^(Create|Tear down) /, '').replace(/^Install b/, 'B')} ${job.kind === 'teardown' ? 'is gone.' : job.kind === 'create' ? 'is ready.' : 'is installed.'}`, 'ok', job.kind === 'create' ? job.resultId : null)
  } else if (job.status === 'failed' && !watching) toast(`${job.title} failed. ${job.error ?? ''}`, 'fault')
  else if (job.status === 'cancelled' && open && job.clean) set({ pane: job.kind === 'create' ? { type: 'new' } : { type: 'server' } })
}
