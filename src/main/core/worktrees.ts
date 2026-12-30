import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { CfgPath, BranchName, type CreateRequest, type ServerRecord, type Settings, type Source, type WorktreeOptions } from '@shared/domain'
import { argsForWorktree, privateCfg } from './cfg'
import { closeJournal, copyLink, copyTree, databaseNameFor, databaseStep, installSteps, type JournalEntry, type MadeDatabase, type ProvisionerDeps } from './creating'
import { AppError, isErrno } from './errors'
import { exists, isInside, newId, sameFolder, samePath } from './fsx'
import {
  addWorktree, branchesOf, checkoutOf, commitAt, creationReason, currentBranchOf, deleteUnusedBranch, findWorktree, forgetWorktree, ignoredFolders, isBranchName, isCleanAt, isIgnored,
  isWorktreeOf, linkOf, linkedWorktrees, localNameOf, unlockWorktree, worktreeWith, type Checkout, type Worktree
} from './git'
import type { JobSpec, Step } from './jobs'
import { cfgFactsOf, dataFolderProblem, dataOf, prepareRun, type Context } from './launch'
import { rootProblem } from './roots'
import { ownCfgOf, ownDirOf, removeOwnDir } from './runcfg'

type WorktreeSource = Extract<Source, { type: 'worktree' }>
type PlaceDeps = Context & { settings: () => Settings }
export type CreationEntry = JournalEntry & { worktree: NonNullable<JournalEntry['worktree']> }

interface Parent {
  server: ServerRecord
  data: { dir: string; cfgs: string[] }
  checkout: Checkout
}
async function parentFor(servers: ServerRecord[], id: string): Promise<Parent> {
  const server = servers.find((s) => s.id === id)
  if (!server) throw new AppError('no-server', 'That server is no longer in the list.')
  if (server.worktree) throw new AppError('is-worktree', `${server.name} is itself a git worktree. Use the server it belongs to.`)
  const data = dataOf(server.launch)
  if (!data) throw new AppError('no-source', `${server.name} has no known server data folder.`)
  const checkout = await checkoutOf(data.dir)
  if (!checkout) throw new AppError('not-git', `${server.name} is not in a git repository.`)
  return { server, data, checkout }
}

/** The registered server a folder is a worktree of, or null. */
export async function parentOfFolder(servers: ServerRecord[], dir: string): Promise<ServerRecord | null> {
  const checkout = await checkoutOf(dir)
  if (!checkout?.linked) return null
  for (const server of servers) {
    const data = dataOf(server.launch)
    const theirs = data && !server.worktree && (await checkoutOf(data.dir))
    if (theirs && (await sameFolder(theirs.repo, checkout.repo))) return server
  }
  return null
}

/** Why an existing worktree cannot become a server, or null when it can. */
async function problemWith(d: PlaceDeps, parent: Parent, worktree: Worktree): Promise<string | null> {
  const { repo, below } = parent.checkout
  for (const s of d.servers()) if (await sameFolder(s.rootDir, worktree.path)) return `Already in Motorpool as ${s.name}.`
  if (!(await exists(worktree.path))) return 'Its folder is missing.'
  if (!(await exists(join(worktree.path, below)))) return `It has no ${below} folder.`
  const shared = await dataFolderProblem(d.servers(), worktree.path, join(worktree.path, below), null)
  if (shared) return shared
  if (!(await isWorktreeOf(worktree.path, repo))) return 'Git does not recognise it as a worktree.'
  return rootProblem(worktree.path, { servers: d.servers(), settings: d.settings(), appDir: d.appDir, parentId: parent.server.id })
}

export async function worktreeOptions(d: PlaceDeps, id: string): Promise<WorktreeOptions> {
  const parent = await parentFor(d.servers(), id)
  const { repo, top } = parent.checkout
  const worktrees: WorktreeOptions['worktrees'] = []
  for (const worktree of await linkedWorktrees(repo)) {
    if (await sameFolder(worktree.path, top)) continue
    worktrees.push({ path: worktree.path, branch: worktree.branch, problem: await problemWith(d, parent, worktree) })
  }
  return {
    repoDir: top,
    currentBranch: await currentBranchOf(top),
    branches: (await branchesOf(repo)).filter((b) => BranchName.safeParse(b).success),
    worktrees,
    carry: await carryOptions(parent.data.dir)
  }
}

