import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isErrno } from './errors'
import { exists, sameFolder } from './fsx'
import { runTool, type RunOptions } from './run'

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
/** A repo's own config can name programs to run. Looking at one must not run them. */
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=NUL']
const git = (args: string[], options: RunOptions = {}): Promise<string> => runTool('git', [...SAFE, ...args], { env: ENV, ...options })
const inRepo = (repo: string, args: string[], options?: RunOptions): Promise<string> => git(['--git-dir', repo, ...args], options)

export async function clone(url: string, branch: string | null, to: string, signal: AbortSignal, progress: (f: number | null, d?: string) => void): Promise<void> {
  await git(['clone', '--progress', ...(branch ? ['--branch', branch] : []), '--', url, to], {
    signal,
    onStderr: (text) => {
      const m = [...text.matchAll(/(Receiving objects|Resolving deltas|Updating files):\s+(\d+)%/g)].at(-1)
      if (m) progress(Number(m[2]) / 100, m[1])
    }
  })
}

/** Every checkout in a folder, however deep, except below folders named in `skip`. Links are not followed. */
export async function findRepos(dir: string, skip = ['.git', 'node_modules', 'cache']): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const own = entries.some((e) => e.name === '.git') ? [dir] : []
  const below = await Promise.all(
    entries.filter((e) => e.isDirectory() && !skip.includes(e.name)).map((e) => findRepos(join(dir, e.name), skip))
  )
  return [...own, ...below.flat()]
}

/** True when a folder is part of a repo that starts further up. */
export async function isInLargerRepo(dir: string): Promise<boolean> {
  if (await exists(join(dir, '.git'))) return false
  for (let at = dir; dirname(at) !== at; at = dirname(at)) if (await exists(join(dirname(at), '.git'))) return true
  return false
}

export interface RepoRisk {
  changed: number
  unpushed: number
  stashes: number
  ignored: string[]
  /** Changes whenever the work does, even when every count stays the same. */
  state: string
}
/**
 * What would be lost with this folder. `part` of a larger repo and a `worktree` leave the commits on branches behind;
 * only a worktree's detached commits go with it. Throws if git cannot say, because silence would read as "nothing".
 */
export async function repoRisk(path: string, kind: 'whole' | 'part' | 'worktree' = 'whole'): Promise<RepoRisk> {
  const lines = async (...args: string[]): Promise<string[]> => (await git(['-C', path, ...args])).split(/\0|\n/).filter(Boolean)
  const status = await lines('status', '--porcelain', '-z', '--ignored', '--untracked-files=normal', '--no-renames', '--', '.')
  // Submodules and checked-out tags have no branch, so HEAD is asked about too. A new repo has no HEAD yet.
  const head = await lines('rev-parse', '--verify', '-q', 'HEAD').catch(() => [])
  const unpushed = {
    whole: () => lines('log', ...head, '--branches', '--not', '--remotes', '--format=%h'),
    part: async () => [],
    worktree: async () => (head.length ? lines('log', ...head, '--not', '--branches', '--remotes', '--tags', '--format=%h') : [])
  }
  return {
    changed: status.filter((l) => !l.startsWith('!!')).length,
    unpushed: (await unpushed[kind]()).length,
    stashes: kind === 'whole' ? (await lines('stash', 'list')).length : 0,
    ignored: ignoredIn(status),
    state: [...head, ...status].join('\n')
  }
}
const ignoredIn = (status: string[]): string[] => status.filter((l) => l.startsWith('!!') && !/node_modules|[\\/]?cache[\\/]/.test(l)).map((l) => l.slice(3))

/** The `gitdir:` a `.git` file names, or null when there is no such file. */
async function gitFileOf(dir: string): Promise<string | null> {
  const text = await readIfThere(join(dir, '.git'))
  const target = text === null ? undefined : /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim()
  return target === undefined ? null : resolve(dir, target)
}
async function readIfThere(path: string): Promise<string | null> {
  try {
    return (await readFile(path, 'utf8')).trim()
  } catch (e) {
    if (isErrno(e, 'ENOENT') || isErrno(e, 'EISDIR') || isErrno(e, 'ENOTDIR')) return null
    throw e
  }
}

