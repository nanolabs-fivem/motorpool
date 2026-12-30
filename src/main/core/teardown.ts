import { realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ServerRecord, Settings, TeardownOptions, TeardownPlan } from '@shared/domain'
import { logDirOf } from './consolelog'
import type { DatabaseService } from './database'
import type { Journal } from './creating'
import { AppError, messageOf } from './errors'
import { exists, isInside, newId, sameFolder, samePath } from './fsx'
import { commitAt, countUnheld, creationReason, findRepos, findWorktree, forgetWorktree, isInLargerRepo, isLinkedWorktree, isWorktreeOf, linkedWorktrees, repoAbove, repoAt, repoRisk, unpushedOn, type Worktree } from './git'
import type { Jobs, Step } from './jobs'
import { dataOf } from './launch'
import { rootProblem } from './roots'
import { removeOwnDir } from './runcfg'
import type { JsonFile } from './store'
import { finishCreation } from './worktrees'

export interface TeardownDeps {
  settings: () => Settings
  appDir: string
  servers: () => ServerRecord[]
  removeServer: (id: string) => Promise<void>
  isDown: (id: string) => boolean
  observe: () => Promise<void>
  database: DatabaseService
  jobs: Jobs
  journal: JsonFile<Journal>
  /** Moves to the Recycle Bin. Must fail rather than delete for good. */
  trash: (path: string) => Promise<void>
}
const LOCKED_BY_JOB = 'Another job is using this server.'
type Computed = { plan: Omit<TeardownPlan, 'id'>; state: string[] }

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

export class Teardown {
  private readonly plans = new Map<string, { plan: TeardownPlan; computed: Computed }>()
  constructor(private readonly deps: TeardownDeps) {}

  async plan(serverId: string, options: TeardownOptions): Promise<TeardownPlan> {
    const computed = await this.compute(serverId, options)
    const plan = { id: newId(), ...computed.plan }
    if (this.plans.size > 50) this.plans.clear()
    this.plans.set(plan.id, { plan, computed })
    return plan
  }

  private find(id: string): ServerRecord {
    const server = this.deps.servers().find((s) => s.id === id)
    if (!server) throw new AppError('no-server', 'That server is no longer in the list.')
    return server
  }

