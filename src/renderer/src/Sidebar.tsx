import { FolderPlus, GitBranch, Package, Play, Plus, Settings, Square } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { Job, ServerView } from '@shared/domain'
import { describe } from './format'
import { canStop, startBlock } from './serverActions'
import { select, start, stop, useApp, type Pane } from './state'
import { Mark, Tooltip, useNow } from './ui'
import { UpdatePrompt } from './Updates'

const branchOf = (s: ServerView): string => s.branch ?? 'detached'

export function Sidebar() {
  const { loaded, servers, jobs, page, pane } = useApp()
  const scroll = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [overflows, setOverflows] = useState(false)
  useEffect(() => {
    const box = scroll.current!
    const sizes = new ResizeObserver(() => setOverflows(box.scrollHeight > box.clientHeight))
    sizes.observe(box)
    sizes.observe(content.current!)
    return () => sizes.disconnect()
  }, [])
  const showing = (type: Pane['type']): boolean => page === 'servers' && pane.type === type
  const openPane = (next: Pane): void => useApp.setState({ page: 'servers', pane: next })

  return (
    <nav className="side" aria-label="Motorpool">
      <Nav icon={<Plus size={16} />} shortcut="N" current={showing('new')} onClick={() => openPane({ type: 'new' })}>
        New server
      </Nav>
      <Nav icon={<FolderPlus size={16} />} shortcut="O" current={showing('add')} onClick={() => openPane({ type: 'add', dir: null })}>
        Add existing folder
      </Nav>
      <div className="side-list" ref={scroll}>
        <div ref={content}>
          {loaded && !servers.length && <p className="hint side-empty">Your servers will be listed here.</p>}
          <ServerList />
        </div>
      </div>
      <div className={`side-foot ${overflows ? 'is-divided' : ''}`}>
        <UpdatePrompt />
        {Object.values(jobs).filter((j) => j.status === 'running').map((job) => (
          <JobRow key={job.id} job={job} current={showing('job') && pane.type === 'job' && pane.id === job.id} />
        ))}
        <Nav icon={<Package size={16} />} current={page === 'artifacts'} onClick={() => useApp.setState({ page: 'artifacts' })}>
          Artifacts
        </Nav>
        <Nav icon={<Settings size={16} />} current={page === 'settings'} onClick={() => useApp.setState({ page: 'settings' })}>
          Settings
        </Nav>
      </div>
    </nav>
  )
}

function Nav({ icon, shortcut, current, onClick, children }: { icon: ReactNode; shortcut?: string; current: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="nav" aria-current={current ? 'page' : undefined} aria-keyshortcuts={shortcut && `Control+${shortcut}`} onClick={onClick}>
      {icon}
      {children}
      {shortcut && <kbd aria-hidden>Ctrl {shortcut}</kbd>}
    </button>
  )
}

function JobRow({ job, current }: { job: Job; current: boolean }) {
  const step = Math.min(job.steps.filter((s) => s.status === 'done').length + 1, job.steps.length)
  return (
    <div className={`item job-row ${current ? 'is-current' : ''}`}>
      <button
        type="button"
        className="item-main list-row"
        aria-current={current || undefined}
        onClick={() => useApp.setState(job.kind === 'artifact' ? { page: 'artifacts' } : { page: 'servers', pane: { type: 'job', id: job.id } })}
      >
        <Mark mark="start" />
        <b title={job.title}>{job.title}</b>
        <span className="item-line">
          Step {step} of {job.steps.length}
        </span>
      </button>
    </div>
  )
}

/** One tab stop: Up and Down move between servers, Right reaches a row's button. */
function ServerList() {
  const { servers, selected, page, pane, settings } = useApp()
  const nameOf = (id: string): string => servers.find((s) => s.id === id)?.name ?? 'a server not listed'
  const now = useNow()
  const list = useRef<HTMLDivElement>(null)
  const groups = [...Map.groupBy(servers, (s) => s.client)].sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
  const order = groups.flatMap(([, g]) => g)
  const rowOf = (id: string): HTMLElement | null | undefined => list.current?.querySelector<HTMLElement>(`[data-id="${id}"]`)

  const onKey = (e: KeyboardEvent): void => {
    const row = (e.target as HTMLElement).closest('.item')
    const id = row?.querySelector<HTMLElement>('[data-id]')?.dataset.id ?? selected
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      return row?.querySelector<HTMLElement>(e.key === 'ArrowRight' ? '.row-action' : '.item-main')?.focus()
    }
    const at = order.findIndex((s) => s.id === id)
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: order.length - 1 }[e.key]
    const next = to === undefined ? undefined : order[to]
    if (!next) return
    e.preventDefault()
    select(next.id)
    rowOf(next.id)?.focus()
  }

  return (
    <div ref={list} onKeyDown={onKey}>
      {groups.map(([client, group]) => (
        <div key={client} role="group" aria-label={client || 'No client'}>
          <h2 title={client || undefined}>{client || 'No client'}</h2>
          {group.map((s) => {
            const d = describe(s, now, settings?.stopGraceSeconds ?? 0)
            const current = s.id === selected && page === 'servers' && pane.type === 'server'
            return (
              <div key={s.id} className={`item ${current ? 'is-current' : ''} ${s.worktree ? 'is-worktree' : ''} ${d.mark === 'crash' ? 'is-crashed' : ''}`}>
                <button type="button" className="item-main list-row" data-id={s.id} tabIndex={s.id === (selected ?? order[0]?.id) ? 0 : -1} aria-current={current || undefined} onClick={() => select(s.id)}>
                  <Mark mark={d.mark} />
                  <b title={s.name}>{s.name}</b>
                  <span className="item-port mono">{s.port ?? ''}</span>
                  <span className="item-line" title={d.line}>{d.line}</span>
                  {s.worktree && (
                    <span className="item-branch">
                      <GitBranch size={12} aria-hidden />
                      <span className="mono" title={branchOf(s)}>{branchOf(s)}</span>
                      <span title={`Worktree of ${nameOf(s.worktree.parentId)}`}>of {nameOf(s.worktree.parentId)}</span>
                    </span>
                  )}
                </button>
                <RowAction server={s} />
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

function RowAction({ server }: { server: ServerView }) {
  const stops = canStop(server)
  const label = `${stops ? 'Stop' : 'Start'} ${server.name}`
  const blocked = stops ? null : server.run.status === 'stopping' ? 'It is stopping.' : startBlock(server)
  return (
    <Tooltip text={blocked || label}>
      <button
        type="button"
        className="row-action"
        tabIndex={-1}
        aria-label={label}
        aria-disabled={blocked ? true : undefined}
        aria-description={blocked || undefined}
        onClick={() => !blocked && void (stops ? stop : start)(server.id)}
      >
        {stops ? <Square fill="currentColor" aria-hidden /> : <Play fill="currentColor" aria-hidden />}
      </button>
    </Tooltip>
  )
}
