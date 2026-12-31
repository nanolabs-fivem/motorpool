import { FolderPlus, Plus } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { AdoptProposal } from '@shared/domain'
import { fileName } from './format'
import { call, select, textOf, useApp } from './state'
import { Button, Check, Input, Notice, Select, Spinner, Title, useUnsaved } from './ui'

function Intro({ title, children, actions, note }: { title: string; children: ReactNode; actions: ReactNode; note?: string }) {
  return (
    <div className="centred">
      <div className="first-run">
        <h1>{title}</h1>
        {children}
        <div className="actions">{actions}</div>
        {note && <p className="hint">{note}</p>}
      </div>
    </div>
  )
}

export function FirstRun() {
  return (
    <Intro
      title="No servers yet"
      note="You can pick the folder of one server, or a folder that holds several."
      actions={
        <>
          <Button kind="main" icon={<FolderPlus size={16} />} onClick={() => useApp.setState({ pane: { type: 'add', dir: null } })}>Add an existing folder</Button>
          <Button icon={<Plus size={16} />} onClick={() => useApp.setState({ pane: { type: 'new' } })}>New server</Button>
        </>
      }
    >
      <p>Add the servers you already have, or create a new one. Adding a folder only reads it. Nothing in it is changed.</p>
    </Intro>
  )
}

interface Found {
  options: AdoptProposal[]
  choice: number
  on: boolean
  name: string
  client: string
  error: string | null
}
const runs = (p: AdoptProposal): string =>
  p.launch.type === 'program' ? `${/fxmanager/i.test(p.launch.exe) ? 'fxManager' : fileName(p.launch.exe)}, which starts the game server itself` : p.launch.type === 'txadmin' ? 'txAdmin' : `FXServer with ${p.launch.cfg}`