  private async compute(serverId: string, options: TeardownOptions): Promise<Computed> {
    const d = this.deps
    const server = this.find(serverId)
    /** What the plan rests on but does not show, so that a change to it is noticed too. */
    const state = [server.rootDir, JSON.stringify(server.database)]
    const actions: string[] = []
    const warnings: string[] = []
    const blockers: string[] = []
    let losesWork = false

    await d.observe()
    if (!d.isDown(serverId)) blockers.push('It is running, or an FXServer that may be this one is. Stop it first.')
    if (d.jobs.isLocked(`server:${serverId}`)) blockers.push(LOCKED_BY_JOB)
    const children = d.servers().filter((s) => s.worktree?.parentId === serverId)
    for (const child of children) blockers.push(`Tear down ${child.name} first. It is a worktree of this server.`)

    if (server.database && options.dropDatabase) {
      if (options.backupDatabase) actions.push(`Back up database ${server.database.name} to ${d.settings().backupsDir}`)
      const status = await d.database.status()
      if (!status.reachable) blockers.push(status.message ?? 'MariaDB is not reachable, so the database cannot be removed.')
    }
    if (options.deleteFiles) {
      const worktree = await this.worktreeOf(server, blockers)
      const confirmed = worktree !== null && (await exists(server.rootDir)) && (await isWorktreeOf(server.rootDir, server.worktree!.repo))
      if (!(await exists(server.rootDir))) warnings.push(`${server.rootDir} is already gone.`)
      else {
        actions.push(`Move ${server.rootDir} to the Recycle Bin`)
        if (server.worktree && !confirmed) {
          losesWork = true
          warnings.push(`${server.rootDir} is no longer a git worktree, so git cannot say what is unsaved in it.`)
        }
        const problem = await rootProblem(server.rootDir, {
          servers: d.servers().filter((s) => !children.includes(s)),
          settings: d.settings(),
          appDir: d.appDir,
          selfId: serverId,
          parentId: confirmed ? server.worktree!.parentId : undefined
        })
        if (problem) blockers.push(problem)
        blockers.push(...(await this.worktreesAtRisk(server, children)))
        const part = await isInLargerRepo(server.rootDir)
        for (const repo of [...(part ? [server.rootDir] : []), ...(await findRepos(server.rootDir))]) {
          try {
            const risk = await repoRisk(repo, repo !== server.rootDir ? 'whole' : confirmed ? 'worktree' : part ? 'part' : 'whole')
            state.push(repo, risk.state)
            const parts = [
              risk.changed && plural(risk.changed, 'uncommitted change'),
              risk.unpushed && plural(risk.unpushed, 'commit') + (confirmed && repo === server.rootDir ? ' that no branch holds' : ' not pushed'),
              risk.stashes && plural(risk.stashes, 'stash', 'stashes')
            ].filter(Boolean)
            if (parts.length) {
              losesWork = true
              warnings.push(`${repo} has ${parts.join(', ')}.`)
            }
            if (risk.ignored.length) warnings.push(`${repo} has files git ignores, e.g. ${risk.ignored.slice(0, 3).join(', ')}. They exist only here.`)
          } catch (e) {
            losesWork = true
            warnings.push(`Could not check ${repo} for unsaved work: ${messageOf(e)}`)
          }
        }
      }
      if (worktree) {
        actions.push("Remove git's record of the worktree")
        state.push(worktree.head ?? '')
        // Without its folder, git's record is the only thing left that says what it had checked out.
        if (!confirmed && worktree.head) {
          const lost = await countUnheld(server.worktree!.repo, worktree.head).then(
            (n) => n && `${server.rootDir} has ${plural(n, 'commit')} that no branch holds.`,
            (e: unknown) => `Could not check ${server.rootDir} for commits that no branch holds: ${messageOf(e)}`
          )
          if (lost) {
            losesWork = true
            warnings.push(lost)
          }
        }
        if (worktree.branch && (await commitAt(server.worktree!.repo, `refs/heads/${worktree.branch}`))) {
          const unpushed = await unpushedOn(server.worktree!.repo, worktree.branch)
          actions.push(`Keep branch ${worktree.branch}${unpushed ? `, with ${plural(unpushed, 'commit')} not pushed` : ''}`)
        }
      }
    } else actions.push(`Leave ${server.rootDir} where it is`)
    if (server.database) {
      if (options.dropDatabase) actions.push(`Delete database ${server.database.name} and its user`)
      else actions.push(`Keep database ${server.database.name}`)
    }
    actions.push(`Delete its console log from ${logDirOf(d.appDir)}`)
    actions.push(`Remove ${server.name} from Motorpool`)

    const plan = { serverId, options, actions, warnings, blockers, losesWork, confirmByName: options.deleteFiles && (server.origin === 'adopted' || losesWork) }
    return { plan, state }
  }

  /** Git's record of a worktree server, or null when it has none left or never had one. */
  private async worktreeOf(server: ServerRecord, blockers: string[]): Promise<Worktree | null> {
    if (!server.worktree || !(await exists(server.worktree.repo))) return null
    try {
      const found = await findWorktree(server.worktree.repo, server.rootDir)
      if (found?.locked != null && found.locked !== creationReason(server.id)) blockers.push(`Git says this worktree is locked${found.locked ? `: ${found.locked}` : ''}. Unlock it first.`)
      return found
    } catch (e) {
      blockers.push(`Git could not list the worktrees of ${server.worktree.repo}: ${messageOf(e)}`)
      return null
    }
  }