/** Ignored folders FXServer would look at for resources: it only looks inside [bracketed] ones. */
async function carryOptions(dataDir: string): Promise<WorktreeOptions['carry']> {
  const folders = (await ignoredFolders(dataDir, 'resources')).filter((path) => {
    const categories = path.split('/').slice(1, -1)
    return categories.every((c) => c.startsWith('[')) && CfgPath.safeParse(path).success
  })
  return Promise.all(folders.map(async (path) => ({ path, links: await holdsLinks(join(dataDir, path)) })))
}
async function holdsLinks(path: string, depth = 3): Promise<boolean> {
  if ((await lstat(path)).isSymbolicLink()) return true
  const entries = await readdir(path, { withFileTypes: true })
  if (entries.some((e) => e.isSymbolicLink())) return true
  if (depth === 0) return false
  for (const e of entries) if (e.isDirectory() && e.name !== 'node_modules' && (await holdsLinks(join(path, e.name), depth - 1))) return true
  return false
}

interface BranchPlan {
  branch: string
  /** Where to make the branch. Null checks out one that exists. */
  base: string | null
  track: string | null
}
async function branchFor(repo: string, name: string, from: string | null): Promise<BranchPlan> {
  const local = (branch: string): Promise<string | null> => commitAt(repo, `refs/heads/${branch}`)
  const remote = (branch: string): Promise<string | null> => commitAt(repo, `refs/remotes/${branch}`)
  if (from !== null) {
    if (!(await isBranchName(name))) throw new AppError('branch', `${name} cannot be used as a branch name.`)
    if (await local(name)) throw new AppError('branch-exists', `There is already a branch called ${name}. Choose another name, or pick that branch.`)
    const base = (await local(from)) ?? (await remote(from))
    if (!base) throw new AppError('no-branch', `There is no branch called ${from}.`)
    return { branch: name, base, track: null }
  }
  if (await local(name)) {
    const holder = await worktreeWith(repo, name)
    if (holder) throw new AppError('branch-used', `${name} is already checked out in ${holder}. A branch can only be checked out once.`)
    return { branch: name, base: null, track: null }
  }
  // Checking out a remote-tracking branch itself would leave commits on no branch at all.
  const base = await remote(name)
  const own = base && (await localNameOf(repo, name))
  if (!own || !(await isBranchName(own))) throw new AppError('no-branch', `There is no branch called ${name}.`)
  if (await local(own)) throw new AppError('branch-exists', `You already have a local branch called ${own}. Pick ${own} instead of ${name}.`)
  return { branch: own, base, track: `refs/remotes/${name}` }
}

