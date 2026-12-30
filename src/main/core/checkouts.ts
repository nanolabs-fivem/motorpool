import { realpath } from 'node:fs/promises'
import type { ServerRecord } from '@shared/domain'
import { AppError } from './errors'
import { isInside, sameFolder } from './fsx'
import { linkedWorktreesAbove, reposAbove, type LinkedWorktree } from './git'
import { dataOf } from './launch'

const real = (path: string): Promise<string> => realpath(path).catch(() => path)

/** Where a folder really is. Fails when it is not there, because then nothing can be said about it. */
export async function realFolder(folder: string): Promise<string> {
  try {
    return await realpath(folder)
  } catch {
    throw new AppError('no-folder', `Motorpool cannot open this folder: ${folder}`)
  }
}

async function includes(repos: string[], repo: string): Promise<boolean> {
  for (const one of repos) if (await sameFolder(one, repo)) return true
  return false
}
/** True when a server's files are in a repository, or the repository is among its files. */
async function usesRepo(server: ServerRecord, repo: string): Promise<boolean> {
  const root = await real(server.rootDir)
  if (isInside(await real(repo), root)) return true
  const data = await real(dataOf(server.launch)?.dir ?? server.rootDir)
  return includes([...(await reposAbove(root)), ...(await reposAbove(data))], repo)
}
async function serverAt(servers: ServerRecord[], top: string): Promise<ServerRecord | null> {
  for (const server of servers) if (await sameFolder(server.rootDir, top)) return server
  return null
}

/** The server a folder runs as. In a git worktree that is only the server made from it, never the one around it. */
export async function serverHere(servers: ServerRecord[], folder: string): Promise<{ here: ServerRecord | null; note: string | null }> {
  const at = await realFolder(folder)
  const worktree = (await linkedWorktreesAbove(at))[0]
  if (worktree) {
    const here = await serverAt(servers, worktree.top)
    if (here) return { here, note: null }
    const related: ServerRecord[] = []
    for (const s of servers) if (await usesRepo(s, worktree.repo)) related.push(s)
    const origin = related.find((s) => !s.worktree) ?? related[0]
    return { here: null, note: `This folder is a git worktree${origin ? ` of ${origin.name}` : ''}, but not a server in Motorpool.` }
  }
  const around = (await Promise.all(servers.map(async (server) => ({ server, root: await real(server.rootDir) })))).filter(({ root }) => isInside(at, root))
  const here = around.sort((a, b) => b.root.length - a.root.length)[0]?.server ?? null
  return { here, note: here ? null : 'This folder is not part of a server in Motorpool.' }
}

/**
 * Refuses a server that runs from another checkout of the same repository than the git worktree a folder is in.
 * Whoever works there means their own copy, and would otherwise act on one they have not changed.
 */
export async function requireSameCheckout(servers: ServerRecord[], target: ServerRecord, folder: string): Promise<void> {
  const nearest: LinkedWorktree[] = []
  for (const worktree of await linkedWorktreesAbove(await realFolder(folder))) {
    // Only the deepest worktree of each repository says which copy is meant.
    if (!(await includes(nearest.map((w) => w.repo), worktree.repo))) nearest.push(worktree)
  }
  for (const { top, repo } of nearest) {
    if ((await sameFolder(target.rootDir, top)) || !(await usesRepo(target, repo))) continue
    const own = await serverAt(servers, top)
    const instead = own ? `Use ${own.name} (${own.id}), which runs from it.` : 'That worktree is not a server in Motorpool. Ask the user to add it with New server, Git worktree.'
    throw new AppError('other-checkout', `${folder} is in a git worktree, and ${target.name} runs from another copy of the same repository. ${instead}`)
  }
}