  /** Worktrees Motorpool does not know whose files, or whose git data, would go with this folder. */
  private async worktreesAtRisk(server: ServerRecord, known: ServerRecord[]): Promise<string[]> {
    const real = (path: string): Promise<string> => realpath(path).catch(() => path)
    const root = await real(server.rootDir)
    const data = await real(dataOf(server.launch)?.dir ?? server.rootDir)
    const own = await repoAbove(data)
    const inside = await findRepos(server.rootDir, ['.git'])
    const repos = new Set<string>()
    for (const repo of [own, ...(await Promise.all(inside.map(repoAt)))]) if (repo && (await exists(join(repo, 'worktrees')))) repos.add(await real(repo))

    const blockers: string[] = []
    /** By real path, since git lists some that are also found on disk. */
    const atRisk = new Map<string, string>()
    // Their files would go, whichever repository they belong to.
    for (const path of inside) if (await isLinkedWorktree(path)) atRisk.set((await real(path)).toLowerCase(), path)
    for (const repo of repos) {
      const goes = isInside(repo, root)
      if (!goes && !(own && (await sameFolder(repo, own)))) continue
      const found = await linkedWorktrees(repo).catch((e: unknown) => {
        blockers.push(`Git could not list the worktrees of ${repo}, which might be lost: ${messageOf(e)}`)
        return []
      })
      for (const { path, locked } of found) {
        // A lock can mean its drive is not connected right now.
        if (!(await exists(path)) && locked === null) continue
        const at = await real(path)
        if (goes || isInside(at, root)) atRisk.set(at.toLowerCase(), path)
      }
    }
    for (const [at, path] of atRisk) {
      const isOwn = samePath(at, root) || isInside(data, at)
      const isKnown = (await Promise.all(known.map((s) => sameFolder(s.rootDir, path)))).includes(true)
      if (!isOwn && !isKnown) blockers.push(`${path} is a git worktree that would be lost or broken. Remove it first.`)
    }
    return blockers
  }

  async execute(planId: string, typedName: string | null): Promise<string> {
    const d = this.deps
    const stored = this.plans.get(planId)
    if (!stored) throw new AppError('plan-expired', 'This plan is out of date. Review it again.')
    this.plans.delete(planId)
    const { plan } = stored
    const server = this.find(plan.serverId)
    if (plan.blockers.length) throw new AppError('blocked', plan.blockers.join('\n'))
    if (plan.confirmByName && typedName?.trim() !== server.name) throw new AppError('name', `Type ${server.name} to confirm.`)

    const steps: Step[] = [
      {
        title: 'Check nothing has changed',
        run: async () => {
          const now = await this.compute(server.id, plan.options)
          // Our own lock is held now, so leave it out of the comparison.
          now.plan.blockers = now.plan.blockers.filter((b) => b !== LOCKED_BY_JOB)
          if (JSON.stringify(now) !== JSON.stringify(stored.computed)) throw new AppError('changed', 'Something changed since you reviewed the plan. Nothing was removed. Review it again.')
        }
      }
    ]
    const db = server.database
    if (db && plan.options.dropDatabase && plan.options.backupDatabase) {
      const file = join(d.settings().backupsDir, `${db.name}-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`)
      // Kept whatever happens later: once the database is gone this is the only copy.
      steps.push({ title: 'Back up the database', keep: true, run: ({ signal }) => d.database.dump(db.name, file, signal), undo: () => rm(file, { force: true }) })
    }
    if (plan.options.deleteFiles) {
      steps.push({
        title: 'Move the folder to the Recycle Bin',
        run: async () => {
          if (!(await exists(server.rootDir))) return
          await d.trash(server.rootDir)
          if (await exists(server.rootDir)) throw new AppError('not-trashed', `Windows could not move all of ${server.rootDir}. Close anything using it and try again.`)
        }
      })
      if (server.worktree) {
        const { repo } = server.worktree
        steps.push({
          title: "Remove git's record of the worktree",
          run: async () => {
            const worktree = (await exists(repo)) ? await findWorktree(repo, server.rootDir) : null
            if (worktree) await forgetWorktree(repo, worktree, worktree.locked === creationReason(server.id))
          }
        })
      }
    }
    if (db && plan.options.dropDatabase) steps.push({ title: 'Delete the database', run: () => d.database.drop(db.name, db.user) })
    steps.push({
      title: 'Remove it from the list',
      run: async () => {
        if (server.worktree) {
          // Left open, the next launch would take this for a creation to undo, and remove a folder the user kept.
          if (d.journal.get().some((e) => e.id === server.id)) await finishCreation(d, server.id, server.rootDir, server.worktree.repo)
          await removeOwnDir(d.appDir, server.id)
        }
        await d.removeServer(server.id)
      }
    })
    return d.jobs.start({ kind: 'teardown', title: `Tear down ${server.name}`, lock: `server:${server.id}`, steps, resultId: server.id })
  }
}