/** The steps that turn a git worktree into a server. Never writes to a tracked file, or to git files other checkouts share. */
export async function planWorktree(d: ProvisionerDeps, req: CreateRequest, source: WorktreeSource): Promise<JobSpec> {
  const parent = await parentFor(d.servers(), source.parentId)
  const { repo, below } = parent.checkout
  const { checkout, carry } = source
  if (req.licenseKeyId) d.vault.revealKey(req.licenseKeyId)
  const id = newId()
  const dbName = databaseNameFor(req.folder)
  if (req.database !== 'none' && (await d.database.exists(dbName))) throw new AppError('db-exists', `A database called ${dbName} already exists. Choose another name.`)

  const rootDir = checkout.type === 'new' ? join(d.settings().serversDir, req.folder) : await existingRoot(d, parent, checkout.path)
  const dataDir = join(rootDir, below)
  const made: MadeDatabase = { connection: null, database: null }
  const entry: CreationEntry = {
    id, rootDir, database: null, worktree: { repo, gitDir: null, isNew: checkout.type === 'new', branch: null, base: null, carried: [] }
  }
  let noted = false
  const note = async (): Promise<void> => {
    const now = { ...structuredClone(entry), database: made.database?.name ?? null }
    await d.journal.update((j) => [...j.filter((e) => e.id !== id), now])
    noted = true
  }
  const closeUnlessDatabaseLeft = async (): Promise<void> => {
    if (!d.journal.get().some((e) => e.id === id && e.database)) await closeJournal(d, id)
  }

  const steps: Step[] = await installSteps(d, req.build)
  if (checkout.type === 'new') {
    await requireFree(d, rootDir)
    await branchFor(repo, checkout.branch, checkout.from)
    steps.push({
      title: 'Check out the worktree',
      run: async ({ signal, progress }) => {
        progress(null)
        await parentFor(d.servers(), parent.server.id)
        await requireFree(d, rootDir)
        // Looked up again: installing a build can take long enough for the branch to move.
        const { branch, base, track } = await branchFor(repo, checkout.branch, checkout.from)
        await mkdir(dirname(rootDir), { recursive: true })
        if (base !== null) Object.assign(entry.worktree, { branch, base })
        await note()
        await addWorktree(repo, { dir: rootDir, reason: creationReason(id), branch, base, track }, signal)
        const link = await linkOf(rootDir)
        if (link?.locked !== creationReason(id)) throw notOurs(rootDir)
        entry.worktree.gitDir = link.gitDir
        await note()
        if (!(await exists(dataDir))) throw new AppError('no-data', `That branch has no ${below} folder.`)
        const shared = await dataFolderProblem(d.servers(), rootDir, dataDir, null)
        if (shared) throw new AppError('data', shared)
      },
      undo: async () => {
        if (!noted) return
        const left = await removeNewWorktree(entry, (path) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
        await closeUnlessDatabaseLeft()
        if (left.length) throw new AppError('left', left.join(' '))
      }
    })
  } else {
    steps.push({
      title: 'Check the worktree',
      run: async () => {
        await parentFor(d.servers(), parent.server.id)
        await existingRoot(d, parent, rootDir)
        entry.worktree.gitDir = (await linkOf(rootDir))?.gitDir ?? null
        await note()
      },
      undo: async () => {
        if (noted) await closeUnlessDatabaseLeft()
      }
    })
  }

  if (carry.length) {
    const { isNew, carried } = entry.worktree
    steps.push({
      title: 'Bring over ignored folders',
      run: async (ctx) => {
        for (const path of carry) {
          const from = join(parent.data.dir, path)
          const to = join(dataDir, path)
          await requireCarriable(path, from, to, dataDir)
          if (!isNew) {
            carried.push(to)
            await note()
          }
          await mkdir(dirname(to), { recursive: true })
          if ((await lstat(from)).isSymbolicLink()) await copyLink(from, to)
          else await copyTree(from, to, ctx, { skipCache: false, links: 'recreate' })
          if (!(await isCleanAt(dataDir, path))) throw new AppError('not-ignored', `Git would see ${path} as a change to the branch, so it was not brought over.`)
        }
      },
      // A new worktree is removed as a whole.
      undo: async () => {
        const left = await removeCarried(entry)
        if (left.length) throw new AppError('left', left.join(' '))
      }
    })
  }

  if (req.database !== 'none') {
    const clone = { source: () => databaseToClone(d, parent.server), file: join(ownDirOf(d.appDir, id), '.clone.sql') }
    steps.push(databaseStep(d, id, dbName, made, req.database === 'clone' ? clone : null))
  }

  const parentLaunch = parent.server.launch
  const record = (): ServerRecord => ({
    id,
    name: req.name,
    client: req.client,
    notes: '',
    rootDir,
    origin: checkout.type === 'new' ? 'created' : 'adopted',
    launch: {
      type: 'fxserver',
      build: req.build,
      dataDir,
      cfg: parent.data.cfgs.at(-1)!,
      onesync: parentLaunch.type === 'fxserver' ? parentLaunch.onesync : true,
      extraArgs: parentLaunch.type === 'fxserver' ? argsForWorktree(parentLaunch.extraArgs) : []
    },
    port: req.port,
    database: made.database,
    trusted: d.servers().find((s) => s.id === parent.server.id)?.trusted ?? false,
    worktree: { parentId: parent.server.id, repo },
    createdAt: new Date().toISOString(),
    lastStartedAt: null
  })
  steps.push({
    title: 'Write the config',
    run: async () => {
      await mkdir(ownDirOf(d.appDir, id), { recursive: true })
      await writeFile(ownCfgOf(d.appDir, id), privateCfg({ licenseKey: req.licenseKeyId ? d.vault.revealKey(req.licenseKeyId) : null, connection: made.connection }))
      await prepareRun(record(), d)
    },
    undo: () => removeOwnDir(d.appDir, id)
  })
  steps.push({
    title: 'Add it to the list',
    commits: true,
    run: async () => {
      if (entry.worktree.isNew && !((await exists(rootDir)) && (await ourCheckout(entry)))) throw notOurs(rootDir)
      await d.addServer(record())
      // It is the user's from here on. If this fails the entry stays open, and the next launch finishes it.
      await finishCreation(d, id, rootDir, repo).catch(() => undefined)
    }
  })
  // The parent must not be started, copied or torn down meanwhile, nor a second job take the same worktree.
  return { kind: 'create', title: `Create ${req.name}`, lock: `server:${parent.server.id}`, steps, resultId: id }
}

async function requireFree(d: PlaceDeps, rootDir: string): Promise<void> {
  if (await exists(rootDir)) throw new AppError('exists', `${rootDir} already exists. Choose another folder name.`)
  const problem = await rootProblem(rootDir, { servers: d.servers(), settings: d.settings(), appDir: d.appDir })
  if (problem) throw new AppError('root', problem)
}
/** The folder as git knows it. Throws when it cannot be used. */
async function existingRoot(d: PlaceDeps, parent: Parent, path: string): Promise<string> {
  const worktree = await findWorktree(parent.checkout.repo, path)
  if (!worktree) throw new AppError('not-worktree', `${path} is not a git worktree of ${parent.server.name}.`)
  const problem = await problemWith(d, parent, worktree)
  if (problem) throw new AppError('worktree', `${worktree.path} cannot be used. ${problem}`)
  return worktree.path
}

/** Unlike `exists`, also true for a link that leads nowhere. */
const isThere = (path: string): Promise<boolean> =>
  lstat(path).then(() => true, (e: unknown) => {
    if (isErrno(e, 'ENOENT') || isErrno(e, 'ENOTDIR')) return false
    throw e
  })
async function requireCarriable(path: string, from: string, to: string, dataDir: string): Promise<void> {
  if (!/^resources[\\/]/i.test(path)) throw new AppError('carry', `${path} is not a resource folder.`)
  if (!(await exists(from))) throw new AppError('carry', `${path} is no longer in the original server.`)
  if (await isThere(to)) throw new AppError('carry', `The worktree already has ${path}, so it was not replaced.`)
  let above = dirname(to)
  while (!(await exists(above))) above = dirname(above)
  if (!isInside(await realpath(above), await realpath(dataDir))) throw new AppError('carry', `${path} would end up outside the worktree.`)
  if (!(await isIgnored(dataDir, path))) throw new AppError('not-ignored', `Git does not ignore ${path} in the worktree, so bringing it over would change the branch.`)
}

async function databaseToClone(d: ProvisionerDeps, parent: ServerRecord): Promise<string> {
  const [name, ...others] = (await cfgFactsOf(parent, d))?.databases ?? []
  if (!name) throw new AppError('no-source-db', `No database was found in ${parent.name}'s config, so there is nothing to clone.`)
  if (others.length) throw new AppError('source-dbs', `${parent.name}'s config names more than one database (${[name, ...others].join(', ')}), so Motorpool cannot tell which to clone.`)
  await d.observe()
  if (!d.isDown(parent.id)) {
    const unsafe = await d.database.tablesWithoutSnapshots(name)
    if (unsafe.length) throw new AppError('running', `Stop ${parent.name} first. Some of its tables cannot be copied reliably while it runs, e.g. ${unsafe.slice(0, 3).join(', ')}.`)
  }
  return name
}

/** Unlocks a worktree we made and closes its journal entry. Safe to run again. */
export async function finishCreation(d: Pick<ProvisionerDeps, 'journal'>, id: string, rootDir: string, repo: string): Promise<void> {
  const found = (await exists(repo)) ? await findWorktree(repo, rootDir) : null
  if (found?.locked === creationReason(id)) await unlockWorktree(repo, found.path)
  await closeJournal(d, id)
}

/** Removes folders we brought over. Returns a line for each one left, because the worktree or a folder above it is no longer the same one. */
async function removeCarried({ rootDir, worktree }: CreationEntry): Promise<string[]> {
  const left: string[] = []
  for (const path of [...worktree.carried].reverse()) {
    if (!(await isThere(path))) continue
    const above = dirname(path)
    const isInPlace = await Promise.all([realpath(above), realpath(rootDir)]).then(([at, root]) => samePath(at, join(root, relative(rootDir, above))), () => false)
    if (isInPlace && isInside(path, rootDir) && !samePath(path, rootDir) && (await isSameCheckout(rootDir, worktree.gitDir))) await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    else left.push(`${path} was left, because it is not certain that Motorpool put it there.`)
  }
  return left
}

const isRealFolder = async (path: string): Promise<boolean> => (await isThere(path)) && (await lstat(path)).isDirectory()
/** Whether a folder, and not a link to it, is the checkout that `gitDir` is git's record of. */
async function isSameCheckout(rootDir: string, gitDir: string | null): Promise<boolean> {
  const link = (await isRealFolder(rootDir)) ? await linkOf(rootDir) : null
  return link !== null && gitDir !== null && samePath(link.gitDir, gitDir)
}

/**
 * Git's record of the worktree we are making, or null unless it is certain that what is at `rootDir` now is that
 * worktree. Ask right before removing or registering it. A folder that is already gone does not count against it.
 */
async function ourCheckout({ id, rootDir, worktree: { repo, gitDir } }: CreationEntry): Promise<Worktree | null> {
  const found = (await exists(repo)) ? await findWorktree(repo, rootDir) : null
  if (found?.locked !== creationReason(id)) return null
  if (!(await isThere(rootDir)) || (await isSameCheckout(rootDir, gitDir))) return found
  if (gitDir !== null || !(await isRealFolder(rootDir))) return null
  // Cut off while git was still making it. Git makes the folder just before it links it, so it can be empty.
  const isUnfinished = (await linkOf(rootDir))?.locked === creationReason(id) || (await readdir(rootDir)).length === 0
  return isUnfinished ? found : null
}
const notOurs = (rootDir: string): AppError => new AppError('replaced', `${rootDir} is no longer the worktree Motorpool made, so it was not added.`)

/** Removes a worktree and branch we were making, as far as git proves they are ours. Returns a line for each thing left. */
async function removeNewWorktree(entry: CreationEntry, remove: (path: string) => Promise<void>): Promise<string[]> {
  const { rootDir, worktree: { repo, branch, base } } = entry
  const ours = await ourCheckout(entry)
  if (!ours) {
    const left = (await isThere(rootDir)) ? [`${rootDir} was left as it is, because git does not show it as the one Motorpool made. Remove it yourself if you do not need it.`] : []
    // Git makes the branch first, so without the worktree somebody else may have made it since.
    if (branch && (await exists(repo)) && (await commitAt(repo, `refs/heads/${branch}`))) left.push(`Branch ${branch} was left, because nothing shows that Motorpool made it.`)
    return left
  }
  if (await exists(rootDir)) await remove(rootDir)
  if (await exists(rootDir)) throw new AppError('not-removed', `Windows could not remove all of ${rootDir}. Close anything using it.`)
  await forgetWorktree(repo, ours, true)
  if (!branch || !base) return []
  // Once our checkout is on another branch, one with this name may be somebody else's.
  const isGone = ours.branch === branch ? await deleteUnusedBranch(repo, branch, base) : (await commitAt(repo, `refs/heads/${branch}`)) === null
  return isGone ? [] : [`Branch ${branch} was left, because it has changed since Motorpool made it.`]
}

/** Finishes or undoes a creation a crash cut short. Returns what to tell the user. Safe to run again. */
export async function cleanUpWorktree(d: ProvisionerDeps, entry: CreationEntry): Promise<string | null> {
  const { id, rootDir, database, worktree } = entry
  const { repo, isNew } = worktree
  if (d.servers().some((s) => s.id === id)) {
    await finishCreation(d, id, rootDir, repo)
    return null
  }
  const left = isNew ? await removeNewWorktree(entry, d.trash) : await removeCarried(entry)
  if (!isNew) {
    // If the rest fails and runs again later, whatever is there by then is the user's.
    await d.journal.update((j) => j.map((e) => (e.id === id ? { ...e, worktree: { ...worktree, carried: [] } } : e)))
  }
  await removeOwnDir(d.appDir, id)
  if (database && !d.servers().some((s) => s.database?.name === database)) await d.database.drop(database, database)
  const what = isNew ? `Making the worktree ${rootDir} was interrupted.` : `Making a server from the worktree ${rootDir} was interrupted. The worktree itself was left alone.`
  return [what, ...(left.length ? left : ['What Motorpool had made was removed.'])].join(' ')
}
