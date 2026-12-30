import { join } from 'node:path'
import { PIPE_VERSION, type AgentTool } from '@shared/agents'
import type { Reply } from '@shared/contract'
import type { AgentAccess, Launch, ServerView } from '@shared/domain'
import { put, type App } from './harbour'

/** What the app answers to one agent. `cwd` is where its session began. */
export const ask = (x: App, tool: AgentTool | string, input: unknown, cwd = x.dir): Promise<Reply<any>> => x.app.answerAgent({ v: PIPE_VERSION, tool, cwd, input })
export const allow = (x: App, agents: AgentAccess) => x.h['settings.update']({ agents })
export const until = async (check: () => boolean | Promise<boolean>, ms = 12_000) => {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}
export const statusOf = (x: App, id: string) => x.app.supervisor.state(id).status

export async function addServer(x: App, folder: string, port: number, over: { name?: string; launch?: Launch } = {}): Promise<ServerView> {
  const rootDir = join(x.dir, folder)
  await put(rootDir, { 'server.cfg': `endpoint_add_tcp "127.0.0.1:${port}"\nsv_licenseKey cfxk_planted_key\nset mysql_connection_string "mysql://u:planted_pw@localhost/db"\n` })
  return x.h['servers.adopt']({
    name: over.name ?? folder, client: 'planted_client', rootDir, port,
    launch: over.launch ?? { type: 'fxserver', build: '38435', dataDir: rootDir, cfg: 'server.cfg', onesync: true, extraArgs: ['+set', 'steam_webApiKey', 'planted_arg'] }
  })
}
