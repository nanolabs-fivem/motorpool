import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { dirname, join } from 'node:path'
import { AppError } from './errors'

const TASKKILL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')

/** Resolves once the program has started. It keeps running when Motorpool closes. */
export function startProgram(exe: string, args: string[]): Promise<void> {
  return new Promise((started, failed) => {
    // Not started in the server's folder, or in ours: Windows locks the folder a program was started in.
    const child = spawn(exe, args, { cwd: dirname(exe), detached: true, stdio: 'ignore' })
    child.once('spawn', started).once('error', failed)
    child.unref()
  })
}

export interface RunOptions {
  cwd?: string
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  /** File fed to stdin. */
  stdinFile?: string
  /** Also sees stderr as it arrives, for progress. */
  onStderr?: (text: string) => void
}
/** Runs a short-lived tool without a shell and returns stdout. Failure carries the tail of stderr. */
export function runTool(exe: string, args: string[], options: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(options.signal.reason)
    const child = spawn(exe, args, { cwd: options.cwd, env: options.env ?? process.env, windowsHide: true })
    // git and others work through child processes, which would outlive a plain kill and keep writing.
    const abort = (): void => {
      if (child.pid === undefined) return
      spawn(TASKKILL, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
    }
    options.signal?.addEventListener('abort', abort, { once: true })
    let out = ''
    let err = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr.on('data', (d: Buffer) => {
      err = (err + d.toString()).slice(-4000)
      options.onStderr?.(d.toString())
    })
    child.stdin.on('error', () => undefined)
    if (options.stdinFile) createReadStream(options.stdinFile).on('error', (e) => child.stdin.destroy(e)).pipe(child.stdin)
    else child.stdin.end()
    child.on('error', (e) =>
      reject('code' in e && e.code === 'ENOENT' ? new AppError('tool-missing', `Could not find ${exe}.`) : e)
    )
    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', abort)
      if (options.signal?.aborted) return reject(options.signal.reason)
      code === 0 ? resolve(out) : reject(new AppError('tool-failed', err.trim() || `${exe} stopped with code ${code}.`))
    })
  })
}
