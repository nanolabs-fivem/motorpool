import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { TeardownOptions, TeardownPlan } from '@shared/domain'
import { call, textOf, useApp } from './state'
import { Button, Check, Input, Notice, Spinner } from './ui'

/** Sets the folders we know in mono. Anything else in the line is left as it came. */
function withPaths(line: string, paths: string[]): ReactNode {
  const path = paths.find((p) => p && line.includes(p))
  if (!path) return line
  const [before, ...after] = line.split(path)
  return <>{before}<code>{path}</code>{after.join(path)}</>
}

export function Teardown({ id }: { id: string }) {
  const server = useApp((s) => s.servers.find((x) => x.id === id))
  const backupsDir = useApp((s) => s.settings?.backupsDir ?? '')
  // Servers Motorpool made are throwaway by default. Ones you already had are only taken off the list.
  const made = server?.origin === 'created'
  const hasDatabase = !!server?.database
  const [options, setOptions] = useState<TeardownOptions>({ deleteFiles: made, dropDatabase: made && hasDatabase, backupDatabase: made && hasDatabase })
  const [plan, setPlan] = useState<TeardownPlan | null>(null)
  const [stale, setStale] = useState(true)
  const [keptForWork, setKeptForWork] = useState(false)
  const [typed, setTyped] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const usingDefaults = useRef(true)
  const close = (): void => useApp.setState({ tearingDown: null })

  useEffect(() => {
    dialog.current?.showModal()
    cancel.current?.focus()
  }, [])
  useEffect(() => {
    let current = true
    setStale(true)
    call('servers.planTeardown', { id, options }).then(
      (p) => {
        if (!current) return
        if (usingDefaults.current && p.losesWork) {
          usingDefaults.current = false
          setKeptForWork(true)
          setOptions((o) => ({ ...o, deleteFiles: false }))
          return
        }
        setPlan(p)
        setStale(false)
      },
      (e) => current && setError(textOf(e))
    )
    return () => { current = false }
  }, [id, options, attempt])

  if (!server) return null
  const set = (patch: Partial<TeardownOptions>): void => {
    usingDefaults.current = false
    setOptions((o) => ({ ...o, ...patch }))
  }
  const nothing = !options.deleteFiles && !options.dropDatabase
  const blocked = stale || !plan ? 'Working out what will happen' : plan.blockers[0] ?? (plan.confirmByName && typed.trim() !== server.name ? `Type ${server.name} to confirm.` : null)
  const go = async (): Promise<void> => {
    if (!plan || blocked) return
    setStale(true)
    setError(null)
    try {
      const { jobId } = await call('servers.teardown', { planId: plan.id, typedName: plan.confirmByName ? typed : null })
      useApp.setState({ tearingDown: null, page: 'servers', pane: { type: 'job', id: jobId } })
    } catch (e) {
      setError(textOf(e))
      setAttempt(attempt + 1)
    }
  }
  const paths = [server.rootDir, backupsDir]
  return (
    <dialog ref={dialog} aria-labelledby="teardown-title" onClose={close}>
      <form onSubmit={(e) => { e.preventDefault(); void go() }}>
        <h1 id="teardown-title">Tear down {server.name}</h1>
        <div className="dialog-body">
          {error && <Notice tone="fault">{error}</Notice>}
          {!!plan?.warnings.length && <Notice tone="wait">{plan.warnings.map((w) => <p key={w}>{withPaths(w, paths)}</p>)}</Notice>}
          <Check checked={options.deleteFiles} onChange={(deleteFiles) => set({ deleteFiles })}>Move its folder to the Recycle Bin</Check>
          {keptForWork && !options.deleteFiles && <p className="hint nested">Not ticked, because it may hold work that is saved nowhere else. Tick it to see what.</p>}
          {hasDatabase && (
            <>
              <Check checked={options.dropDatabase} onChange={(dropDatabase) => set({ dropDatabase, backupDatabase: dropDatabase })}>Delete its database</Check>
              <div className="nested"><Check checked={options.backupDatabase} disabled={!options.dropDatabase} onChange={(backupDatabase) => set({ backupDatabase })}>Save a backup of the database first</Check></div>
            </>
          )}
          <h2>What will happen, in order</h2>
          <ol className={`plan ${stale ? 'is-stale' : ''}`} aria-busy={stale}>
            {plan ? plan.actions.map((a) => <li key={a}><span>{withPaths(a, paths)}</span></li>) : <li><Spinner /></li>}
          </ol>
          {plan?.blockers.length ? (
            <Notice tone="wait" role="alert" title={`${server.name} can't be torn down yet`}>{plan.blockers.map((b) => <p key={b}>{withPaths(b, paths)}</p>)}</Notice>
          ) : (
            plan?.confirmByName && (
              <label className="confirm">
                <span>Type <b>{server.name}</b> to confirm</span>
                <Input value={typed} onChange={(e) => setTyped(e.target.value)} />
              </label>
            )
          )}
        </div>
        <footer className="footer">
          <Button ref={cancel} onClick={() => dialog.current?.close()}>Cancel</Button>
          <Button kind={nothing ? 'main' : 'danger'} type="submit" blocked={blocked}>{nothing ? 'Remove from Motorpool' : 'Tear down'}</Button>
        </footer>
      </form>
    </dialog>
  )
}
