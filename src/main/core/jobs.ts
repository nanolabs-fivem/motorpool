import type { Job, JobKind, JobStep } from '@shared/domain'
import { AppError, messageOf } from './errors'
import { newId } from './fsx'

export interface StepContext {
  signal: AbortSignal
  progress(fraction: number | null, detail?: string): void
}
export interface Step {
  title: string
  run(ctx: StepContext): Promise<void>
  /** True when a finished step stays even if a later one fails, like a downloaded build. */
  keep?: boolean
  /** True when the job is done once this step is, so a cancel that comes too late undoes nothing. */
  commits?: boolean
  /** Must be safe to call when `run` failed part-way. */
  undo?(): Promise<void>
}
export interface JobSpec {
  kind: JobKind
  title: string
  /** Jobs sharing a lock cannot run together. */
  lock: string
  steps: Step[]
  resultId: string | null
}

/** Runs ordered steps. On failure or cancel, undoes them in reverse, including the one that failed. */
export class Jobs {
  private readonly jobs = new Map<string, Job>()
  private readonly running = new Map<string, { lock: string; abort: AbortController; done: Promise<void> }>()
  private closing = false

  constructor(
    private readonly emit: (job: Job) => void,
    private readonly now: () => number = Date.now
  ) {}

  list(): Job[] {
    return [...this.jobs.values()]
  }
  get busy(): boolean {
    return this.running.size > 0
  }
  isLocked(lock: string): boolean {
    return [...this.running.values()].some((r) => r.lock === lock)
  }

  start(spec: JobSpec): string {
    if (this.closing) throw new AppError('closing', 'Motorpool is closing.')
    if (this.isLocked(spec.lock)) throw new AppError('busy', 'Something is already in progress there. Wait for it to finish.')
    const job: Job = {
      id: newId(),
      kind: spec.kind,
      title: spec.title,
      status: 'running',
      steps: spec.steps.map((s) => ({ title: s.title, status: 'pending' })),
      progress: null,
      detail: null,
      error: null,
      clean: true,
      startedAt: this.now(),
      finishedAt: null,
      resultId: null
    }
    this.jobs.set(job.id, job)
    const abort = new AbortController()
    const done = this.execute(job.id, spec, abort.signal).finally(() => {
      this.running.delete(job.id)
      this.trim()
    })
    this.running.set(job.id, { lock: spec.lock, abort, done })
    this.emit(job)
    return job.id
  }

  cancel(id: string): void {
    this.running.get(id)?.abort.abort()
  }

  async wait(id: string): Promise<Job> {
    await this.running.get(id)?.done
    return this.jobs.get(id)!
  }

  /** Also refuses new jobs, until `allowStarts`. */
  async cancelAll(): Promise<void> {
    this.closing = true
    const all = [...this.running.values()]
    for (const r of all) r.abort.abort()
    await Promise.all(all.map((r) => r.done))
  }

  allowStarts(): void {
    this.closing = false
  }

  private patch(id: string, change: Partial<Job>): void {
    const next = { ...this.jobs.get(id)!, ...change }
    this.jobs.set(id, next)
    this.emit(next)
  }
  private mark(id: string, index: number, status: JobStep['status']): void {
    const steps = this.jobs.get(id)!.steps.map((s, i) => (i === index ? { ...s, status } : s))
    this.patch(id, { steps, progress: null, detail: null })
  }

  private async execute(id: string, spec: JobSpec, signal: AbortSignal): Promise<void> {
    await Promise.resolve()
    let lastEmit = 0
    for (const [i, step] of spec.steps.entries()) {
      this.mark(id, i, 'running')
      try {
        signal.throwIfAborted()
        await step.run({
          signal,
          progress: (fraction, detail) => {
            const t = this.now()
            if (t - lastEmit < 100 && fraction !== 1) return
            lastEmit = t
            this.patch(id, { progress: fraction, detail: detail ?? null })
          }
        })
        if (!step.commits) signal.throwIfAborted()
        this.mark(id, i, 'done')
      } catch (e) {
        const cancelled = signal.aborted
        this.mark(id, i, 'failed')
        const leftovers = await this.undo(id, spec, i)
        const message = [cancelled ? null : messageOf(e), ...leftovers].filter(Boolean).join('\n')
        this.patch(id, { status: cancelled ? 'cancelled' : 'failed', error: message || null, clean: leftovers.length === 0, finishedAt: this.now() })
        return
      }
    }
    this.patch(id, { status: 'done', finishedAt: this.now(), resultId: spec.resultId })
  }

  private async undo(id: string, spec: JobSpec, from: number): Promise<string[]> {
    const leftovers: string[] = []
    for (let i = from; i >= 0; i--) {
      const step = spec.steps[i]!
      if (step.keep && i !== from) continue
      try {
        await step.undo?.()
        // Creating undoes everything by removing the folder. A torn-down folder stays in the Recycle Bin.
        if (i !== from && (step.undo || spec.kind === 'create')) this.mark(id, i, 'undone')
      } catch (e) {
        leftovers.push(`Could not undo "${step.title}": ${messageOf(e)}`)
      }
    }
    return leftovers
  }

  private trim(): void {
    const finished = [...this.jobs.values()].filter((j) => j.status !== 'running')
    for (const job of finished.slice(0, Math.max(0, finished.length - 20))) this.jobs.delete(job.id)
  }
}
