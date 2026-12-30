import { copyFile, lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { AbsPath, DatabaseName, type ServerRecord, type Settings } from '@shared/domain'
import type { ArtifactService } from './artifacts'
import type { DatabaseService } from './database'
import { AppError } from './errors'
import { isInside } from './fsx'
import { isLinkedWorktree } from './git'
import type { Jobs, Step, StepContext } from './jobs'
import type { JsonFile } from './store'
import type { Vault } from './vault'

/** What an unfinished creation has made so far. Read at launch to clean up after a crash. */
export const Journal = z.array(
  z.object({
    id: z.string(),
    rootDir: AbsPath,
    database: DatabaseName.nullable(),
    worktree: z
      .object({
        repo: AbsPath,
        /** Git's record of this worktree. Null until git has made it. */
        gitDir: AbsPath.nullable(),
        /** False when the folder was there before: it is never ours to remove. */
        isNew: z.boolean(),
        /** The branch we make, and the commit it starts at. Null when we only check one out. */
        branch: z.string().nullable(),
        base: z.string().nullable(),
        /** Folders we brought into an existing worktree, noted before each is made. */
        carried: z.array(AbsPath)
      })
      .nullable()
      .default(null)
  })
)
export type Journal = z.infer<typeof Journal>
export type JournalEntry = Journal[number]

export interface ProvisionerDeps {
  settings: () => Settings
  appDir: string
  servers: () => ServerRecord[]
  addServer: (s: ServerRecord) => Promise<void>
  removeServer: (id: string) => Promise<void>
  isDown: (id: string) => boolean
  observe: () => Promise<void>
  artifacts: ArtifactService
  database: DatabaseService
  vault: Vault
  jobs: Jobs
  journal: JsonFile<Journal>
  trash: (path: string) => Promise<void>
  fetch?: typeof fetch
}

export const databaseNameFor = (folder: string): string => `mp_${folder.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40)}`

export async function installSteps(d: ProvisionerDeps, build: string): Promise<Step[]> {
  if (await d.artifacts.isInstalled(build)) return []
  if (d.jobs.isLocked(`artifact:${build}`)) throw new AppError('busy', `Build ${build} is still being installed. Try again when it is done.`)
  return d.artifacts.installSteps(build)
}

export interface MadeDatabase {
  connection: string | null
  database: ServerRecord['database']
}
/** Makes the new server's own database. `source` names the one to clone, or is null for an empty one. */
export function databaseStep(d: ProvisionerDeps, id: string, name: string, made: MadeDatabase, clone: { source: () => Promise<string>; file: string } | null): Step {
  const note = (database: string | null): Promise<unknown> => d.journal.update((j) => j.map((e) => (e.id === id ? { ...e, database } : e)))
  return {
    title: clone ? 'Clone the database' : 'Create the database',
    run: async ({ signal }) => {
      const source = await clone?.source()
      const created = await d.database.create(name)
      made.connection = created.connection
      made.database = { name: created.name, user: created.user }
      await note(name)
      if (!clone) return
      try {
        await d.database.dump(source!, clone.file, signal)
        await d.database.import(name, clone.file, signal)
      } finally {
        await rm(clone.file, { force: true })
      }
    },
    undo: async () => {
      if (!made.database) return
      await d.database.drop(made.database.name, made.database.user)
      await note(null)
    }
  }
}
export const closeJournal = (d: Pick<ProvisionerDeps, 'journal'>, id: string): Promise<unknown> => d.journal.update((j) => j.filter((e) => e.id !== id))

/**
 * Copies a folder. Git worktrees inside it are left out: they are other checkouts, with their own servers.
 * Links are left out too, or made again to lead to the same place. They are never followed.
 */
export async function copyTree(from: string, to: string, ctx: StepContext, options: { skipCache: boolean; links: 'skip' | 'recreate' }): Promise<void> {
  let files = 0
  const walk = async (src: string, dst: string, top: boolean): Promise<void> => {
    await mkdir(dst)
    const entries = await readdir(src, { withFileTypes: true })
    const isGitDir = entries.some((e) => e.name === 'HEAD' && e.isFile()) && entries.some((e) => e.name === 'objects' && e.isDirectory())
    for (const e of entries) {
      ctx.signal.throwIfAborted()
      // Git's records of the original's worktrees, which are not the copy's.
      if (isGitDir && e.name === 'worktrees') continue
      if (top && options.skipCache && e.name.toLowerCase() === 'cache') continue
      const path = join(src, e.name)
      // Junctions report as links; following one could copy half the disk.
      if ((await lstat(path)).isSymbolicLink()) {
        if (options.links === 'recreate') await copyLink(path, join(dst, e.name))
        continue
      }
      if (e.name === '.git' && e.isFile() && !(await staysInside(path, dst, to))) continue
      if (e.isDirectory() && (await isLinkedWorktree(path))) continue
      if (e.isDirectory()) await walk(path, join(dst, e.name), false)
      else if (e.isFile()) {
        await copyFile(path, join(dst, e.name))
        ctx.progress(null, `${++files} files`)
      }
    }
  }
  await walk(from, to, true)
}

/** Makes a link to the same place. Junctions need no special rights, unlike symbolic links. */
export async function copyLink(from: string, to: string): Promise<void> {
  const target = resolve(dirname(from), await readlink(from))
  const isFile = await stat(target).then((s) => s.isFile(), () => false)
  await symlink(target, to, isFile ? 'file' : 'junction')
}

/** A worktree's .git file names a repo elsewhere, so git in the copy would work on the original. A submodule's need not. */
async function staysInside(gitFile: string, copiedTo: string, root: string): Promise<boolean> {
  const target = /^gitdir:\s*(.+)$/m.exec(await readFile(gitFile, 'utf8'))?.[1]?.trim()
  return target !== undefined && isInside(resolve(copiedTo, target), root)
}
