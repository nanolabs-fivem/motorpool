import { Fragment, useEffect, useId, useState } from 'react'
import { CreateRequest, type ArtifactCatalog, type LicenseKeyInfo, type ServerView } from '@shared/domain'
import { programName, slug } from './format'
import { call, useApp, type Draft } from './state'
import { Button, Input, MiddlePath, Notice, Radio, Row, Select, Title, useAction } from './ui'
import { checkoutOf, suggestedName } from './worktree'
import { useWorktreeOptions, WorktreeFields } from './WorktreeFields'

const SOURCES = [
  ['blank', 'Blank', 'An empty server with the standard resources'],
  ['git', 'Git repository', 'Clone a repository you can reach'],
  ['copy', 'Copy a server', 'Duplicate the server data of one you have'],
  ['txadmin', 'txAdmin recipe', 'Pick Qbox, ESX or QBCore in txAdmin'],
  ['worktree', 'Git worktree', 'Run another branch of a server you have']
] as const

const EMPTY: Draft = { source: { type: 'blank' }, client: '', port: '', touched: false }
/** Can be copied or have worktrees: its data folder is known and it isn't a worktree itself. */
const canCopy = (s: ServerView): boolean => !s.worktree && (s.launch.type === 'fxserver' || (s.launch.type === 'program' && s.launch.data !== null))

