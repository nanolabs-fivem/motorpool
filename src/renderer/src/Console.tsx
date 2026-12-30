import { ArrowDown, Copy, Search, X } from 'lucide-react'
import { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { ConsoleLine, ServerView } from '@shared/domain'
import { parseAnsi, plain } from './ansi'
import { clock, programName } from './format'
import { send, toast, useApp } from './state'
import { Button } from './ui'

const NONE: ConsoleLine[] = []
const looksWrong = (l: ConsoleLine): boolean => l.stream === 'err' || /\b(script error|error|fatal|failed|exception)\b/i.test(plain(l.text))

const Line = memo(function Line({ line, hit }: { line: ConsoleLine; hit: boolean }) {
  const wrong = line.stream === 'err' || /\b(SCRIPT ERROR|fatal error)\b/i.test(line.text)
  return (
    <div className={`line line-${line.stream} ${wrong ? 'is-wrong' : ''} ${hit ? 'is-hit' : ''}`} data-seq={line.seq}>
      <span className="gutter" aria-hidden>{wrong ? '!' : line.stream === 'in' ? '>' : ''}</span>
      <time>{clock(line.at)}</time>
      <span className="line-text">
        {line.stream === 'app' && 'Motorpool: '}
        {parseAnsi(line.text).map((s, i) => (
          <span key={i} style={{ color: s.color ?? undefined, fontWeight: s.bold ? 600 : undefined }}>{s.text}</span>
        ))}
      </span>
    </div>
  )
})

export function Console({ server }: { server: ServerView }) {
  const all = useDeferredValue(useApp((s) => s.consoles[server.id] ?? NONE))
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [query, setQuery] = useState<string | null>(null)
  const [hit, setHit] = useState<number | null>(null)
  const [following, setFollowing] = useState(true)
  const box = useRef<HTMLDivElement>(null)
  const followingNow = useRef(following)
  followingNow.current = following
  const findButton = useRef<HTMLButtonElement>(null)

  const lines = useMemo(() => (errorsOnly ? all.filter(looksWrong) : all), [all, errorsOnly])
  const needle = query?.trim().toLowerCase()
  const hits = useMemo(() => (needle ? lines.filter((l) => plain(l.text).toLowerCase().includes(needle)).map((l) => l.seq) : []), [lines, needle])

  const toEnd = (): void => {
    box.current?.scrollTo({ top: box.current.scrollHeight })
    setFollowing(true)
  }
  useLayoutEffect(() => {
    if (following && box.current) box.current.scrollTop = box.current.scrollHeight
  }, [lines, following])
  // A notice row or a resized window changes the height without any new line arriving.
  useEffect(() => {
    const el = box.current!
    const sizes = new ResizeObserver(() => {
      if (followingNow.current) el.scrollTop = el.scrollHeight
    })
    sizes.observe(el)
    return () => sizes.disconnect()
  }, [])

  const go = (step: 1 | -1): void => {
    if (!hits.length) return
    const at = hit === null ? -1 : hits.indexOf(hit)
    const next = hits[at < 0 ? (step > 0 ? 0 : hits.length - 1) : (at + step + hits.length) % hits.length]!
    setFollowing(false)
    setHit(next)
    box.current?.querySelector(`[data-seq="${next}"]`)?.scrollIntoView({ block: 'center' })
  }
  const openFind = (): void => {
    setQuery((q) => q ?? '')
    setTimeout(() => document.getElementById('find')?.focus())
  }
  const closeFind = (): void => {
    setQuery(null)
    setHit(null)
    setTimeout(() => findButton.current?.focus())
  }
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.ctrlKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        openFind()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const copyAll = (): void =>
    void navigator.clipboard.writeText(lines.map((l) => `${clock(l.at)} ${plain(l.text)}`).join('\n')).then(() => toast('Console copied.', 'ok'), () => toast('Could not copy the console.', 'fault'))
  const noConsole = server.run.status === 'external' || server.run.status === 'unknown'
  const empty = noConsole && !all.length
    ? 'It was started outside Motorpool, so its console is wherever it was started. Restart it from here to see it.'
    : errorsOnly ? 'No errors.' : 'Nothing yet. Output appears here when it starts.'
  return (
    <>
      <div className="console-wrap">
        <div
          className="console" ref={box} tabIndex={0} role="log" aria-live="off" aria-label={`${server.name} console`}
          onScroll={(e) => { const el = e.currentTarget; setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 24) }}
          onKeyDown={(e) => e.key === 'End' && toEnd()}
        >
          {lines.length ? lines.map((l) => <Line key={l.seq} line={l} hit={l.seq === hit} />) : <p className="console-empty"><span>{empty}</span></p>}
        </div>
        {!following && <Button className="jump" icon={<ArrowDown size={16} />} onClick={toEnd}>Jump to latest</Button>}
      </div>
      <div className="command">
        <CommandLine server={server} />
        {query === null ? (
          <Button ref={findButton} kind="tool" icon={<Search size={14} />} shortcut="Ctrl F" onClick={openFind}>Find</Button>
        ) : (
          <>
            <div className="field find">
              <Search size={14} aria-hidden />
              <input
                id="find" aria-label="Find in console" spellCheck={false} autoComplete="off" value={query}
                onChange={(e) => { setQuery(e.target.value); setHit(null) }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') go(e.shiftKey ? -1 : 1)
                  if (e.key === 'Escape') { e.stopPropagation(); closeFind() }
                }}
              />
              <span role="status">{needle ? `${hit === null ? '' : `${hits.indexOf(hit) + 1} of `}${hits.length}` : ''}</span>
            </div>
            <Button icon={<X size={16} />} aria-label="Close find" onClick={closeFind} />
          </>
        )}
        <Button kind="tool" aria-pressed={errorsOnly} onClick={() => setErrorsOnly(!errorsOnly)}>Errors only</Button>
        <Button kind="tool" icon={<Copy size={14} />} onClick={copyAll}>Copy all</Button>
      </div>
    </>
  )
}

function CommandLine({ server }: { server: ServerView }) {
  const history = useApp((s) => s.history[server.id])
  const [text, setText] = useState('')
  const [back, setBack] = useState(0)
  if (server.launch.type === 'program') {
    const sentence = `${programName(server)} doesn't read commands typed here. Use the console in its panel.`
    return <p title={sentence}>{sentence}</p>
  }
  const live = server.run.status === 'running' || server.run.status === 'starting'
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Enter' && text.trim() && live) {
      void send(server.id, text.trim())
      setText('')
      setBack(0)
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const next = Math.min(Math.max(back + (e.key === 'ArrowUp' ? 1 : -1), 0), history?.length ?? 0)
      setBack(next)
      setText(next ? (history?.at(-next) ?? '') : '')
    }
  }
  return (
    <div className="field command-field">
      <span aria-hidden>&gt;</span>
      <input id="command" aria-label="Command" spellCheck={false} autoComplete="off" disabled={!live} placeholder={live ? 'Type a command, e.g. restart my-resource' : 'Start it to type commands'} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} />
    </div>
  )
}