export function AddFolder({ dir }: { dir: string | null }) {
  const [found, setFound] = useState<Found[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const known = useApp((s) => s.servers)
  useUnsaved(!!found?.some((f) => f.on && (f.name !== f.options[0]!.name || f.client !== '')))

  const choose = (): void => void call('dialog.pickFolder', { title: 'Pick a server folder, or a folder that holds several' }).then((picked) => picked && useApp.setState({ pane: { type: 'add', dir: picked } }))
  useEffect(() => {
    if (!dir) return
    call('servers.inspect', { dir }).then(
      (all) => setFound([...Map.groupBy(all, (p) => p.rootDir).values()].map((options) => ({ options, choice: 0, name: options[0]!.name, client: '', error: null, on: !known.some((s) => s.rootDir.toLowerCase() === options[0]!.rootDir.toLowerCase()) }))),
      (e) => setError(textOf(e))
    )
  }, [dir])

  const patch = (i: number, change: Partial<Found>): void => setFound((f) => f!.map((x, n) => (n === i ? { ...x, ...change } : x)))
  const add = async (): Promise<void> => {
    setBusy(true)
    let last: string | null = null
    let failed = false
    for (const [i, f] of found!.entries()) {
      if (!f.on) continue
      const p = f.options[f.choice]!
      try {
        last = (await call('servers.adopt', { name: f.name, client: f.client, rootDir: p.rootDir, launch: p.launch, port: p.port })).id
        patch(i, { on: false, error: null })
      } catch (e) {
        failed = true
        patch(i, { error: textOf(e) })
      }
    }
    setBusy(false)
    // Only if they are still here; they may have moved on already.
    if (last && !failed && useApp.getState().pane.type === 'add') select(last)
  }
  const chosen = found?.filter((f) => f.on) ?? []
  const cancel = <Button onClick={() => useApp.setState({ pane: { type: 'server' } })}>Cancel</Button>
  const unchanged = 'Nothing in these folders is changed.'
  const another = <Button kind="main" onClick={choose}>Pick another folder</Button>
  if (!dir)
    return (
      <Intro title="Add an existing folder" note={unchanged} actions={<><Button kind="main" autoFocus onClick={choose}>Pick a folder</Button>{cancel}</>}>
        <p>Pick the folder of one server, or a folder that holds several. Motorpool works out how each one runs and shows you before adding it.</p>
      </Intro>
    )
  if (error)
    return (
      <Intro title="Couldn't look in that folder" note={unchanged} actions={cancel}>
        <p role="alert">{error}</p>
      </Intro>
    )
  if (!found)
    return (
      <Intro title="Add an existing folder" note={unchanged} actions={cancel}>
        <p><Spinner /> Looking in {dir}</p>
      </Intro>
    )
  if (!found.length)
    return (
      <Intro title="No server found" note={unchanged} actions={<>{another}{cancel}</>}>
        <p>There is no server.cfg, txAdmin data or fxManager in {dir}.</p>
      </Intro>
    )
  return (
    <div className="form">
      <Title>
        <h1>Found {found.length} {found.length === 1 ? 'server' : 'servers'}</h1>
      </Title>
      <div className="scroll">
        <div className="column review">
          {found.map((f, i) => {
            const p = f.options[f.choice]!
            const l = p.launch
            const already = known.find((s) => s.rootDir.toLowerCase() === p.rootDir.toLowerCase())
            const twin = [...found.filter((o) => o !== f && o.on).map((o) => ({ name: o.name, port: o.options[o.choice]!.port })), ...known.filter((s) => s !== already)].find((o) => o.port && o.port === p.port)
            const facts: [string, ReactNode][] = [
              ['Runs', f.options.length > 1 ? <Select value={f.choice} aria-label="Runs" onChange={(e) => patch(i, { choice: Number(e.target.value) })}>{f.options.map((o, n) => <option key={n} value={n}>{runs(o)}</option>)}</Select> : runs(p)],
              ...(l.type === 'program' ? [['Program', <code>{l.exe}</code>] as [string, ReactNode]] : []),
              ['Server data', <code>{l.type === 'program' ? (l.data?.dir ?? 'Not found') : l.dataDir}</code>],
              ['Build', <code>{l.build ?? 'Not known'}</code>],
              ['Based on', `${p.evidence.join('. ')}.`]
            ]
            return (
              <section key={p.rootDir} className="found">
                <div className="found-top">
                  <Check checked={f.on} disabled={!!already} onChange={(on) => patch(i, { on })}>Add {f.name}</Check>
                  <span className="mono">{p.port ? `Port ${p.port}` : 'Port not known'}</span>
                </div>
                <div className="found-body">
                  <div className="pair">
                    <label>Name <Input value={f.name} maxLength={60} onChange={(e) => patch(i, { name: e.target.value })} /></label>
                    <label>Client <Input value={f.client} maxLength={60} placeholder="None" onChange={(e) => patch(i, { client: e.target.value })} /></label>
                  </div>
                  <dl>{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
                  {already && <Notice tone="wait">Already in your list as {already.name}.</Notice>}
                  {f.error && <Notice tone="fault">{f.error}</Notice>}
                  {!already && p.warnings.map((w) => <Notice key={w} tone="wait">{w}</Notice>)}
                  {!already && l.type === 'program' && <Notice tone="wait">It can only be force stopped, and it doesn't read commands typed in Motorpool.</Notice>}
                  {!already && twin && <Notice tone="wait">Uses the same port as {twin.name}, so only one of them can run at a time.</Notice>}
                </div>
              </section>
            )
          })}
        </div>
      </div>
      <footer className="footer">
        <p>{unchanged}</p>
        {cancel}
        <Button kind="main" blocked={busy ? 'Working' : !chosen.length ? 'Nothing is ticked.' : chosen.some((f) => !f.name.trim()) && 'Each one needs a name.'} onClick={() => void add()}>{chosen.length === 1 ? 'Add 1 server' : `Add ${chosen.length} servers`}</Button>
      </footer>
    </div>
  )
}
