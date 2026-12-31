import { RefreshCw } from 'lucide-react'
import { Fragment, useEffect, useState } from 'react'
import type { ArtifactCatalog, AvailableArtifact, Job } from '@shared/domain'
import { clockShort, day, daysUntil, megabytes } from './format'
import { call, useApp } from './state'
import { Button, Notice, Spinner, Title, useAction } from './ui'

function Support({ ends }: { ends: string | null }) {
  if (!ends) return <>No date set</>
  const left = daysUntil(ends)
  if (left <= 0) return <span className="warn">Ended {day(ends)}</span>
  return left <= 30 ? <span className="warn">{day(ends)}, in {left} {left === 1 ? 'day' : 'days'}</span> : <>{day(ends)}</>
}
const Tags = ({ of }: { of?: AvailableArtifact }) => (
  <>
    {of?.channels.includes('recommended') && <span className="tag tag-solid">Recommended</span>}
    {of?.channels.includes('latest') && <span className="tag">Latest</span>}
  </>
)
const Issues = ({ of }: { of: string[] }) =>
  of.length > 0 && (
    <tr className="issue-under">
      <td />
      <td colSpan={6}>{of.map((reason) => <div key={reason}><span className="warn">Reported issue:</span> {reason}</div>)}</td>
    </tr>
  )

export function Artifacts() {
  const { artifactsVersion, jobs, settings, servers } = useApp()
  const [catalog, setCatalog] = useState<ArtifactCatalog | null>(null)
  const { busy, error, run } = useAction()
  const load = (refresh: boolean): Promise<boolean> => run(async () => setCatalog(await call('artifacts.catalog', { refresh })))
  useEffect(() => void load(false), [artifactsVersion, servers])

  const info = new Map(catalog?.available.map((a) => [a.build, a]))
  const installed = new Set(catalog?.installed.map((a) => a.build))
  const mine = Object.values(jobs).filter((j) => j.kind === 'artifact')
  const jobFor = (build: string): Job | undefined => mine.findLast((j) => j.title === `Install build ${build}`)
  const isUp = (id: string): boolean => !['stopped', 'crashed'].includes(servers.find((s) => s.id === id)?.run.status ?? 'stopped')

  return (
    <>
      <Title>
        <h1>Artifacts</h1>
      </Title>
      <div className="artifacts">
        {error && <Notice tone="fault" page>{error}</Notice>}
        {catalog?.warning && <Notice tone="wait" page>{catalog.warning} Installed builds still work.</Notice>}
        {catalog?.issuesWarning && <Notice tone="wait" page>{catalog.issuesWarning}</Notice>}
        <div className="section-head">
          <h2>Installed in</h2>
          <code>{settings?.artifactsDir}</code>
        </div>
        {catalog && !catalog.installed.length ? <p className="hint after-table">None yet. Install one below.</p> : (
          <table>
            <Columns />
            <thead><tr><th>Build</th><th /><th>Size</th><th className="col-used-head">Used by</th><th>Installed</th><th>Support ends</th><th /></tr></thead>
            {catalog?.installed.map((a) => {
              const users = a.usedBy.length ? a.usedBy.map((u, i) => <span key={u.id}>{i > 0 && ', '}{u.name}{isUp(u.id) && <span className="good"> (running)</span>}</span>) : 'Nothing'
              return (
                <tbody key={a.build}>
                  <tr>
                    <td className="build">{a.build}</td>
                    <td><Tags of={info.get(a.build)} /></td>
                    <td>{megabytes(a.sizeBytes)}</td>
                    <td className="used">{users}</td>
                    <td>{day(a.installedAt)}</td>
                    <td>{info.has(a.build) ? <Support ends={info.get(a.build)!.supportEnds} /> : 'Not listed any more'}</td>
                    <td className="last"><Button kind="link" aria-label={`Remove build ${a.build}`} blocked={a.usedBy.length ? `Used by ${a.usedBy.map((u) => u.name).join(', ')}.` : a.running && 'Something is running from it.'} onClick={() => void run(() => call('artifacts.remove', { build: a.build }))}>Remove</Button></td>
                  </tr>
                  <tr className="used-under"><td /><td colSpan={6}>Used by: {users}</td></tr>
                  <Issues of={a.issues} />
                </tbody>
              )
            })}
          </table>
        )}
        <p className="hint after-table">A build can be removed once no server uses it. You can install it again later.</p>
        <div className="section-head">
          <h2>Available to install</h2>
          <span className="hint">{catalog?.fetchedAt ? `List checked at ${clockShort(catalog.fetchedAt)}` : ''}</span>
          <Button icon={busy ? <Spinner /> : <RefreshCw size={16} />} blocked={busy && 'Checking'} onClick={() => void load(true)}>Check again</Button>
        </div>
        {!catalog && !error && <p className="loading"><Spinner /> Loading the list</p>}
        <table>
          <Columns />
          <thead><tr><th>Build</th><th /><th colSpan={3} /><th>Support ends</th><th /></tr></thead>
          <tbody>
            {catalog?.available.map((a) => {
              const job = jobFor(a.build)
              const active = job?.status === 'running'
              const step = job?.steps.find((s) => s.status === 'running')
              return (
                <Fragment key={a.build}>
                  <tr>
                    <td className="build">{a.build}</td>
                    {active ? (
                      <td colSpan={4}>
                        <span className="inline-job">
                          <Tags of={a} />
                          {job.progress === null ? <Spinner /> : <progress max={1} value={job.progress} aria-label={`Installing ${a.build}`} />}
                          {step?.title.startsWith('Download') ? `Downloading${job.progress === null ? '' : `, ${Math.round(job.progress * 100)}%`}` : 'Unpacking'}
                        </span>
                      </td>
                    ) : (
                      <>
                        <td><Tags of={a} /></td>
                        <td colSpan={3} title={job?.error ?? undefined}>{job?.status === 'failed' && !installed.has(a.build) && <span className="bad">! {job.error}</span>}</td>
                      </>
                    )}
                    <td><Support ends={a.supportEnds} /></td>
                    <td className="last">
                      {installed.has(a.build) ? <span className="hint">Installed</span> : active ? <Button kind="link" onClick={() => void call('jobs.cancel', { id: job.id })}>Cancel</Button> : <Button kind="link" aria-label={`Install build ${a.build}`} onClick={() => void run(() => call('artifacts.install', { build: a.build }))}>Install</Button>}
                    </td>
                  </tr>
                  <Issues of={a.issues} />
                </Fragment>
              )
            })}
          </tbody>
        </table>
        <p className="hint after-table">Reported issues come from the community list at artifacts.jgscripts.com.</p>
      </div>
    </>
  )
}

const Columns = () => (
  <colgroup>
    {['build', 'tags', 'size', 'used', 'installed', 'support', 'action'].map((c) => <col key={c} className={`col-${c}`} />)}
  </colgroup>
)
