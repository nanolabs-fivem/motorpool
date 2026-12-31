import { Check as Tick } from 'lucide-react'
import { useEffect, useState } from 'react'
import { AgentsSettings } from './AgentsSettings'
import { EditorSettings } from './EditorSettings'
import { Settings, type DatabaseStatus, type LicenseKeyInfo } from '@shared/domain'
import { call, useApp } from './state'
import { Button, Input, Notice, Row, Title, useAction, useUnsaved } from './ui'
import { UpdateSettings } from './Updates'

export function SettingsPage() {
  const settings = useApp((s) => s.settings)
  if (!settings) return null
  return (
    <div className="scroll">
      <Title>
        <h1>Settings</h1>
        <span>Changes save when you leave a field.</span>
      </Title>
      <div className="column settings">
        <section>
          <h2>Folders</h2>
          <Setting name="serversDir" label="New servers go in" browse />
          <Setting name="artifactsDir" label="Artifacts" browse />
          <Setting name="backupsDir" label="Database backups" browse />
          <p className="hint row-indent">Changing a folder doesn't move what is already there.</p>
        </section>
        <EditorSettings />
        <Keys />
        <Database />
        <AgentsSettings />
        <section>
          <h2>Stopping servers</h2>
          <Setting name="stopGraceSeconds" label="Seconds to wait" number hint="How long a server gets to stop by itself before it is forced. fxManager can't be asked to stop, so it is always forced." />
        </section>
        <UpdateSettings />
      </div>
    </div>
  )
}

function Setting({ name, label, browse, number, hint, onSaved }: { name: keyof Settings; label: string; browse?: boolean; number?: boolean; hint?: string; onSaved?: () => void }) {
  const current = String(useApp((s) => s.settings![name]) ?? '')
  const [text, setText] = useState(current)
  const [saved, setSaved] = useState(false)
  const { error, run } = useAction()
  useEffect(() => setText(current), [current])
  useUnsaved(text !== current)
  const save = (value: string): void => {
    if (value === current) return
    void run(async () => {
      const parsed = Settings.shape[name].safeParse(number ? Number(value) : value || null)
      if (!parsed.success) throw new Error(parsed.error.issues[0]!.message)
      const settings = await call('settings.update', { [name]: parsed.data })
      useApp.setState({ settings })
      setSaved(true)
      onSaved?.()
    })
  }
  return (
    <Row label={label} error={error} hint={saved && text === current ? 'Saved.' : hint}>
      {(id, by) => (
        <div className="with-button">
          <Input id={id} aria-describedby={by} mono className={number ? 'short' : ''} invalid={!!error} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => save(text.trim())} onKeyDown={(e) => e.key === 'Enter' && save(text.trim())} />
          {browse && <Button onClick={() => void call('dialog.pickFolder', { title: label }).then((p) => { if (p) { setText(p); save(p) } })}>Browse</Button>}
        </div>
      )}
    </Row>
  )
}

function Keys() {
  const [keys, setKeys] = useState<LicenseKeyInfo[]>([])
  const [label, setLabel] = useState('')
  const [key, setKey] = useState('')
  const { error, run } = useAction()
  useUnsaved(!!(label || key))
  const load = (): Promise<void> => call('keys.list').then(setKeys)
  useEffect(() => void load(), [])
  const add = (): void =>
    void run(async () => {
      if (!label.trim()) throw new Error('Give the key a name.')
      if (!/^[\w-]{10,200}$/.test(key.trim())) throw new Error("That doesn't look like a Cfx.re licence key. Copy it from portal.cfx.re.")
      await call('keys.add', { label, key })
      setLabel('')
      setKey('')
      await load()
    })
  return (
    <section>
      <h2>Licence keys</h2>
        {keys.map((k) => (
          <div className="key" key={k.id}>
            <b>{k.label}</b>
            <span className="mono hint">ends {k.hint.slice(1)}</span>
            <Button kind="link" aria-label={`Remove ${k.label}`} onClick={() => void run(async () => { await call('keys.remove', { id: k.id }); await load() })}>Remove</Button>
          </div>
        ))}
        <form className="key-add" onSubmit={(e) => { e.preventDefault(); add() }}>
          <Input aria-label="Name for this key" placeholder="Name for this key" maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} />
          <Input aria-label="Key" mono type="password" placeholder="Paste the key" value={key} onChange={(e) => setKey(e.target.value)} />
          <Button type="submit">Add key</Button>
        </form>
        {error && <Notice tone="fault">{error}</Notice>}
        <p className="hint">Keys are encrypted on this PC. Each server that uses one also has it as plain text in its motorpool.cfg. Removing a key here doesn't change those servers.</p>
    </section>
  )
}

function Database() {
  const [status, setStatus] = useState<DatabaseStatus | null>(null)
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('')
  const { busy, error, run } = useAction()
  const check = (): void => void run(async () => {
    const s = await call('database.status')
    setStatus(s)
    setUser((u) => u || (s.user ?? ''))
  })
  useEffect(check, [])
  useUnsaved(!!password || user !== (status?.user ?? ''))
  const save = (): void => void run(async () => {
    if (!user.trim()) throw new Error('Enter a user name.')
    setStatus(await call('database.setLogin', { user: user.trim(), password }))
    setPassword('')
  })
  return (
    <section>
      <h2>MariaDB</h2>
        {status?.reachable ? <p className="db-ok"><Tick size={16} aria-hidden /> Connected, version {status.version}</p> : status?.configured ? <Notice tone="wait" page title="MariaDB isn't available">{status.message} You can still run servers.</Notice> : <p className="hint">Add a login that can create databases, and Motorpool can make one for each new server.</p>}
        <Setting name="databaseHost" label="Address" onSaved={check} />
        <Setting name="databasePort" label="Port" number onSaved={check} />
        <form onSubmit={(e) => { e.preventDefault(); save() }}>
          <Row label="User name">{(id) => <Input id={id} value={user} onChange={(e) => setUser(e.target.value)} />}</Row>
          <Row label="Password">{(id) => <div className="with-button"><Input id={id} type="password" placeholder={status?.configured ? 'Saved. Type to replace it' : ''} value={password} onChange={(e) => setPassword(e.target.value)} /><Button type="submit" blocked={busy && 'Working'}>Save login</Button></div>}</Row>
        </form>
        <Setting name="databaseBinDir" label="Program folder" browse hint="Needed to back up and copy databases. Leave it empty to look in Program Files." />
        {error && <Notice tone="fault">{error}</Notice>}
    </section>
  )
}
