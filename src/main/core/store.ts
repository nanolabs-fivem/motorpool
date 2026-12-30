import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import { isErrno } from './errors'
import { renameRetry, writeAtomic } from './fsx'

const VERSION = 1

/** One validated JSON file. Updates are serialised; readers get the last committed value. */
export class JsonFile<T> {
  private value: T
  private queue: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly path: string,
    initial: T
  ) {
    this.value = initial
  }

  static async open<T>(path: string, schema: z.ZodType<T>, fallback: T, onNotice: (text: string) => void): Promise<JsonFile<T>> {
    await mkdir(dirname(path), { recursive: true })
    const envelope = z.object({ version: z.literal(VERSION), data: schema })
    const read = async (file: string): Promise<{ found: boolean; data?: T }> => {
      let text: string
      try {
        text = await readFile(file, 'utf8')
      } catch (e) {
        if (isErrno(e, 'ENOENT')) return { found: false }
        throw e
      }
      try {
        return { found: true, data: envelope.parse(JSON.parse(text)).data as T }
      } catch {
        return { found: true }
      }
    }

    const main = await read(path)
    if (main.data !== undefined) return new JsonFile(path, main.data)
    const backup = await read(`${path}.bak`)
    if (!main.found && !backup.found) return new JsonFile(path, fallback)

    if (main.found) {
      const aside = `${path}.damaged-${Date.now()}`
      await renameRetry(path, aside)
      onNotice(`${path} could not be read and was moved to ${aside}.`)
    }
    if (backup.data !== undefined) {
      onNotice(`Restored the previous version of ${path}. The most recent change may be missing.`)
      const file = new JsonFile(path, backup.data)
      await file.update((v) => v)
      return file
    }
    onNotice(`No usable backup of ${path} was found, so it starts empty.`)
    return new JsonFile(path, fallback)
  }

  get(): T {
    return this.value
  }

  update(change: (current: T) => T): Promise<T> {
    const run = this.queue.then(async () => {
      const next = change(this.value)
      try {
        await copyFile(this.path, `${this.path}.bak`)
      } catch (e) {
        if (!isErrno(e, 'ENOENT')) throw e
      }
      await writeAtomic(this.path, JSON.stringify({ version: VERSION, data: next }, null, 2))
      this.value = next
      return next
    })
    this.queue = run.catch(() => undefined)
    return run
  }
}
