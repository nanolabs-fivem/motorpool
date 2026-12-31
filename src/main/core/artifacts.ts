import { createWriteStream } from 'node:fs'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Build, type ArtifactCatalog, type InstalledArtifact } from '@shared/domain'
import { FEED_URL, HISTORY_URL, ISSUES_URL, issuesOf, mergeCatalog, parseFeed, parseHistory, parseIssues, type CatalogEntry, type KnownIssue } from './catalog'
import { AppError, isErrno, messageOf } from './errors'
import { exists, folderSize, newId, renameRetry } from './fsx'
import type { Jobs, Step } from './jobs'
import { request } from './net'
import { runTool } from './run'

const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
const STALL_MS = 60_000
/** Includes retries. The build list waits for this, so it is short. */
const ISSUES_MS = 8_000
const mb = (n: number): string => `${Math.round(n / 1_048_576)} MB`

export interface ArtifactDeps {
  dir: () => string
  jobs: Jobs
  usedBy: (build: string) => { id: string; name: string }[]
  /** Whether any process is running from inside this folder. */
  isRunningFrom: (dir: string) => Promise<boolean>
  changed: () => void
  fetch?: typeof fetch
}

export class ArtifactService {
  private entries: CatalogEntry[] = []
  private fetchedAt: number | null = null
  private warning: string | null = null
  private issues: KnownIssue[] = []
  private issuesWarning: string | null = null
  private refreshing: Promise<void> | null = null
  private readonly sizes = new Map<string, number>()
  private readonly fetch: typeof fetch

  constructor(private readonly deps: ArtifactDeps) {
    this.fetch = deps.fetch ?? fetch
  }

  pathOf(build: string): string {
    return join(this.deps.dir(), Build.parse(build))
  }
  exeOf(build: string): string {
    return join(this.pathOf(build), 'FXServer.exe')
  }
  isInstalled(build: string): Promise<boolean> {
    return exists(this.exeOf(build))
  }

  async catalog(refresh: boolean): Promise<ArtifactCatalog> {
    if (refresh || this.fetchedAt === null) await (this.refreshing ??= this.refresh().finally(() => (this.refreshing = null)))
    return {
      installed: await this.installed(),
      available: this.entries.map(({ url: _url, ...entry }) => ({ ...entry, issues: issuesOf(entry.build, this.issues) })),
      fetchedAt: this.fetchedAt,
      warning: this.warning,
      issuesWarning: this.issuesWarning
    }
  }

  private async refresh(): Promise<void> {
    const get = (url: string): Promise<Response> => request(this.fetch, url, { timeoutMs: 15_000 })
    const [feed, history, issues] = await Promise.allSettled([
      get(FEED_URL).then((r) => r.json()).then(parseFeed),
      get(HISTORY_URL).then((r) => r.text()).then(parseHistory),
      request(this.fetch, ISSUES_URL, { signal: AbortSignal.timeout(ISSUES_MS) }).then((r) => r.json()).then(parseIssues)
    ])
    // After a failed check, the issues from the last good one stay.
    if (issues.status === 'fulfilled') this.issues = issues.value
    this.issuesWarning = issues.status === 'rejected' ? 'Could not check for reported issues, so some may be missing.' : null
    if (feed.status === 'rejected' && history.status === 'rejected') {
      this.warning = `Could not load the build list: ${messageOf(feed.reason)}`
      return
    }
    this.entries = mergeCatalog(feed.status === 'fulfilled' ? feed.value : null, history.status === 'fulfilled' ? history.value : [])
    this.fetchedAt = Date.now()
    this.warning =
      feed.status === 'rejected'
        ? 'Could not tell which build is recommended. Showing past builds only.'
        : history.status === 'rejected'
          ? 'Could not load past builds. Showing current ones only.'
          : null
  }

  async installed(): Promise<InstalledArtifact[]> {
    let names: string[]
    try {
      names = (await readdir(this.deps.dir(), { withFileTypes: true })).filter((e) => e.isDirectory() && Build.safeParse(e.name).success).map((e) => e.name)
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return []
      throw e
    }
    const found = await Promise.all(
      names.map(async (build): Promise<InstalledArtifact | null> => {
        if (!(await this.isInstalled(build))) return null
        const path = this.pathOf(build)
        if (!this.sizes.has(path)) {
          this.sizes.set(path, await folderSize(path).catch(() => 0))
        }
        return {
          build,
          path,
          sizeBytes: this.sizes.get(path) || null,
          installedAt: (await stat(path)).birthtimeMs,
          usedBy: this.deps.usedBy(build),
          running: await this.deps.isRunningFrom(path),
          issues: issuesOf(build, this.issues)
        }
      })
    )
    return found.filter((a) => a !== null).sort((a, b) => Number(b.build) - Number(a.build))
  }

