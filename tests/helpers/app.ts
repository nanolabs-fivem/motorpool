import { spawn } from 'node:child_process'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { CreateRequest, Job } from '@shared/domain'
import { createApp, type AppDeps } from '../../src/main/core/app'
import { renameRetry } from '../../src/main/core/fsx'
import { isListening } from '../../src/main/core/ports'
import { Snapshot, type Proc, type ProcessTable } from '../../src/main/core/processes'
import { runTool } from '../../src/main/core/run'
import { tmp } from './tmp'

export const cipher = { encrypt: (s: string) => Buffer.from(s).toString('base64'), decrypt: (s: string) => Buffer.from(s, 'base64').toString() }

/** Runs the stand-in FXServer with the arguments and working folder the real one would get. */
export const fakeFx: AppDeps['command'] = (real) => ({ ...real, exe: process.execPath, args: [resolve('tests/helpers/fake-fxserver.cjs'), ...real.args] })

export async function harness(existing?: string, over: Partial<AppDeps> = {}) {
  const dir = existing ?? (await tmp())
  const bin = join(dir, 'bin')
  await mkdir(bin, { recursive: true })
  const procs: Proc[] = []
  const table: ProcessTable = { snapshot: async () => new Snapshot([...procs]), killTree: async () => true }
  const settings = { serversDir: join(dir, 'servers'), artifactsDir: join(dir, 'artifacts'), backupsDir: join(dir, 'backups') }
  await mkdir(join(settings.artifactsDir, '38435', 'citizen'), { recursive: true })
  await writeFile(join(settings.artifactsDir, '38435', 'FXServer.exe'), 'x')
  const base = await baseZip()
  const app = await createApp({
    appDir: join(dir, 'app'), homeDir: dir, cipher, table,
    trash: async (path) => renameRetry(path, join(bin, String((await readdir(bin)).length))),
    emit: () => {},
    agentProgram: null,
    fetch: (async () => new Response(new Uint8Array(base))) as typeof fetch,
    ...over
  })
  await app.handlers['settings.update'](settings)
  const create = async (over: Partial<CreateRequest>): Promise<Job> => {
    const { jobId } = await app.handlers['servers.create']({ name: 'Gig', client: '', folder: 'gig', source: { type: 'blank' }, build: '38435', port: 30200, licenseKeyId: null, database: 'none', ...over })
    return app.jobs.wait(jobId)
  }
  return { dir, bin, procs, app, h: app.handlers, create, ...settings }
}

let zipped: Promise<Buffer> | undefined
const baseZip = () => (zipped ??= (async () => {
  const { mkdtemp, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'motorpool-zip-'))
  await mkdir(join(dir, 'in', 'cfx-server-data-master', 'resources', '[system]'), { recursive: true })
  await writeFile(join(dir, 'in', 'cfx-server-data-master', 'resources', '[system]', 'a.lua'), 'x')
  await runTool('C:\\Windows\\System32\\tar.exe', ['-a', '-cf', join(dir, 'o.zip'), '-C', join(dir, 'in'), '.'])
  return readFile(join(dir, 'o.zip'))
})())

export const git = (cwd: string, ...args: string[]) => runTool('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args])

export const MARIADB = 'C:\\Program Files\\MariaDB 13.1\\bin'
/** A private MariaDB in a temp folder. The machine's real one is never contacted. */
export async function mariadb(port: number) {
  const dir = join(await tmp(), 'data')
  await runTool(join(MARIADB, 'mariadb-install-db.exe'), [`--datadir=${dir}`, '--password=test-root'])
  const child = spawn(join(MARIADB, 'mariadbd.exe'), ['--no-defaults', `--datadir=${dir}`, `--port=${port}`, '--bind-address=127.0.0.1', '--console'], { stdio: 'ignore', windowsHide: true })
  for (let i = 0; i < 100 && !(await isListening(port)); i++) await new Promise((r) => setTimeout(r, 200))
  return () => new Promise<void>((done) => {
    child.once('exit', () => done())
    child.kill()
  })
}