export interface WorktreeLink {
  repo: string
  /** Git's own record of this worktree, inside `repo`. */
  gitDir: string
  branch: string | null
  locked: string | null
}
/** Reads what a folder that is the top of a linked worktree belongs to. Files only, so it is cheap enough for every refresh. */
export async function linkOf(dir: string): Promise<WorktreeLink | null> {
  const gitDir = await gitFileOf(dir)
  const common = gitDir && (await readIfThere(join(gitDir, 'commondir')))
  const back = gitDir && (await readIfThere(join(gitDir, 'gitdir')))
  // A copied folder still names the original's record, so the record must name this folder too.
  if (!gitDir || !common || !back || !(await sameFolder(dirname(resolve(gitDir, back)), dir))) return null
  const head = await readIfThere(join(gitDir, 'HEAD'))
  return { repo: resolve(gitDir, common), gitDir, branch: /^ref: refs\/heads\/(?!\.invalid$)(.+)$/.exec(head ?? '')?.[1] ?? null, locked: await readIfThere(join(gitDir, 'locked')) }
}
/** True for a linked worktree, even one whose repository is gone. A submodule also has a `.git` file, but is no worktree. */
export async function isLinkedWorktree(dir: string): Promise<boolean> {
  const gitDir = await gitFileOf(dir)
  if (!gitDir) return false
  return (await exists(gitDir)) ? exists(join(gitDir, 'commondir')) : /[\\/]worktrees[\\/][^\\/]+$/.test(gitDir)
}
/** The shared git folder of the repo whose top is this folder, or null when it is not the top of one. */
export async function repoAt(dir: string): Promise<string | null> {
  const gitDir = await gitFileOf(dir)
  if (!gitDir) return (await exists(join(dir, '.git'))) ? join(dir, '.git') : null
  const common = await readIfThere(join(gitDir, 'commondir'))
  return common ? resolve(gitDir, common) : gitDir
}
export interface LinkedWorktree {
  top: string
  /** The shared git folder it belongs to. */
  repo: string
}
/** Every linked worktree a folder is in, deepest first. Files only, so it holds without git installed. */
export async function linkedWorktreesAbove(dir: string): Promise<LinkedWorktree[]> {
  const found: LinkedWorktree[] = []
  for (let at = dir; ; at = dirname(at)) {
    if (await isLinkedWorktree(at)) {
      const gitDir = (await gitFileOf(at))!
      const common = await readIfThere(join(gitDir, 'commondir'))
      // Git may have dropped its record, `<repo>/worktrees/<name>`, while the folder is still there.
      found.push({ top: at, repo: common ? resolve(gitDir, common) : dirname(dirname(gitDir)) })
    }
    if (dirname(at) === at) return found
  }
}
/** The shared git folder of every repo a folder is in, deepest first. */
export async function reposAbove(dir: string): Promise<string[]> {
  const found: string[] = []
  for (let at = dir; ; at = dirname(at)) {
    const repo = await repoAt(at)
    if (repo) found.push(repo)
    if (dirname(at) === at) return found
  }
}
/** The shared git folder of the repo this folder is in. */
export async function repoAbove(dir: string): Promise<string | null> {
  for (let at = dir; ; at = dirname(at)) {
    const repo = await repoAt(at)
    if (repo || dirname(at) === at) return repo
  }
}

export interface Checkout {
  top: string
  repo: string
  linked: boolean
  /** The asked folder, relative to `top`. */
  below: string
}
/** Which checkout a folder is in, as git sees it. Null when it is in none. */
export async function checkoutOf(dir: string): Promise<Checkout | null> {
  const out = await git(['-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir', '--show-prefix']).catch(() => null)
  const [top, gitDir, common, prefix] = out?.split('\n') ?? []
  if (!top || !gitDir || !common) return null
  return { top: resolve(top), repo: resolve(common), linked: resolve(gitDir) !== resolve(common), below: (prefix ?? '').replace(/\/$/, '') }
}