export function NewServer() {
  const { servers, settings, draft: saved } = useApp()
  const draft = saved ?? EMPTY
  const [catalog, setCatalog] = useState<ArtifactCatalog | null>(null)
  const [keys, setKeys] = useState<LicenseKeyInfo[]>([])
  const [dbReady, setDbReady] = useState(true)
  const [showErrors, setShowErrors] = useState(false)
  const prefixId = useId()
  const { busy, error, run } = useAction()

  const change = (patch: Partial<Draft>, touched = true): void => useApp.setState((s) => ({ draft: { ...(s.draft ?? EMPTY), ...patch, ...(touched ? { touched } : {}) } }))
  useEffect(() => {
    void call('servers.suggestPort').then((p) => (useApp.getState().draft ?? EMPTY).port || change({ port: String(p) }, false))
    void call('keys.list').then(setKeys)
    void call('database.status').then((d) => setDbReady(d.reachable))
    void call('artifacts.catalog', { refresh: false }).then(setCatalog).catch(() => undefined)
  }, [])

  const source = draft.source
  const from = source.type === 'copy' ? servers.find((s) => s.id === source.serverId) : undefined
  const fromBusy = from && !['stopped', 'crashed'].includes(from.run.status) ? `${from.name} must be stopped while it is copied.` : null
  const parents = servers.filter(canCopy)
  const parent = source.type === 'worktree' ? parents.find((s) => s.id === source.parentId) : undefined
  const repo = useWorktreeOptions(parent?.id ?? null)
  const checkout = source.type === 'worktree' && repo.options ? checkoutOf(repo.options, source.checkout) : undefined
  const lost = source.type === 'worktree' && source.checkout?.type === 'existing' && source.checkout.path !== '' && checkout?.type === 'existing' && checkout.path === ''
    ? "That worktree can't be used any more. Pick another."
    : null
  const original = from ?? parent
  const canClone = dbReady && !!original?.usesDatabase

  const name = draft.name ?? (repo.options && checkout ? suggestedName(repo.options, checkout) : '')
  const folder = draft.folder ?? slug(name)
  const best = catalog?.available.find((a) => a.channels.includes('recommended'))?.build ?? catalog?.installed[0]?.build
  const build = draft.build ?? parent?.launch.build ?? best ?? ''
  const licenseKeyId = draft.licenseKeyId !== undefined ? draft.licenseKeyId : source.type === 'worktree' ? null : (keys[0]?.id ?? null)
  const database = source.type === 'txadmin' || (draft.database === 'clone' && !canClone) ? 'none' : (draft.database ?? (parent && canClone ? 'clone' : 'none'))

  const sent =
    source.type === 'git' ? { ...source, branch: source.branch || null, cfg: source.cfg || null }
    : source.type === 'worktree' ? { ...source, checkout, carry: source.carry.filter((path) => repo.options?.carry.some((c) => c.path === path)) }
    : source
  const parsed = CreateRequest.safeParse({ name, client: draft.client, folder, source: sent, build, port: Number(draft.port), licenseKeyId, database })
  const branchTaken = checkout?.type === 'new' && checkout.from !== null && !!repo.options?.branches.includes(checkout.branch)
  const problem = (field: string): string | null => {
    if (field === 'source.checkout.path' && lost) return lost
    if (!showErrors) return null
    if (field === 'source.checkout.branch' && branchTaken) return 'That branch exists already. Pick it under An existing branch.'
    if (parsed.success) return null
    const issue = parsed.error.issues.find((i) => i.path.join('.').startsWith(field))
    if (!issue) return null
    if (field === 'name') return 'Give it a name.'
    if (field === 'port') return 'Use a port from 1024 to 65535.'
    if (field === 'build') return 'Pick a build.'
    if (field === 'source.parentId') return 'Pick a server.'
    if (field === 'source.checkout.path') return 'Pick a worktree.'
    if (field === 'source.checkout.branch') return checkout?.type === 'new' && checkout.branch ? 'Use letters, numbers, dots, dashes, slashes and underscores.' : 'Give a branch.'
    if (field === 'source.checkout.from') return 'Pick where it starts.'
    if (field === 'source.carry') return 'Pick 20 folders at most.'
    return issue.message
  }
  const portUser = servers.find((s) => String(s.port) === draft.port)
  const clients = [...new Set(servers.map((s) => s.client).filter(Boolean))].sort()

  const [, , sentence] = SOURCES.find(([type]) => type === source.type)!
  /** The worktree's folder is already there, so the name typed only names its database. */
  const namesDatabase = checkout?.type === 'existing'
  const pick = (type: (typeof SOURCES)[number][0]): void => {
    const first = parents[0]?.id ?? ''
    change({
      source: type === 'git' ? { type, url: '', branch: '', cfg: '' } : type === 'copy' ? { type, serverId: first } : type === 'worktree' ? { type, parentId: first, carry: [] } : { type }
    })
  }
  const submit = (): void => {
    setShowErrors(true)
    if (!parsed.success || fromBusy || branchTaken) return
    void run(async () => {
      const { jobId } = await call('servers.create', parsed.data)
      useApp.setState({ pane: { type: 'job', id: jobId } })
    })
  }
  const installed = new Set(catalog?.installed.map((a) => a.build))
  const issuesFor = (b: string): string[] => [...(catalog?.available ?? []), ...(catalog?.installed ?? [])].find((a) => a.build === b)?.issues ?? []
  const issues = issuesFor(build)
  const download = build && catalog && !installed.has(build) ? 'Not installed yet. It is downloaded first.' : undefined
  const builds = catalog ? [...new Set([...catalog.available, ...catalog.installed].map((a) => a.build).concat(build || []))].sort((a, b) => Number(b) - Number(a)) : []

  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); submit() }}>
      <Title>
        <h1>New server</h1>
      </Title>
      <div className="scroll">
        <div className="column">
          <div className="sources" role="radiogroup" aria-label="Start from">
            {SOURCES.map(([type, title]) => (
              <label key={type} className={source.type === type ? 'is-picked' : ''}>
                <input type="radio" name="source" checked={source.type === type} onChange={() => pick(type)} />
                {title}
              </label>
            ))}
          </div>
          <p className="say">{sentence}.</p>
          {(source.type === 'git' || source.type === 'copy' || source.type === 'worktree') && (
            <div className="group">
              {source.type === 'git' && (
                <>
                  <Row label="Address" error={problem('source.url')} hint="Motorpool asks before it runs this code for the first time.">
                    {(id, by) => <Input id={id} aria-describedby={by} mono value={source.url} placeholder="https://github.com/someone/their-server.git" onChange={(e) => change({ source: { ...source, url: e.target.value.trim() } })} />}
                  </Row>
                  <Row label="Branch" error={problem('source.branch')}>
                    {(id) => <Input id={id} value={source.branch ?? ''} placeholder="Default branch" onChange={(e) => change({ source: { ...source, branch: e.target.value.trim() } })} />}
                  </Row>
                  <Row label="Config file" error={problem('source.cfg')}>
                    {(id) => <Input id={id} mono value={source.cfg ?? ''} placeholder="Find it for me" onChange={(e) => change({ source: { ...source, cfg: e.target.value.trim() } })} />}
                  </Row>
                </>
              )}
              {source.type === 'copy' && (
                <Row
                  label="Copy from"
                  error={fromBusy ?? (problem('source') && 'Pick a server.')}
                  hint={from && (from.launch.type === 'program' ? `Only the server data is copied, not ${programName(from)}. The copy runs FXServer directly.` : 'The server data is copied, without its cache.')}
                >
                  {(id, by) => (
                    <Select id={id} aria-describedby={by} value={source.serverId} onChange={(e) => change({ source: { type: 'copy', serverId: e.target.value } })}>
                      {!parents.length && <option value="">No server to copy</option>}
                      {parents.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </Select>
                  )}
                </Row>
              )}
              {source.type === 'worktree' && (
                <WorktreeFields source={source} parents={parents} repo={repo} checkout={checkout} problem={problem} onChange={(next) => change({ source: next })} />
              )}
            </div>
          )}
          <div className="group">
            <Row label="Name" error={problem('name')}>
              {(id, by) => <Input id={id} aria-describedby={by} autoFocus value={name} maxLength={60} invalid={!!problem('name')} onChange={(e) => change({ name: e.target.value })} />}
            </Row>
            <Row label="Client" hint="Groups the list on the left">
              {(id, by) => <><Input id={id} aria-describedby={by} list="clients" maxLength={60} value={draft.client} placeholder="None" onChange={(e) => change({ client: e.target.value })} /><datalist id="clients">{clients.map((c) => <option key={c} value={c} />)}</datalist></>}
            </Row>
            <Row label={namesDatabase ? 'Database name' : 'Folder'} error={problem('folder')} hint={namesDatabase && "The worktree's folder stays where it is."}>
              {(id, by) =>
                namesDatabase ? (
                  <Input id={id} aria-describedby={by} mono value={folder} invalid={!!problem('folder')} onChange={(e) => change({ folder: e.target.value })} />
                ) : (
                  <div className="prefixed">
                    <span className="middle" id={prefixId}>
                      <MiddlePath path={`${settings?.serversDir ?? ''}\\`} />
                    </span>
                    <input id={id} style={{ flexBasis: `${folder.length + 1}ch` }} aria-describedby={by ? `${prefixId} ${by}` : prefixId} aria-invalid={!!problem('folder') || undefined} spellCheck={false} autoComplete="off" value={folder} onChange={(e) => change({ folder: e.target.value })} />
                  </div>
                )
              }
            </Row>
          </div>
          <div className="group">
            <Row label="Build" error={problem('build')} hint={download} warning={issues.length > 0 && [...issues.map((reason) => `Reported issue: ${reason}`), download].filter(Boolean).map((text, i) => <Fragment key={text}>{i > 0 && <br />}{text}</Fragment>)}>
              {(id, by) => (
                <Select id={id} aria-describedby={by} value={build} onChange={(e) => change({ build: e.target.value })}>
                  {!builds.length && <option value="">Loading builds</option>}
                  {builds.map((b) => {
                    const channels = catalog?.available.find((a) => a.build === b)?.channels ?? []
                    return <option key={b} value={b}>{[b, channels.includes('recommended') && 'recommended', channels.includes('latest') && 'latest', installed.has(b) && 'installed', issuesFor(b).length > 0 && 'reported issue'].filter(Boolean).join(', ')}</option>
                  })}
                </Select>
              )}
            </Row>
            <Row label="Port" inline error={problem('port')} warning={portUser && `${portUser.name} uses this port too, so only one of them can run at a time.`} hint="No other server uses it">
              {(id, by) => <Input id={id} aria-describedby={by} mono className="short" inputMode="numeric" value={draft.port} invalid={!!problem('port')} onChange={(e) => change({ port: e.target.value.trim() })} />}
            </Row>
            {source.type !== 'txadmin' && (
              <>
                <Row
                  label="Licence key"
                  hint={
                    source.type === 'worktree'
                      ? !licenseKeyId && `Sharing a key between two running servers may cause trouble.${keys.length ? ' Pick a second one if you have it.' : ''}`
                      : !keys.length && source.type !== 'copy' && 'No keys saved yet. Add one in Settings, or it may not start.'
                  }
                >
                  {(id, by) => (
                    <Select id={id} aria-describedby={by} value={licenseKeyId ?? ''} onChange={(e) => change({ licenseKeyId: e.target.value || null })}>
                      <option value="">{source.type === 'blank' ? 'None' : source.type === 'worktree' ? `Same as ${parent?.name ?? 'the parent'}` : 'Keep the one in its config'}</option>
                      {keys.map((k) => <option key={k.id} value={k.id}>{k.label} ({k.hint})</option>)}
                    </Select>
                  )}
                </Row>
                <div className="row" role="radiogroup" aria-label="Database">
                  <span className="row-label">Database</span>
                  <div className="row-body radios">
                    {([['none', 'None'], ['empty', 'New empty database'], ...(original ? [['clone', `Copy of ${original.name}'s database`]] : [])] as [CreateRequest['database'], string][]).map(([value, label]) => (
                      <Radio
                        key={value}
                        name="database"
                        checked={database === value}
                        blocked={value !== 'none' && !dbReady ? 'Add your MariaDB login in Settings first.' : value === 'clone' && !original?.usesDatabase && `No database was found in ${original?.name}'s config.`}
                        onPick={() => change({ database: value })}
                      >
                        {label}
                      </Radio>
                    ))}
                    {!dbReady && <p className="hint">Add your MariaDB login in Settings to create databases.</p>}
                    {database === 'clone' && from && <p className="hint">The copy gets its own database and login, and never uses {from.name}'s.</p>}
                    {database === 'clone' && parent && <p className="hint">It gets its own copy and login. {parent.name}'s database stays untouched.</p>}
                    {database === 'none' && parent && <p className="hint">{parent.usesDatabase ? '' : `No database was found in ${parent.name}'s config. `}The server will have no database connection.</p>}
                  </div>
                </div>
              </>
            )}
            {source.type === 'txadmin' && <p className="hint row-indent">When you start the server, txAdmin's panel opens the setup, where you pick the recipe, licence key and database. Other devices on your network may be able to open txAdmin's login page, unless Windows Firewall blocks them.</p>}
          </div>
          {error && <Notice tone="fault">{error}</Notice>}
        </div>
      </div>
      <footer className="footer">
        <p>{original ? `${original.name} isn't changed.` : database === 'none' ? 'Creates a folder.' : 'Creates a folder and a database.'}</p>
        <Button onClick={() => useApp.setState({ pane: { type: 'server' }, draft: null })}>Cancel</Button>
        <Button kind="main" type="submit" blocked={busy ? 'Working' : fromBusy || (!catalog || !draft.port ? 'Loading builds and ports' : lost || parent && !repo.options && (repo.error ? "The repository couldn't be read." : 'Reading the repository'))}>Create server</Button>
      </footer>
    </form>
  )
}
