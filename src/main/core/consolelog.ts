import { appendFile, copyFile, mkdir, rm, stat, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import { type ConsoleLine, Id } from '@shared/domain'
import { isErrno, messageOf } from './errors'

const MAX_BYTES = 10 * 1024 * 1024

export const logDirOf = (appDir: string): string => join(appDir, 'logs')
export const logOf = (appDir: string, id: string): string => join(logDirOf(appDir), `${Id.parse(id)}.log`)
const previousOf = (appDir: string, id: string): string => join(logDirOf(appDir), `${Id.parse(id)}.previous.log`)

/** Keeps what each server printed, across starts. It never gets in a server's way: a failure is only reported. */
export class ConsoleLogs {
  private readonly queues = new Map<string, Promise<void>>()
  private readonly reported = new Set<string>()

  constructor(
    private readonly appDir: string,
    private readonly onFailure: (id: string, text: string) => void,
    private readonly maxBytes = MAX_BYTES
  ) {}

  /** A new run may report a failure again. */
  started(id: string): void {
    this.reported.delete(id)
  }

  append(id: string, lines: ConsoleLine[]): void {
    // Typed commands may hold secrets, and Motorpool's own notes are not output.
    const printed = lines.filter((l) => l.stream === 'out' || l.stream === 'err')
    if (!printed.length) return
    const text = printed.map((l) => `${l.text}\n`).join('')
    void this.inOrder(id, () => this.write(id, text)).catch((e: unknown) => {
      if (this.reported.has(id)) return
      this.reported.add(id)
      this.onFailure(id, `Its console log could not be written: ${messageOf(e)}`)
    })
  }

  /** Returns the files that could not be deleted, for example because another program holds them open. */
  async remove(id: string): Promise<string[]> {
    const left: string[] = []
    await this.inOrder(id, async () => {
      for (const path of [logOf(this.appDir, id), previousOf(this.appDir, id)]) await rm(path, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => left.push(path))
    })
    return left
  }

  async settled(): Promise<void> {
    await Promise.allSettled(this.queues.values())
  }

  private inOrder(id: string, action: () => Promise<void>): Promise<void> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(action)
    const settled = run.catch(() => undefined)
    this.queues.set(id, settled)
    void settled.then(() => this.queues.get(id) === settled && this.queues.delete(id))
    return run
  }

  private async write(id: string, text: string): Promise<void> {
    const path = logOf(this.appDir, id)
    await mkdir(logDirOf(this.appDir), { recursive: true })
    const size = await stat(path).then(
      (s) => s.size,
      (e: unknown) => {
        if (isErrno(e, 'ENOENT')) return 0
        throw e
      }
    )
    if (size > 0 && size + Buffer.byteLength(text) > this.maxBytes) {
      // Copied, not renamed: a reader that holds it open can block a rename.
      await copyFile(path, previousOf(this.appDir, id))
      await truncate(path)
    }
    await appendFile(path, text, 'utf8')
  }
}
