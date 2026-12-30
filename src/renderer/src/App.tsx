import { Check, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Artifacts } from './Artifacts'
import { Servers } from './Servers'
import { SettingsPage } from './SettingsPage'
import { Sidebar } from './Sidebar'
import { dismiss, restart, select, start, stop, useApp, type Toast } from './state'
import { Teardown } from './Teardown'
import { Button, Mark, StripContext } from './ui'

export function App() {
  const page = useApp((s) => s.page)
  const tearingDown = useApp((s) => s.tearingDown)
  const [strip, setStrip] = useState<HTMLElement | null>(null)
  useShortcuts()
  return (
    <StripContext value={strip}>
      <header className="titlebar">
        <span className="app-name">
          <Logo />
          Motorpool
        </span>
        <div className="strip" ref={setStrip} />
      </header>
      <Sidebar />
      <main className="panel">{page === 'servers' ? <Servers /> : page === 'artifacts' ? <Artifacts /> : <SettingsPage />}</main>
      {tearingDown && <Teardown key={tearingDown} id={tearingDown} />}
      <Toasts />
    </StripContext>
  )
}

const Logo = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M1 2H15V14H13V8H9V14H7V4H3V14H1Z" />
  </svg>
)

function Toasts() {
  const toasts = useApp((s) => s.toasts)
  return (
    <div className="toasts" role="status">
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} />
      ))}
    </div>
  )
}
function ToastItem({ toast }: { toast: Toast }) {
  const held = useRef(false)
  useEffect(() => {
    if (toast.tone === 'fault') return
    const timer = setInterval(() => !held.current && dismiss(toast.id), 6000)
    return () => clearInterval(timer)
  }, [toast])
  const hold = (v: boolean) => () => void (held.current = v)
  return (
    <div className="toast" onMouseEnter={hold(true)} onMouseLeave={hold(false)} onFocus={hold(true)} onBlur={hold(false)}>
      {toast.tone === 'fault' ? <Mark mark="crash" /> : <Check size={16} aria-hidden />}
      <p>{toast.text}</p>
      {toast.serverId && (
        <Button
          onClick={() => {
            select(toast.serverId!)
            dismiss(toast.id)
          }}
        >
          Show
        </Button>
      )}
      <Button icon={<X size={16} />} aria-label="Dismiss" onClick={() => dismiss(toast.id)} />
    </div>
  )
}

function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const { tearingDown, selected, servers, page, pane, draft } = useApp.getState()
      if (tearingDown) return
      const key = `${e.ctrlKey ? 'C-' : ''}${e.shiftKey ? 'S-' : ''}${e.key.toLowerCase()}`
      const server = servers.find((s) => s.id === selected)
      const status = server?.run.status
      const actions: Record<string, () => void> = {
        'C-1': () => useApp.setState({ page: 'servers' }),
        'C-2': () => useApp.setState({ page: 'artifacts' }),
        'C-3': () => useApp.setState({ page: 'settings' }),
        'C-n': () => useApp.setState({ page: 'servers', pane: { type: 'new' } }),
        'C-o': () => useApp.setState({ page: 'servers', pane: { type: 'add', dir: null } }),
        'C-`': () => {
          useApp.setState({ page: 'servers', pane: { type: 'server' }, tab: 'console' })
          setTimeout(() => document.getElementById('command')?.focus())
        },
        f5: () => server && (status === 'stopped' || status === 'crashed') && void start(server.id),
        'S-f5': () => server && ['starting', 'running', 'external'].includes(status!) && void stop(server.id),
        'C-S-f5': () => server && status === 'running' && void restart(server.id)
      }
      const leavingForm = page === 'servers' && ((pane.type === 'new' && !draft?.touched) || pane.type === 'add')
      if (key === 'escape' && leavingForm && servers.length) return useApp.setState({ pane: { type: 'server' } })
      const action = actions[key]
      if (!action) return
      e.preventDefault()
      action()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}
