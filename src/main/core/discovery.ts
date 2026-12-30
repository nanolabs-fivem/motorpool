import { basename, join } from 'node:path'
import type { Launch, RunState, ServerRecord, ServerView } from '@shared/domain'
import { PRIVATE_CFG, readCfgTree } from './cfg'
import { logOf } from './consolelog'
import { writeAtomic } from './fsx'
import { dataOf } from './launch'
import { runCfgsOf } from './runcfg'

/** Changing or removing a field raises this. Other programs read the file. */
const VERSION = 1

/** What agents and other programs may know about a server. Never add anything that can hold a secret. */
export interface ServerDescription {
  id: string
  name: string
  launch: Launch['type']
  status: RunState['status']
  port: number | null
  rootDir: string
  dataDir: string | null
  worktreeOf: string | null
  log: string
  cfgs: string[]
}

export const describeServers = (views: ServerView[], appDir: string): Promise<ServerDescription[]> =>
  Promise.all(
    views.map(async (s) => ({
      id: s.id,
      name: s.name,
      launch: s.launch.type,
      status: s.run.status,
      port: s.port,
      rootDir: s.rootDir,
      dataDir: dataOf(s.launch)?.dir ?? null,
      worktreeOf: s.worktree?.parentId ?? null,
      log: logOf(appDir, s.id),
      cfgs: await cfgsOf(s, appDir)
    }))
  )

/** Every cfg it runs, in order, without the one that holds what Motorpool keeps secret. */
async function cfgsOf(server: ServerRecord, appDir: string): Promise<string[]> {
  const data = dataOf(server.launch)
  if (!data) return []
  const cfgs = server.worktree ? await runCfgsOf(appDir, server.id) : await readCfgTree(data.dir, ...data.cfgs).then((tree) => tree.files.map((f) => f.path), () => [])
  return cfgs.filter((path) => basename(path).toLowerCase() !== PRIVATE_CFG)
}

/** Lets other programs find servers. Motorpool itself never reads it. */
export class DiscoveryFile {
  private latest: ServerView[] | null = null
  private written: string | null = null
  private writing: Promise<void> | null = null

  constructor(private readonly appDir: string) {}

  /** Writes when something changed. A failure is tried again at the next save. */
  save(views: ServerView[]): Promise<void> {
    this.latest = views
    return (this.writing ??= this.catchUp().finally(() => (this.writing = null)))
  }
  /** One at a time, so an older list can never overwrite a newer one. */
  private async catchUp(): Promise<void> {
    while (this.latest) {
      const views = this.latest
      this.latest = null
      try {
        const text = `${JSON.stringify({ version: VERSION, servers: await describeServers(views, this.appDir) }, null, 2)}\n`
        if (text === this.written) continue
        await writeAtomic(join(this.appDir, 'discovery.json'), text)
        this.written = text
      } catch (e) {
        console.error('discovery.json', e)
      }
    }
  }
}
