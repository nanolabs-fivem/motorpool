import { Plus, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ServerPatch, type Launch, type LicenseKeyInfo, type ServerView } from '@shared/domain'
import { programName } from './format'
import { call, toast, useApp } from './state'
import { isDown } from './serverActions'
import { Button, Check, Input, Notice, PathInput, Row, Select, useAction, useUnsaved } from './ui'

/** Splits like a command line: spaces separate, double quotes group. */
export const splitArgs = (text: string): string[] => [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!)
export const joinArgs = (args: string[]): string => args.map((a) => (/\s|^$/.test(a) ? `"${a}"` : a)).join(' ')

export function ServerSettings({ server }: { server: ServerView }) {
  const [name, setName] = useState(server.name)
  const [client, setClient] = useState(server.client)
  const [notes, setNotes] = useState(server.notes)
  const [port, setPort] = useState(String(server.port ?? ''))
  const [launch, setLaunch] = useState<Launch>(server.launch)
  const [args, setArgs] = useState(joinArgs(server.launch.type === 'program' ? server.launch.args : server.launch.type === 'fxserver' ? server.launch.extraArgs : []))
  const [env, setEnv] = useState<[string, string][]>(server.launch.type === 'program' ? Object.entries(server.launch.env) : [])
  const [builds, setBuilds] = useState<string[]>([])
  const [keys, setKeys] = useState<LicenseKeyInfo[]>([])
  const [keyId, setKeyId] = useState('')
  const [version, setVersion] = useState(0)
  const { busy, error, run, clear } = useAction()
  const artifactsVersion = useApp((s) => s.artifactsVersion)
  const down = isDown(server)

  useEffect(() => void call('artifacts.catalog', { refresh: false }).then((c) => setBuilds(c.installed.map((a) => a.build))).catch(() => undefined), [artifactsVersion])
  useEffect(() => void call('keys.list').then(setKeys), [])

  const next: Launch =
    launch.type === 'program' ? { ...launch, args: splitArgs(args), env: Object.fromEntries(env.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v])) } : launch.type === 'fxserver' ? { ...launch, extraArgs: splitArgs(args) } : launch
  const launchChanged = JSON.stringify(next) !== JSON.stringify(server.launch)
  const patch = { name, client, notes, ...(port !== String(server.port ?? '') ? { port: port ? Number(port) : null } : {}), ...(launchChanged ? { launch: next } : {}) }
  const dirty = name !== server.name || client !== server.client || notes !== server.notes || 'port' in patch || launchChanged || keyId !== ''
  useUnsaved(dirty)
  // The port is read from the config when there is one, so typing it here would change nothing.
  // A worktree server's port is the one set here: it replaces whatever its config says.
  const worktree = !!server.worktree
  const portFromConfig = !worktree && (launch.type === 'fxserver' || (launch.type === 'program' && launch.data !== null))

  const save = (): void =>
    void run(async () => {
      const parsed = ServerPatch.safeParse(patch)
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => i.message).join('\n'))
      if (worktree && parsed.data.port === null) throw new Error('A worktree server needs a port.')
      await call('servers.update', { id: server.id, patch: parsed.data })
      if (keyId) await call('servers.setKey', { id: server.id, keyId })
      setKeyId('')
      toast('Settings saved.', 'ok')
    })
  const discard = (): void => {
    setName(server.name); setClient(server.client); setNotes(server.notes); setPort(String(server.port ?? '')); setLaunch(server.launch)
    setArgs(joinArgs(server.launch.type === 'program' ? server.launch.args : server.launch.type === 'fxserver' ? server.launch.extraArgs : []))
    setEnv(server.launch.type === 'program' ? Object.entries(server.launch.env) : [])
    setKeyId(''); clear(); setVersion(version + 1)
  }
  const buildRow = (hint?: string) => (
    <Row label={launch.type === 'program' ? 'Build it uses' : 'Build'} hint={hint}>
      {(id, by) => (
        <Select id={id} aria-describedby={by} value={launch.build ?? ''} onChange={(e) => setLaunch({ ...launch, build: e.target.value || null } as Launch)}>
          {launch.type === 'program' && <option value="">Not known</option>}
          {launch.build && !builds.includes(launch.build) && <option value={launch.build}>{launch.build}, not installed</option>}
          {builds.map((b) => <option key={b} value={b}>{b}</option>)}
        </Select>
      )}
    </Row>
  )

  return (
    <div className="form" key={version}>
      <div className="scroll">
        <div className="column settings server-settings">
        <Row label="Name">{(id) => <Input id={id} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />}</Row>
        <Row label="Client">{(id) => <Input id={id} value={client} maxLength={60} placeholder="None" onChange={(e) => setClient(e.target.value)} />}</Row>
        <Row label="Notes">{(id) => <textarea id={id} className="input" rows={2} spellCheck={false} value={notes} maxLength={4000} onChange={(e) => setNotes(e.target.value)} />}</Row>
        <hr />
        {!down && <Notice tone="wait">Stop it before changing how it starts.</Notice>}
        <fieldset disabled={!down}>
          {launch.type === 'fxserver' && (
            <>
              {buildRow()}
              <Row label="Server data" hint={worktree && 'Set by the worktree.'}>
                {(id, by) => worktree ? <Input id={id} aria-describedby={by} mono readOnly title={launch.dataDir} value={launch.dataDir} /> : <PathInput id={id} title="Server data folder" value={launch.dataDir} onChange={(dataDir) => setLaunch({ ...launch, dataDir })} />}
              </Row>
              <Row label="Config">{(id) => <Input id={id} mono readOnly={worktree} value={launch.cfg} onChange={(e) => setLaunch({ ...launch, cfg: e.target.value })} />}</Row>
              <Row label="Extra arguments">{(id) => <Input id={id} mono value={args} onChange={(e) => setArgs(e.target.value)} />}</Row>
              <div className="row"><span /><div className="row-body"><Check checked={launch.onesync} onChange={(onesync) => setLaunch({ ...launch, onesync })}>OneSync</Check></div></div>
            </>
          )}
          {launch.type === 'txadmin' && (
            <>
              {buildRow()}
              <Row label="txAdmin data">{(id) => <PathInput id={id} title="txAdmin data folder" value={launch.dataDir} onChange={(dataDir) => setLaunch({ ...launch, dataDir })} />}</Row>
              <Row label="Panel port">{(id) => <Input id={id} mono className="short" value={launch.txPort} onChange={(e) => setLaunch({ ...launch, txPort: Number(e.target.value) || 0 })} />}</Row>
            </>
          )}
          {launch.type === 'program' && (
            <>
              <Row label="Program">{(id) => <Input id={id} mono value={launch.exe} onChange={(e) => setLaunch({ ...launch, exe: e.target.value })} />}</Row>
              <Row label="Arguments">{(id) => <Input id={id} mono value={args} onChange={(e) => setArgs(e.target.value)} />}</Row>
              <Row label="Start in">{(id) => <PathInput id={id} title="Folder to start in" value={launch.cwd} onChange={(cwd) => setLaunch({ ...launch, cwd })} />}</Row>
              <Row label="Server data" hint="Used to read the port, and as the source when you copy this server.">
                {(id, by) => <PathInput id={id} describedBy={by} title="Server data folder" value={launch.data?.dir ?? ''} onChange={(dir) => setLaunch({ ...launch, data: dir ? { dir, cfg: launch.data?.cfg ?? 'server.cfg' } : null })} />}
              </Row>
              {launch.data && <Row label="Config">{(id) => <Input id={id} mono value={launch.data!.cfg} onChange={(e) => setLaunch({ ...launch, data: { ...launch.data!, cfg: e.target.value } })} />}</Row>}
              <Row label="Panel address">{(id) => <Input id={id} mono value={launch.panelUrl ?? ''} placeholder="None" onChange={(e) => setLaunch({ ...launch, panelUrl: e.target.value || null })} />}</Row>
              {buildRow(`${programName(server)} picks its own build. This only stops you removing it.`)}
              <div className="row">
                <span className="row-label">Environment variables</span>
                <div className="row-body">
                  {env.map(([k, v], i) => {
                    const put = (pair: [string, string]): void => setEnv(env.map((e, n) => (n === i ? pair : e)))
                    return (
                      <div className="env" key={i}>
                        <Input mono aria-label="Variable name" value={k} onChange={(e) => put([e.target.value, v])} />
                        <Input mono aria-label={`Value of ${k || 'variable'}`} value={v} onChange={(e) => put([k, e.target.value])} />
                        <Button icon={<X size={16} />} aria-label={`Remove ${k || 'variable'}`} onClick={() => setEnv(env.filter((_, n) => n !== i))} />
                      </div>
                    )
                  })}
                  <div className="env-foot">
                    <Button icon={<Plus size={16} />} onClick={() => setEnv([...env, ['', '']])}>Add variable</Button>
                    <p className="hint">Stored as plain text. Don't put passwords or keys here.</p>
                  </div>
                </div>
              </div>
            </>
          )}
        </fieldset>
        <Row label="Game port" inline hint={portFromConfig ? 'Read from the config. Change it there.' : undefined}>
          {(id, by) => <Input id={id} aria-describedby={by} mono className="short" disabled={portFromConfig || (worktree && !down)} value={port} onChange={(e) => setPort(e.target.value.trim())} />}
        </Row>
        {server.keyEditable && (
          <Row label="Licence key" hint={server.run.status === 'running' ? 'Takes effect the next time it starts.' : undefined}>
            {(id, by) => (
              <Select id={id} aria-describedby={by} value={keyId} onChange={(e) => setKeyId(e.target.value)}>
                <option value="">Keep the current one</option>
                {keys.map((k) => <option key={k.id} value={k.id}>{k.label} ({k.hint})</option>)}
              </Select>
            )}
          </Row>
        )}
        {error && <Notice tone="fault">{error}</Notice>}
        </div>
      </div>
      <footer className="footer">
        <p>{dirty ? 'Changes take effect the next time it starts.' : ''}</p>
        <Button blocked={!dirty && 'Nothing has changed.'} onClick={discard}>Discard</Button>
        <Button kind="main" blocked={!dirty ? 'Nothing has changed.' : busy && 'Working'} onClick={save}>Save</Button>
      </footer>
    </div>
  )
}