export interface Worktree {
  path: string
  /** Null before its first commit. */
  head: string | null
  branch: string | null
  /** The reason it is locked, possibly empty, or null when it is not. */
  locked: string | null
}
/** Every checkout of a repo, the main one first. Throws if git cannot say. */
async function checkoutsOf(repo: string): Promise<Worktree[]> {
  const blocks = (await inRepo(repo, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0').filter(Boolean)
  return blocks.map((block) => {
    const fields = new Map(block.split('\0').map((line): [string, string] => [line.split(' ', 1)[0]!, line.slice(line.indexOf(' ') + 1)]))
    const locked = fields.get('locked')
    const head = fields.get('HEAD')
    return { path: resolve(fields.get('worktree')!), head: head && !/^0+$/.test(head) ? head : null, branch: fields.get('branch')?.replace(/^refs\/heads\//, '') ?? null, locked: locked === undefined ? null : locked === 'locked' ? '' : locked }
  })
}
export const linkedWorktrees = async (repo: string): Promise<Worktree[]> => (await checkoutsOf(repo)).slice(1)
/** Where a branch is checked out, if anywhere. */
export const worktreeWith = async (repo: string, branch: string): Promise<string | null> => (await checkoutsOf(repo)).find((w) => w.branch === branch)?.path ?? null
export async function findWorktree(repo: string, dir: string): Promise<Worktree | null> {
  for (const worktree of await linkedWorktrees(repo)) if (await sameFolder(worktree.path, dir)) return worktree
  return null
}
/** Asks git itself, because folders inside another server are only allowed on this proof. */
export async function isWorktreeOf(dir: string, repo: string): Promise<boolean> {
  const checkout = await checkoutOf(dir)
  if (!checkout?.linked || !(await sameFolder(checkout.top, dir)) || !(await sameFolder(checkout.repo, repo))) return false
  return (await findWorktree(repo, dir)) !== null
}

/** Why a worktree is locked while Motorpool makes it. Proves that it is ours to unlock or remove. */
export const creationReason = (id: string): string => `motorpool-creating ${id}`

export interface NewWorktree {
  dir: string
  reason: string
  /** Branch to make at `base`, or to check out when `base` is null. */
  branch: string
  base: string | null
  /** Remote-tracking ref the new branch follows. */
  track: string | null
}
/** Locked from the start, with a reason that proves later that it is ours to remove. */
export async function addWorktree(repo: string, { dir, reason, branch, base, track }: NewWorktree, signal: AbortSignal): Promise<void> {
  const what = base === null ? [dir, branch] : [track ? '--track' : '--no-track', '-b', branch, dir, track ?? base]
  await inRepo(repo, ['worktree', 'add', '--lock', '--reason', reason, ...what], { signal })
}
export const unlockWorktree = (repo: string, path: string): Promise<unknown> => inRepo(repo, ['worktree', 'unlock', path])
/** Clears git's record of a worktree whose folder is already gone. Refuses while it exists, since git would delete it for good. */
export async function forgetWorktree(repo: string, worktree: Worktree, evenIfLocked: boolean): Promise<void> {
  if (await exists(worktree.path)) throw new Error(`${worktree.path} still exists.`)
  await inRepo(repo, ['worktree', 'remove', '--force', ...(evenIfLocked ? ['--force'] : []), worktree.path])
}

export async function commitAt(repo: string, ref: string): Promise<string | null> {
  return (await inRepo(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '')).trim() || null
}
export const isBranchName = (name: string): Promise<boolean> =>
  git(['check-ref-format', '--branch', name]).then(
    () => true,
    () => false
  )
export const currentBranchOf = async (dir: string): Promise<string | null> => (await git(['-C', dir, 'branch', '--show-current'])).trim() || null
/** Local branches, then remote-tracking ones. Symbolic refs such as origin/HEAD only repeat another. */
export async function branchesOf(repo: string): Promise<string[]> {
  const out = await inRepo(repo, ['for-each-ref', '--format=%(refname)%00%(symref)', 'refs/heads', 'refs/remotes'])
  return out.split('\n').flatMap((line) => {
    const [ref, symbolic] = line.split('\0')
    return ref && !symbolic ? [ref.replace(/^refs\/(heads|remotes)\//, '')] : []
  })
}
/** The local name for a remote-tracking branch. Remote names may hold slashes, so git has to say what they are. */
export async function localNameOf(repo: string, remoteBranch: string): Promise<string | null> {
  const remotes = (await inRepo(repo, ['remote'])).split('\n').filter(Boolean)
  const remote = remotes.filter((r) => remoteBranch.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0]
  return remote ? remoteBranch.slice(remote.length + 1) : null
}
export const unpushedOn = async (repo: string, branch: string): Promise<number> =>
  Number(await inRepo(repo, ['rev-list', '--count', `refs/heads/${branch}`, '--not', '--remotes', '--']))
/** Commits nothing but this HEAD still holds. */
export const countUnheld = async (repo: string, head: string): Promise<number> =>
  Number(await inRepo(repo, ['rev-list', '--count', head, '--not', '--branches', '--remotes', '--tags', '--']))
/** Deletes a branch only while nobody has added to it or checked it out. False when it was left. */
export async function deleteUnusedBranch(repo: string, branch: string, base: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`
  const at = await commitAt(repo, ref)
  if (at === null) return true
  if (at !== base || (await worktreeWith(repo, branch))) return false
  await inRepo(repo, ['update-ref', '-d', ref, base])
  // Only there when the branch followed a remote one.
  await inRepo(repo, ['config', '--remove-section', `branch.${branch}`]).catch(() => undefined)
  return true
}

/** Folders git ignores below `path`, relative to `dir`. A folder is listed once, not what is in it. */
export async function ignoredFolders(dir: string, path: string): Promise<string[]> {
  const out = await git(['-C', dir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', path])
  return out.split('\0').filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1))
}
export const isIgnored = (dir: string, path: string): Promise<boolean> =>
  git(['-C', dir, 'check-ignore', '-q', '--', `${path}/`]).then(
    () => true,
    () => false
  )
/** True when git reports nothing new or changed at a path. */
export const isCleanAt = async (dir: string, path: string): Promise<boolean> =>
  (await git(['--literal-pathspecs', '-C', dir, 'status', '--porcelain', '--untracked-files=all', '--', path])) === ''
