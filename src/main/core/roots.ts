import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { parse } from 'node:path'
import type { ServerRecord, Settings } from '@shared/domain'
import { isInside, samePath } from './fsx'

const real = (p: string): Promise<string> => realpath(p).catch(() => p)

/**
 * Why a folder may not be a server's root, or null when it may. Checked at adopt, create and again at teardown.
 * Pass `parentId` only once git has confirmed that the folder is a worktree of that server: it may then sit inside it.
 */
export async function rootProblem(dir: string, context: { servers: ServerRecord[]; settings: Settings; appDir: string; selfId?: string; parentId?: string }): Promise<string | null> {
  const root = await real(dir)
  if (samePath(root, parse(root).root)) return 'That is a whole drive. Pick the folder of one server.'
  const windows = process.env.SystemRoot ?? 'C:\\Windows'
  if (isInside(homedir(), root) || isInside(root, windows) || isInside(windows, root)) return 'That folder holds more than a server.'
  if (isInside(await real(context.settings.serversDir), root)) return 'That is the folder all servers live in, or a parent of it.'
  for (const [path, what] of [
    [context.settings.artifactsDir, 'the artifact library'],
    [context.settings.backupsDir, 'the backups folder'],
    [context.appDir, "Motorpool's own files"]
  ] as const) {
    const other = await real(path)
    if (isInside(root, other) || isInside(other, root)) return `That folder overlaps ${what} (${path}).`
  }
  for (const s of context.servers) {
    if (s.id === context.selfId) continue
    const other = await real(s.rootDir)
    if (s.id === context.parentId && isInside(root, other) && !samePath(root, other)) continue
    if (isInside(root, other) || isInside(other, root)) return `That folder overlaps ${s.name} (${s.rootDir}).`
  }
  return null
}
