import { Check as Tick, Copy } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AgentAccess, AgentClient } from '@shared/domain'
import { call, textOf, useApp } from './state'
import { Button, Notice, Spinner, useAction } from './ui'

const CHOICES: [AgentAccess, string][] = [
  ['off', 'Off'],
  ['read', 'Look only: list servers and read consoles'],
  ['control', 'Look, start and stop']
]

export function AgentsSettings() {
  const access = useApp((s) => s.settings!.agents)
  const { error, run } = useAction()
  const choose = (agents: AgentAccess): void => void run(async () => useApp.setState({ settings: await call('settings.update', { agents }) }))
  return (
    <section>
      <h2>Agents</h2>
        <fieldset className="row">
          <legend className="visually-hidden">What AI agents may do with your servers</legend>
          <span className="row-label" aria-hidden>Access</span>
          <div className="row-body radios">
            {CHOICES.map(([value, label]) => (
              <label key={value} className="check">
                <input type="radio" name="agents" checked={access === value} onChange={() => choose(value)} />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <p className="hint row-indent">Agents can never delete anything.</p>
        {error && <Notice tone="fault">{error}</Notice>}
        {access !== 'off' && <Clients />}
    </section>
  )
}

function Clients() {
  const [clients, setClients] = useState<AgentClient[] | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const load = (): void => {
    setFailure(null)
    call('agents.clients').then(setClients, (e) => setFailure(textOf(e)))
  }
  useEffect(load, [])
  if (failure) return <Notice tone="fault" page title="Couldn't get the commands" action={<Button onClick={load}>Try again</Button>}>{failure}</Notice>
  if (!clients) return <p className="reading"><Spinner /> Getting the commands</p>
  if (!clients.length) return <p className="hint">No commands are available for this install.</p>
  return (
    <>
      <p className="hint">To connect a client, run its command once in a terminal. Then start a new session in that client. Motorpool must be open while the agent uses it.</p>
      {clients.map((client) => <ClientCommand key={client.name} {...client} />)}
    </>
  )
}

function ClientCommand({ name, command }: AgentClient) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null)
  useEffect(() => {
    if (result !== 'copied') return
    const timer = setTimeout(() => setResult(null), 2000)
    return () => clearTimeout(timer)
  }, [result])
  const copy = (): void => void navigator.clipboard.writeText(command).then(() => setResult('copied'), () => setResult('failed'))
  return (
    <div className="client">
      <div className="client-head">
        <h3>{name}</h3>
        <Button icon={result === 'copied' ? <Tick size={16} /> : <Copy size={16} />} aria-label={result === 'copied' ? `Copied the command for ${name}` : `Copy the command for ${name}`} onClick={copy}>
          {result === 'copied' ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <code className="command-text">{command}</code>
      <span role="status" className="visually-hidden">{result === 'copied' && `Copied the command for ${name}.`}</span>
      {result === 'failed' && <Notice tone="fault">Couldn't copy. Select the command and copy it yourself.</Notice>}
    </div>
  )
}
