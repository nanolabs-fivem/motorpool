import { ArrowUpRight, Code, FolderOpen, Gamepad2, Info, Play, RotateCw, Square, Trash2, TriangleAlert } from 'lucide-react'
import { useId, type ReactNode } from 'react'
import type { ServerView } from '@shared/domain'
import { AddFolder, FirstRun } from './AddFolder'
import { Console } from './Console'
import { describe, programName, startNotice, type Described } from './format'
import { JobPane } from './JobPane'
import { Menu, type MenuItem } from './Menu'
import { NewServer } from './NewServer'
import { canStop, isDown, startBlock } from './serverActions'
import { ServerSettings } from './ServerSettings'
import { clearError, open, restart, start, stop, swap, trustAndStart, useApp } from './state'
import { Button, Mark, MiddlePath, Spinner, Title, useNow } from './ui'

export function Servers() {
  const { loaded, servers, pane, selected } = useApp()
  if (!loaded) return <p className="loading"><Spinner /> Looking for running servers</p>
  const server = servers.find((s) => s.id === selected)
  if (pane.type === 'new') return <NewServer />
  if (pane.type === 'add') return <AddFolder key={pane.dir} dir={pane.dir} />
  if (pane.type === 'job') return <JobPane key={pane.id} id={pane.id} />
  if (server) return <Detail key={server.id} server={server} />
  return servers.length ? null : <FirstRun />
}

function Detail({ server }: { server: ServerView }) {
  const tab = useApp((s) => s.tab)
  const asking = useApp((s) => s.askTrust === server.id) && !server.trusted
  const grace = useApp((s) => s.settings?.stopGraceSeconds ?? 0)
  const d = describe(server, useNow(), grace)
  const conflict = isDown(server) && !server.problems.length ? server.portHeldBy : null
  return (
    <>
      <Title>
        <Mark mark={d.mark} />
        <h1 title={server.name}>{server.name}</h1>
        <strong role="status" className={`word-${d.mark}`}>{d.title}</strong>
        {d.detail && <span title={d.detail}>{d.detail}</span>}
      </Title>
      <div className="bar">
        <div className="tabs" role="tablist">
          {(['console', 'settings'] as const).map((t) => (
            <button key={t} type="button" role="tab" className="tab" aria-selected={tab === t} onClick={() => useApp.setState({ tab: t })}>
              {t === 'console' ? 'Console' : 'Settings'}
            </button>
          ))}
        </div>
        <PlaceActions server={server} />
        <StateActions server={server} hideStart={asking || !!conflict} />
      </div>
      <Notices server={server} state={d.notice} asking={asking} conflict={conflict} />
      {tab === 'console' ? (
        <>
          <Console server={server} />
          <Facts server={server} />
        </>
      ) : (
        <ServerSettings server={server} />
      )}
    </>
  )
}

/** Opening it elsewhere, and tearing it down. */
function PlaceActions({ server }: { server: ServerView }) {
  const { id, run } = server
  const folder: MenuItem = { label: 'Open folder', icon: <FolderOpen size={16} />, run: () => void open(id, 'folder') }
  const editor: MenuItem = { label: 'Open in editor', icon: <Code size={16} />, run: () => void open(id, 'editor') }
  const game: MenuItem = {
    label: 'Connect in game',
    icon: <Gamepad2 size={16} />,
    blocked: isDown(server) ? 'Start it first.' : 'game' in run && run.game === false ? 'The game server is down.' : !server.port && 'Its port is not known.',
    run: () => void open(id, 'game')
  }
  const tearDown: MenuItem = { label: 'Tear down', icon: <Trash2 size={16} />, divided: true, blocked: !isDown(server) && 'Stop it first.', run: () => useApp.setState({ tearingDown: id }) }
  return (
    <>
      {[folder, editor, game].map((a) => (
        <Button key={a.label} icon={a.icon} aria-label={a.label} blocked={a.blocked} onClick={a.run} />
      ))}
      <Menu label={`More for ${server.name}`} items={[folder, editor, game, tearDown]} />
    </>
  )
}

