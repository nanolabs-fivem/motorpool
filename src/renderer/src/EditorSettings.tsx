// The Editor section of the Settings page: which program "Open in editor" starts.
import { useEffect, useId, useRef, useState } from 'react'
import { EditorChoice, type EditorList } from '@shared/domain'
import { choiceOf, editorChoices } from './editorChoices'
import { call, textOf, useApp } from './state'
import { Button, Notice, Row, Select, Spinner, useAction } from './ui'

/** A list and the choice its `missing` was worked out for. */
type Listed = EditorList & { choice: EditorChoice | null }
const same = (a: EditorChoice | null, b: EditorChoice | null): boolean => JSON.stringify(a) === JSON.stringify(b)

export function EditorSettings() {
  const stored = useApp((s) => s.settings!.editor)
  /** Picked and still being saved. */
  const [pending, setPending] = useState<EditorChoice | null>()
  const [list, setList] = useState<Listed | null>(null)
  const [program, setProgram] = useState(stored?.type === 'custom' ? stored.exe : null)
  const [failure, setFailure] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const { error, run, clear } = useAction()
  const pathId = useId()
  const latest = useRef(0)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const choice = pending === undefined ? stored : pending

  const load = (): void => {
    setFailure(null)
    const asked = useApp.getState().settings!.editor
    call('editors.list').then((found) => setList({ ...found, choice: asked }), (e) => setFailure(textOf(e)))
  }
  useEffect(load, [])

  /** Saves run one at a time, and only the last pick reaches the screen. */
  const save = (editor: EditorChoice | null): void => {
    const mine = ++latest.current
    const newest = (): boolean => mine === latest.current
    const exe = editor?.type === 'custom' ? editor.exe : choice?.type === 'custom' ? choice.exe : null
    if (exe) setProgram(exe)
    setPending(editor)
    setSaved(false)
    clear()
    queue.current = queue.current.then(async () => {
      if (!newest()) return
      await run(async () => {
        const settings = await call('settings.update', { editor })
        let found: EditorList | undefined
        try {
          found = await call('editors.list')
        } finally {
          useApp.setState((s) => ({ settings: { ...s.settings!, editor: settings.editor } }))
          if (found) setList({ ...found, choice: settings.editor })
        }
        if (newest()) setSaved(true)
      })
      if (newest()) setPending(undefined)
    })
  }
  const browse = (): void =>
    void run(async () => {
      const exe = await call('dialog.pickProgram', { title: 'Open in editor uses' })
      if (!exe) return
      const parsed = EditorChoice.safeParse({ type: 'custom', exe })
      if (!parsed.success) throw new Error(parsed.error.issues[0]!.message)
      save(parsed.data)
    })

  const missing = list && same(list.choice, choice) ? list.missing : null
  const shown = list && editorChoices(choice, { installed: list.installed, missing }, program)
  const path = choice?.type === 'custom' ? choice.exe : null
  return (
    <section>
      <h2>Editor</h2>
      {failure ? (
        <Notice tone="fault" page title="Couldn't look for editors" action={<Button onClick={load}>Try again</Button>}>{failure}</Notice>
      ) : !shown ? (
        <p className="reading"><Spinner /> Looking for editors</p>
      ) : (
        <Row label="Open in editor uses" error={error} warning={missing && 'Not found on this PC. Pick another editor.'} hint={saved && 'Saved.'}>
          {(id, by) => (
            <>
              <div className="with-button">
                <Select
                  id={id}
                  aria-describedby={[path && pathId, by].filter(Boolean).join(' ') || undefined}
                  value={shown.value}
                  onChange={(e) => save(choiceOf(e.target.value, path ?? program))}
                >
                  {shown.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
                <Button aria-label="Browse for another program" aria-describedby={path ? pathId : undefined} onClick={browse}>Browse</Button>
              </div>
              {path && <code id={pathId} className="command-text program-path">{path}</code>}
            </>
          )}
        </Row>
      )}
    </section>
  )
}