  async install(build: string): Promise<string> {
    if (await this.isInstalled(build)) throw new AppError('installed', `Build ${build} is already installed.`)
    return this.deps.jobs.start({ kind: 'artifact', title: `Install build ${build}`, lock: `artifact:${build}`, steps: this.installSteps(build), resultId: build })
  }

  /** Also used by the provisioner when a new server needs a build that is not here yet. */
  installSteps(build: string): Step[] {
    const target = this.pathOf(build)
    const staging = join(this.deps.dir(), `.staging-${newId()}`)
    const unpacked = join(staging, 'unpacked')
    let archive = ''
    const cleanUp = (): Promise<void> => rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    return [
      {
        title: `Download build ${build}`,
        keep: true,
        run: async ({ signal, progress }) => {
          if (!this.entries.some((e) => e.build === build)) await this.catalog(true)
          const entry = this.entries.find((e) => e.build === build)
          if (!entry) throw new AppError('unknown-build', `Build ${build} is not in the list of downloadable builds.`)
          await mkdir(unpacked, { recursive: true })
          archive = join(staging, entry.url.endsWith('.7z') ? 'server.7z' : 'server.zip')
          await this.download(entry.url, archive, signal, progress)
        },
        undo: cleanUp
      },
      {
        title: 'Unpack and check',
        keep: true,
        run: async ({ signal, progress }) => {
          progress(null)
          await runTool(TAR, ['-xf', archive, '-C', unpacked], { signal })
          for (const needed of ['FXServer.exe', 'citizen'])
            if (!(await exists(join(unpacked, needed)))) throw new AppError('bad-artifact', `The download is incomplete: ${needed} is missing.`)
          if (await exists(target)) {
            if (await this.isInstalled(build)) throw new AppError('installed', `Build ${build} was installed by something else in the meantime.`)
            throw new AppError('occupied', `${target} exists but is not a complete build. Move it out of the way and try again.`)
          }
          await renameRetry(unpacked, target)
          await cleanUp()
          this.deps.changed()
        },
        undo: cleanUp
      }
    ]
  }

  private async download(url: string, to: string, signal: AbortSignal, progress: (f: number | null, d?: string) => void): Promise<void> {
    const stall = new AbortController()
    let timer = setTimeout(() => stall.abort(), STALL_MS)
    try {
      const res = await request(this.fetch, url, { signal: AbortSignal.any([signal, stall.signal]) })
      if (!res.body) throw new AppError('download', 'The download server sent nothing.')
      const total = Number(res.headers.get('content-length')) || null
      let received = 0
      const meter = new Transform({
        transform: (chunk: Buffer, _enc, next) => {
          clearTimeout(timer)
          timer = setTimeout(() => stall.abort(), STALL_MS)
          received += chunk.length
          progress(total && received / total, total ? `${mb(received)} of ${mb(total)}` : mb(received))
          next(null, chunk)
        }
      })
      await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), meter, createWriteStream(to), { signal: AbortSignal.any([signal, stall.signal]) })
      if (total !== null && received !== total) throw new AppError('download', 'The download ended early. Try again.')
    } catch (e) {
      if (stall.signal.aborted && !signal.aborted) throw new AppError('download', 'The download stalled for a minute, so it was stopped. Try again.')
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  async remove(build: string): Promise<void> {
    const path = this.pathOf(build)
    const users = this.deps.usedBy(build)
    if (users.length) throw new AppError('in-use', `Build ${build} is used by ${users.map((u) => u.name).join(', ')}.`)
    if (this.deps.jobs.isLocked(`artifact:${build}`)) throw new AppError('busy', `Build ${build} is still being installed.`)
    if (!(await this.isInstalled(build))) throw new AppError('not-installed', `Build ${build} is not installed.`)
    if (await this.deps.isRunningFrom(path)) throw new AppError('in-use', `Something is running from build ${build}. Stop it first.`)
    // Renaming first means a locked file fails here, before anything is lost.
    const doomed = join(this.deps.dir(), `.staging-${newId()}`)
    try {
      await renameRetry(path, doomed)
    } catch {
      throw new AppError('in-use', `Windows would not release build ${build}. Close whatever is using it and try again.`)
    }
    this.sizes.delete(path)
    this.deps.changed()
    await rm(doomed, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }

  /** Leftovers from a crash or power cut. Called once at startup, before any job can run. */
  async sweep(): Promise<void> {
    const names = await readdir(this.deps.dir()).catch(() => [])
    for (const name of names) if (/^\.staging-[0-9a-f]{16}$/.test(name)) await rm(join(this.deps.dir(), name), { recursive: true, force: true }).catch(() => undefined)
  }
}
