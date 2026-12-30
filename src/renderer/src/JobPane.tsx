import { Check, Square, Undo2 } from 'lucide-react'
import type { Job, JobStep } from '@shared/domain'
import { duration } from './format'
import { call, useApp } from './state'
import { Button, Mark, Notice, Spinner, Title, useNow } from './ui'

const WORDS: Record<JobStep['status'], string> = { pending: 'Not started', running: 'Working', done: 'Done', failed: 'Failed', undone: 'Undone' }
const MARKS: Record<JobStep['status'], React.ReactNode> = {
  pending: <Square size={16} aria-hidden />, running: <Spinner />, done: <Check size={16} aria-hidden />, failed: <Mark mark="crash" />, undone: <Undo2 size={16} aria-hidden />
}

export function JobPane({ id }: { id: string }) {
  const job = useApp((s) => s.jobs[id])
  if (!job) return null
  const name = job.title.replace(/^(Create|Tear down) /, '')
  const creating = job.kind === 'create'
  return (
    <>
      <JobTitle job={job} name={name} />
      <div className="scroll">
        <div className="column">
          {(job.status === 'failed' || job.status === 'cancelled') && <Outcome job={job} name={name} />}
          <ol className="steps">
            {job.steps.map((s, i) => (
              <li key={i} className={`step step-${s.status}`}>
                <span aria-hidden>{MARKS[s.status]}</span>
                <div>
                  <span className="step-title">{s.title}</span>
                  {s.status === 'running' && job.progress !== null && <progress max={1} value={job.progress} aria-label={s.title} />}
                  {s.status === 'running' && job.detail && <p className="mono step-detail">{job.detail}</p>}
                </div>
                <span>{WORDS[s.status]}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
      {creating && job.status === 'running' && (
        <footer className="footer">
          <p>You can keep using Motorpool while this runs. Cancelling removes what has been made so far.</p>
          <Button onClick={() => void call('jobs.cancel', { id })}>Cancel</Button>
        </footer>
      )}
    </>
  )
}

function JobTitle({ job, name }: { job: Job; name: string }) {
  const now = useNow()
  const at = job.steps.findIndex((s) => s.status === 'running')
  const running = job.status === 'running'
  return (
    <Title>
      {(running || job.status === 'done') && <Mark mark={running ? 'start' : 'run'} />}
      <h1 title={name}>{name}</h1>
      {running ? (
        <>
          <strong role="status" className="word-start">{job.kind === 'create' ? 'Creating' : 'Tearing down'}</strong>
          <span>Step {at + 1} of {job.steps.length}, {duration(now - job.startedAt)} so far</span>
        </>
      ) : (
        job.status === 'done' && <strong role="status" className="word-run">Done</strong>
      )}
    </Title>
  )
}

function Outcome({ job, name }: { job: Job; name: string }) {
  const creating = job.kind === 'create'
  const title = job.status === 'cancelled' ? `${job.title} was cancelled` : creating ? `Couldn't create ${name}` : `Couldn't finish tearing down ${name}`
  const leave = (): void => useApp.setState({ pane: creating ? { type: 'new' } : { type: 'server' } })
  return (
    <Notice tone="fault" page icon={<Mark mark="crash" />} title={title} action={<Button onClick={leave}>{creating ? 'Back to the form' : 'Back to the server'}</Button>}>
      {job.error}
      {creating && (job.clean ? '\nWhat had been made was removed.' : '\nMotorpool tries to clean this up again the next time it opens.')}
    </Notice>
  )
}
