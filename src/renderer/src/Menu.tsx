import { Ellipsis } from 'lucide-react'
import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Button } from './ui'

export interface MenuItem {
  label: string
  icon: ReactNode
  /** Why it cannot be used. It can still be focused, and says so. */
  blocked?: string | null | false
  divided?: boolean
  run: () => void
}

/** A button that opens a list of actions below it. */
export function Menu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState<'first' | 'last' | null>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const listId = useId()
  const entries = (): HTMLElement[] => [...(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
  const close = (): void => {
    setOpen(null)
    anchor.current?.querySelector('button')?.focus()
  }

  useEffect(() => {
    if (!open) return
    entries().at(open === 'first' ? 0 : -1)?.focus()
    const outside = (e: PointerEvent): void => {
      if (!anchor.current?.contains(e.target as Node)) setOpen(null)
    }
    window.addEventListener('pointerdown', outside)
    return () => window.removeEventListener('pointerdown', outside)
  }, [open])

  const onKey = (e: KeyboardEvent): void => {
    if (!open) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      e.preventDefault()
      return setOpen(e.key === 'ArrowDown' ? 'first' : 'last')
    }
    if (e.key === 'Tab') return close()
    const all = entries()
    const at = all.indexOf(document.activeElement as HTMLElement)
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key]
    if (to === undefined && e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    if (to === undefined) return close()
    all[(to + all.length) % all.length]?.focus()
  }

  return (
    <div className="menu-anchor" ref={anchor} onKeyDown={onKey}>
      <Button
        icon={<Ellipsis size={16} />}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(open ? null : 'first')}
      />
      {open && (
        <div className="menu" role="menu" aria-label={label} id={listId} ref={list}>
          {items.map((item) => (
            <Fragment key={item.label}>
              {item.divided && <hr />}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-disabled={item.blocked ? true : undefined}
                aria-label={item.label}
                aria-description={item.blocked || undefined}
                onClick={() => {
                  if (item.blocked) return
                  close()
                  item.run()
                }}
              >
                {item.icon}
                <span>
                  {item.label}
                  {item.blocked && <small>{item.blocked}</small>}
                </span>
              </button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  )
}
