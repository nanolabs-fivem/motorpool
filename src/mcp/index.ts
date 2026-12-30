import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { agentInstructions, agentTools, PIPE_VERSION, pipeNameOf, type AgentRequest, type AgentTool, type AgentToolSpec } from '@shared/agents'
import type { Reply } from '@shared/contract'

/** Longer than the app takes to answer, shorter than the 60 seconds Codex gives a tool. */
const ANSWER_MS = 55_000

const appDir = process.env.MOTORPOOL_DATA || join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Motorpool')
const pipe = pipeNameOf(resolve(appDir), (text) => createHash('sha256').update(text).digest('hex'))

const failure = (code: string, message: string): Reply<unknown> => ({ ok: false, error: { code, message } })

/** Sends one request to the app. Never opens the app itself. */
function ask(tool: AgentTool, input: unknown): Promise<Reply<unknown>> {
  return new Promise((done) => {
    const socket = connect(pipe)
    const finish = (reply: Reply<unknown>): void => {
      clearTimeout(timer)
      socket.destroy()
      done(reply)
    }
    const timer = setTimeout(() => finish(failure('timeout', 'Motorpool did not answer in time. Use list_servers to see where things stand.')), ANSWER_MS)
    // Neither may keep this program alive once the client has gone.
    timer.unref()
    socket.unref()
    let text = ''
    socket.setEncoding('utf8')
    socket.once('connect', () => socket.write(`${JSON.stringify({ v: PIPE_VERSION, tool, cwd: process.cwd(), input } satisfies AgentRequest)}\n`))
    socket.on('data', (chunk: string) => {
      text += chunk
      if (text.endsWith('\n')) finish(replyIn(text))
    })
    socket.once('error', (e: NodeJS.ErrnoException) =>
      finish(e.code === 'ENOENT' ? failure('closed', 'Motorpool is not running. Ask the user to open it.') : failure('unreachable', `Motorpool could not be reached (${e.code ?? e.message}).`))
    )
    socket.once('close', () => finish(failure('closed', 'Motorpool closed before it answered. Use list_servers to see where things stand.')))
  })
}
function replyIn(text: string): Reply<unknown> {
  try {
    return JSON.parse(text) as Reply<unknown>
  } catch {
    return failure('unreadable', 'Motorpool gave an answer that could not be read.')
  }
}

serveStdio(() => {
  const server = new McpServer({ name: 'motorpool', title: 'Motorpool', version: '1.0.0' }, { instructions: agentInstructions })
  for (const name of Object.keys(agentTools) as AgentTool[]) {
    const { title, description, input, annotations }: AgentToolSpec = agentTools[name]
    server.registerTool(name, { title, description, inputSchema: input, annotations }, async (args) => {
      const reply = await ask(name, args)
      return { content: [{ type: 'text', text: reply.ok ? JSON.stringify(reply.value) : reply.error.message }], isError: !reply.ok }
    })
  }
  return server
})