/** What can be done about the state it is in. */
function StateActions({ server, hideStart }: { server: ServerView; hideStart: boolean }) {
  const { id, run, launch } = server
  const hasPanel = launch.type === 'txadmin' || (launch.type === 'program' && launch.panelUrl)
  const gameDown = 'game' in run && run.game === false
  return (
    <>
      {(run.status === 'running' || run.status === 'external') && hasPanel && (
        <Button kind={gameDown ? 'main' : 'default'} icon={<ArrowUpRight size={16} />} onClick={() => void open(id, 'panel')}>
          Open panel
        </Button>
      )}
      {run.status === 'running' && (
        <Button icon={<RotateCw size={16} />} shortcut="Ctrl Shift F5" onClick={() => void restart(id)}>
          Restart
        </Button>
      )}
      {run.status === 'external' && (
        <Button icon={<RotateCw size={16} />} tip={`Stops ${programName(server)}, then starts it from Motorpool`} onClick={() => void restart(id)}>
          Restart here
        </Button>
      )}
      {canStop(server) && (
        <Button icon={<Square size={16} fill="currentColor" />} shortcut="Shift F5" onClick={() => void stop(id)}>
          {launch.type === 'program' || run.status === 'external' ? 'Force stop' : 'Stop'}
        </Button>
      )}
      {isDown(server) && !hideStart && (
        <Button kind="main" icon={<Play size={16} fill="currentColor" />} shortcut="F5" blocked={startBlock(server)} onClick={() => void start(id)}>
          {run.status === 'crashed' ? 'Start again' : 'Start'}
        </Button>
      )}
    </>
  )
}

/** One row for each thing there is to act on. */
function Notices({ server, state, asking, conflict }: { server: ServerView; state: Described['notice']; asking: boolean; conflict: ServerView['portHeldBy'] }) {
  const error = useApp((s) => s.errors[server.id])
  const conflictId = useId()
  const trustId = useId()
  const { id, run } = server
  const start = startNotice(server)
  // A crashed server still says why it can't be started again, under the reason it crashed.
  const rows = [state, run.status === 'crashed' ? start : null].filter((row) => row !== null)
  return (
    <>
      {rows.map((row) => {
        const swaps = !!conflict && !asking && row.text === start?.text
        return (
          <NoticeRow key={row.tone} tone={row.tone} textId={swaps ? conflictId : undefined} text={row.text}>
            {swaps && (
              <Button kind="main" aria-describedby={conflictId} onClick={() => void swap(conflict.id, id)}>
                Stop it and start this
              </Button>
            )}
          </NoticeRow>
        )
      })}
      {asking && (
        <NoticeRow tone="wait" textId={trustId} title="First start of a cloned server" text="This runs someone else's code as your Windows user. It can read and change your files. You're only asked once.">
          <Button onClick={() => void open(id, 'editor')}>Open in editor</Button>
          <Button kind="main" autoFocus aria-describedby={trustId} onClick={() => void trustAndStart(id)}>Trust and start</Button>
        </NoticeRow>
      )}
      {error && (
        <NoticeRow tone="fault" text={error} role="alert">
          <Button onClick={() => clearError(id)}>Dismiss</Button>
        </NoticeRow>
      )}
    </>
  )
}

function NoticeRow({ tone, title, text, textId, role, children }: { tone: 'fault' | 'wait' | 'ext' | 'info'; title?: string; text: string; textId?: string; role?: 'alert'; children?: ReactNode }) {
  const Icon = tone === 'info' || tone === 'ext' ? Info : TriangleAlert
  return (
    <div className={`notice-row is-${tone}`} role={role}>
      <div>
        <Icon size={16} aria-hidden />
        <p id={textId}>
          {title && <strong>{title}</strong>}
          {text}
        </p>
        {children}
      </div>
    </div>
  )
}

function Facts({ server }: { server: ServerView }) {
  const parent = useApp((s) => s.servers.find((x) => x.id === server.worktree?.parentId)?.name ?? 'A server not in your list')
  const l = server.launch
  const facts: [string, string | null][] = [
    ['Port', server.port ? String(server.port) : 'Not known'],
    ['Build', l.build],
    ['Runs', l.type === 'program' ? (l.exe.split(/[\\/]/).at(-1) ?? null) : l.type === 'txadmin' ? 'txAdmin' : null],
    ['PID', 'pid' in server.run ? String(server.run.pid) : null]
  ]
  const branch = server.branch ?? 'detached'
  return (
    <div className="facts">
      <dl>
        {facts.map(([k, v]) => v && (
          <div key={k}>
            <dt>{k}</dt>
            <dd className="mono">{v}</dd>
          </div>
        ))}
        <div>
          <dt>Folder</dt>
          <dd className="mono"><MiddlePath path={server.rootDir} /></dd>
        </div>
      </dl>
      {server.worktree && (
        <dl>
          <div>
            <dt>Branch</dt>
            <dd className="mono" title={branch}>{branch}</dd>
          </div>
          <div>
            <dt>Worktree of</dt>
            <dd title={parent}>{parent}</dd>
          </div>
        </dl>
      )}
    </div>
  )
}
