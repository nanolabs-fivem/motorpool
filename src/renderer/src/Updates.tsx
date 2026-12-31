import { X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { describeUpdate, updatePrompt, type DescribedUpdate } from './format'
import { checkForUpdates, dismissUpdate, installUpdate, textOf, toast, useApp } from './state'
import { Button, Message, Notice, useAction } from './ui'

function Progress({ percent }: { percent: number }) {
  return (
    <div className="update-progress">
      <progress max={100} value={percent} aria-label="Downloaded" />
      <span>{percent}%</span>
    </div>
  )
}

const UpdateText = ({ shown }: { shown: DescribedUpdate }) =>
  shown.action === 'Try again' ? <Message>{shown.text}</Message> : <p>{shown.text}</p>

/** The sidebar's row. Its status region stays mounted so the first message is announced too. */
export function UpdatePrompt() {
  const update = useApp((s) => s.update)
  const dismissed = useApp((s) => s.dismissedUpdate)
  const stopsServers = useApp((s) => s.servers.some((server) => ['starting', 'running', 'stopping'].includes(server.run.status)))
  const shown = update && updatePrompt(update, dismissed)
  const install = (): void => void installUpdate().catch((e) => toast(textOf(e), 'fault'))
  return (
    <div className={shown ? 'update' : undefined}>
      <div className="update-text" role="status">
        {shown && <UpdateText shown={shown} />}
        {shown?.action && stopsServers && <p className="hint">Updating stops your running servers.</p>}
      </div>
      {shown && shown.percent !== null && <Progress percent={shown.percent} />}
      {shown?.action && (
        <>
          <Button onClick={install}>{shown.action}</Button>
          <Button className="update-later" icon={<X size={16} />} aria-label="Later" onClick={() => dismissUpdate(shown.version)} />
        </>
      )}
    </div>
  )
}

/** Results grow the end of the page, so follow them while the section is in view. */
function useReveal(result: string) {
  const section = useRef<HTMLElement>(null)
  const shown = useRef(result)
  useLayoutEffect(() => {
    if (result === shown.current) return
    shown.current = result
    const box = section.current!
    if (box.getBoundingClientRect().top < window.innerHeight) box.scrollIntoView({ block: 'nearest' })
  }, [result])
  return section
}

export function UpdateSettings() {
  const version = useApp((s) => s.version)
  const update = useApp((s) => s.update)
  const [checked, setChecked] = useState(false)
  const { busy, error, run } = useAction()
  const shown = update && describeUpdate(update)
  const working = shown && !shown.action
  const section = useReveal(JSON.stringify([busy, checked, error, update?.status]))
  const check = (): void =>
    void run(async () => {
      setChecked(false)
      await checkForUpdates()
      setChecked(true)
    })
  return (
    <section ref={section}>
      <h2>Updates</h2>
      <div className="row">
        <span className="row-label">Current version</span>
        <div className="update-current">
          <span className="mono">{version}</span>
          <Button blocked={(busy || working) && 'Working'} onClick={check}>Check for updates</Button>
        </div>
      </div>
      <div className="row-indent update-result">
        <div role="status">
          {shown ? <UpdateText shown={shown} /> : checked && <p>You have the latest version.</p>}
        </div>
        {shown && shown.percent !== null && <Progress percent={shown.percent} />}
        {shown?.action && <Button onClick={() => void run(installUpdate)}>{shown.action}</Button>}
      </div>
      {error && <Notice tone="fault">{error}</Notice>}
    </section>
  )
}
