import { TriangleAlert } from 'lucide-react'
import { cloneElement, createContext, useContext, useEffect, useId, useRef, useState, type ComponentProps, type FocusEvent, type HTMLAttributes, type InputHTMLAttributes, type KeyboardEvent, type PointerEvent, type ReactElement, type ReactNode, type SelectHTMLAttributes } from 'react'
import { createPortal } from 'react-dom'
import type { Mark as MarkName } from './format'
import { call, reportUnsaved, textOf } from './state'

const RUN = 'var(--run)'
const WAIT = 'var(--wait)'
const EXT = 'var(--ext)'
const INK = 'var(--ink)'
const MARKS: Record<MarkName, ReactNode> = {
  run: <><circle cx="8" cy="8" r="7" fill={RUN} /><path d="M6.4 5.1v5.8L11 8z" fill={INK} stroke={INK} strokeLinejoin="round" /></>,
  rundown: <><circle cx="8" cy="8" r="6.25" fill="none" stroke={RUN} strokeWidth="1.5" /><path d="M3.6 8h8.8a4.4 4.4 0 0 1-8.8 0z" fill={RUN} /></>,
  ext: <><rect x="1" y="1" width="14" height="14" rx="4" fill={EXT} /><path d="M5.6 10.4l4.8-4.8M6.4 5.6h4v4" fill="none" stroke={INK} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></>,
  extdown: <><rect x="1.75" y="1.75" width="12.5" height="12.5" rx="3.5" fill="none" stroke={EXT} strokeWidth="1.5" /><path d="M4 8h8v2.4A1.6 1.6 0 0 1 10.4 12H5.6A1.6 1.6 0 0 1 4 10.4z" fill={EXT} /></>,
  unk: <><circle cx="8" cy="8" r="6.9" fill="none" stroke={EXT} strokeWidth="1.3" strokeDasharray="2.6 1.74" /><path d="M6.2 6.4a1.8 1.8 0 1 1 2.6 1.6c-.5.3-.8.6-.8 1.1M8 11.3v.05" fill="none" stroke={EXT} strokeWidth="1.5" strokeLinecap="round" /></>,
  start: <><path d="M8 1.75A6.25 6.25 0 1 1 1.75 8" fill="none" stroke={WAIT} strokeWidth="1.75" strokeLinecap="round" /><circle cx="8" cy="8" r="1.75" fill={WAIT} /></>,
  stopping: <><circle cx="8" cy="8" r="6.25" fill="none" stroke={WAIT} strokeWidth="1.5" /><rect x="5.5" y="5.5" width="5" height="5" rx="1" fill={WAIT} /></>,
  off: <circle cx="8" cy="8" r="6.25" fill="none" stroke="var(--off)" strokeWidth="1.5" />,
  crash: <><path d="M5.3 1h5.4L15 5.3v5.4L10.7 15H5.3L1 10.7V5.3z" fill="var(--fault)" /><path d="M8 4.4v4.2M8 11.3v.1" stroke={INK} strokeWidth="1.8" strokeLinecap="round" /></>
}
export const Mark = ({ mark }: { mark: MarkName }) => (
  <svg className={`mark mark-${mark}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden>
    {MARKS[mark]}
  </svg>
)
export const Spinner = () => <Mark mark="start" />

const TIP_DELAY_MS = 400
type TipTarget = ReactElement<HTMLAttributes<HTMLElement>>

/** Shows on hover after a moment, and at once for the keyboard. */
export function Tooltip({ text, shortcut, children }: { text?: ReactNode; shortcut?: string; children: TipTarget }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const hide = (): void => {
    clearTimeout(timer.current)
    setAnchor(null)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const place = (tip: HTMLDivElement | null): void => {
    if (!tip || !anchor) return
    const at = anchor.getBoundingClientRect()
    const left = Math.min(Math.max(at.left + at.width / 2 - tip.offsetWidth / 2, 4), window.innerWidth - tip.offsetWidth - 4)
    const below = at.bottom + 6
    tip.style.left = `${left}px`
    tip.style.top = `${below + tip.offsetHeight > window.innerHeight - 4 ? at.top - tip.offsetHeight - 6 : below}px`
  }
  const own = children.props
  return (
    <>
      {cloneElement(children, {
        onPointerEnter: (e: PointerEvent<HTMLElement>) => {
          const target = e.currentTarget
          clearTimeout(timer.current)
          timer.current = setTimeout(() => setAnchor(target), TIP_DELAY_MS)
        },
        onPointerLeave: hide,
        onPointerDown: hide,
        onFocus: (e: FocusEvent<HTMLElement>) => {
          if (e.target.matches(':focus-visible')) setAnchor(e.target)
          own.onFocus?.(e)
        },
        onBlur: hide,
        onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
          if (e.key === 'Escape') hide()
          own.onKeyDown?.(e)
        }
      })}
      {text && anchor?.isConnected &&
        createPortal(
          <div className="tooltip" role="tooltip" ref={place}>
            {text}
            {shortcut && <kbd>{shortcut}</kbd>}
          </div>,
          anchor.closest('dialog') ?? document.body
        )}
    </>
  )
}

export type ButtonProps = ComponentProps<'button'> & {
  kind?: 'default' | 'main' | 'danger' | 'tool' | 'link'
  icon?: ReactNode
  /** Tooltip. An icon button shows its label if none is given. */
  tip?: string
  shortcut?: string
  /** Why it cannot be pressed. It stays focusable so the reason can be found. */
  blocked?: string | null | false
}
export function Button({ kind = 'default', icon, tip, shortcut, blocked, children, onClick, className = '', ...rest }: ButtonProps) {
  const text = blocked || tip || (children ? (shortcut ? children : null) : rest['aria-label'])
  return (
    <Tooltip text={text} shortcut={blocked ? undefined : shortcut}>
      <button
        type="button"
        {...rest}
        className={`btn btn-${kind} ${children ? '' : 'btn-icon'} ${className}`}
        aria-disabled={blocked ? true : undefined}
        aria-description={blocked || undefined}
        aria-keyshortcuts={shortcut?.replace(/Ctrl /, 'Control+').replace(/ /g, '+')}
        onClick={blocked ? (e) => e.preventDefault() : onClick}
      >
        {icon}
        {children && <span>{children}</span>}
      </button>
    </Tooltip>
  )
}

/** The page's name and state, which live in the window's title strip. */
export const StripContext = createContext<HTMLElement | null>(null)
export function Title({ children }: { children: ReactNode }) {
  const strip = useContext(StripContext)
  return strip && createPortal(children, strip)
}

/** A warning or error inside a form or dialog, or with `page` a boxed one that stands alone. */
export function Notice({ tone, page, icon, title, children, action, role }: { tone: 'fault' | 'wait'; page?: boolean; icon?: ReactNode; title?: string; children?: ReactNode; action?: ReactNode; role?: 'alert' }) {
  return (
    <div className={`notice is-${tone} ${page ? 'page-notice' : ''}`} role={role ?? (tone === 'fault' ? 'alert' : undefined)}>
      {icon ?? <TriangleAlert size={16} aria-hidden />}
      <div>
        {title && <strong>{title}</strong>}
        <div className="notice-text">{children}</div>
        {action}
      </div>
    </div>
  )
}

export const Message = ({ warn, id, children }: { warn?: boolean; id?: string; children: ReactNode }) => (
  <p className={`message ${warn ? 'is-warn' : ''}`} id={id}>
    <TriangleAlert size={14} aria-hidden /> <span>{children}</span>
  </p>
)

interface RowProps {
  label: string
  hint?: ReactNode
  warning?: ReactNode
  error?: string | null
  /** Puts the note beside a short field. */
  inline?: boolean
  children: (id: string, describedBy: string | undefined) => ReactNode
}
export function Row({ label, hint, warning, error, inline, children }: RowProps) {
  const id = useId()
  const note = `${id}-note`
  return (
    <div className={`row ${inline ? 'row-inline' : ''}`}>
      <label htmlFor={id}>{label}</label>
      <div className="row-body">
        {children(id, hint || warning || error ? note : undefined)}
        {error ? (
          <Message id={note}>{error}</Message>
        ) : warning ? (
          <Message warn id={note}>{warning}</Message>
        ) : (
          hint && (
            <p className="hint" id={note}>
              {hint}
            </p>
          )
        )}
      </div>
    </div>
  )
}

export const Input = ({ mono, invalid, className = '', ...rest }: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean; invalid?: boolean }) => (
  <input spellCheck={false} autoComplete="off" {...rest} aria-invalid={invalid || undefined} className={`input ${mono ? 'mono' : ''} ${className}`} />
)
export const Select = ({ className = '', ...rest }: SelectHTMLAttributes<HTMLSelectElement>) => <select {...rest} className={`input select ${className}`} />

export function PathInput({ id, value, onChange, title, describedBy }: { id?: string; value: string; onChange: (v: string) => void; title: string; describedBy?: string }) {
  return (
    <div className="with-button">
      <Input id={id} mono value={value} aria-describedby={describedBy} onChange={(e) => onChange(e.target.value)} />
      <Button onClick={() => void call('dialog.pickFolder', { title }).then((p) => p && onChange(p))}>Browse</Button>
    </div>
  )
}

export function Check({ checked, onChange, disabled, children }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: ReactNode }) {
  return (
    <label className={`check ${disabled ? 'is-disabled' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  )
}

/** A radio that, when blocked, can still be focused to find out why. */
export function Radio({ name, checked, onPick, blocked, children }: { name: string; checked: boolean; onPick: () => void; blocked?: string | null | false; children: ReactNode }) {
  return (
    <Tooltip text={blocked || undefined}>
      <label className={`check ${blocked ? 'is-disabled' : ''}`}>
        <input type="radio" name={name} checked={checked} aria-disabled={blocked ? true : undefined} aria-description={blocked || undefined} onChange={() => !blocked && onPick()} />
        <span>{children}</span>
      </label>
    </Tooltip>
  )
}

const PATH_TAIL = 24
/** A path that loses its middle, not its end, when space runs out. */
export const MiddlePath = ({ path }: { path: string }) => (
  <span className="middle" title={path}>
    <span>{path.slice(0, -PATH_TAIL)}</span>
    <span>{path.slice(-PATH_TAIL)}</span>
  </span>
)

export function useNow(everyMs = 1000): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs)
    return () => clearInterval(timer)
  }, [everyMs])
  return now
}

/** For typed text that is lost when its component goes. */
export function useUnsaved(dirty: boolean): void {
  const id = useId()
  useEffect(() => {
    if (!dirty) return
    reportUnsaved(id, true)
    return () => reportUnsaved(id, false)
  }, [dirty, id])
}

/** Runs an action, tracking progress and the error to show beside it. */
export function useAction(): { busy: boolean; error: string | null; run: (action: () => Promise<unknown>) => Promise<boolean>; clear: () => void } {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return {
    busy,
    error,
    clear: () => setError(null),
    run: async (action) => {
      setBusy(true)
      setError(null)
      try {
        await action()
        return true
      } catch (e) {
        setError(textOf(e))
        return false
      } finally {
        setBusy(false)
      }
    }
  }
}
