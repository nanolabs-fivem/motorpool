import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'
import type { CreateRequest, ServerView, Source, TeardownOptions } from '@shared/domain'
import { git, type harness } from './app'

export type App = Awaited<ReturnType<typeof harness>>
export type Checkout = Extract<Source, { type: 'worktree' }>['checkout']
export const KEEP: TeardownOptions = { deleteFiles: false, dropDatabase: false, backupDatabase: false }
export const FILES = { ...KEEP, deleteFiles: true }
export const LIVE = 'mysql://root:pw@localhost/live'

export async function put(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true })
    await writeFile(join(dir, name), text)
  }
}

/** The repo sits below the server's root, its data folder below that, and secrets are not in git. */
export async function harbour(x: App, connection = LIVE) {
  const root = join(x.dir, 'harbour')
  const repo = join(root, 'harbour-server')
  const data = join(repo, 'server-data')
  await put(data, {
    'server.cfg': 'exec ./configs/networking.cfg\nexec ./configs/secrets.cfg\nset from_branch main\n',
    'configs/networking.cfg': 'endpoint_add_tcp "0.0.0.0:30120"\nendpoint_add_udp "0.0.0.0:30120"\n',
    'configs/secrets.cfg': `sv_licenseKey cfxk_parent1234\nset mysql_connection_string "${connection}"\nset harbour_phone abc\n`,
    'resources/[a]/core/fxmanifest.lua': '',
    'resources/[a]/core/node_modules/m/index.js': '',
    'resources/[off]/keep/fxmanifest.lua': '',
    'resources/[off]/[mcp]/bridge/fxmanifest.lua': 'bridge',
    'resources/manager/a.lua': 'manager'
  })
  const outside = join(x.dir, 'mcp')
  await put(outside, { 'linked.lua': 'shared' })
  await symlink(outside, join(data, 'resources', '[off]', '[mcp]', 'link'), 'junction')
  await writeFile(join(repo, '.gitignore'), '/server-data/configs/secrets.cfg\nnode_modules/\n/server-data/resources/\\[off\\]/\\[mcp\\]/\n/server-data/resources/manager/\n')
  await git(repo, 'init', '-q', '-b', 'main')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'x')
  const parent = await x.h['servers.adopt']({
    name: 'Harbour', client: 'Harbour', rootDir: root, port: 30120,
    launch: { type: 'fxserver', build: '38435', dataDir: data, cfg: 'server.cfg', onesync: true, extraArgs: ['+set', 'mysql_connection_string', connection, '+set', 'keep', 'me'] }
  })
  /** A worktree some other tool made, inside the parent's own folder. */
  const ferry = join(repo, '.claude', 'worktrees', 'ferry')
  await git(repo, 'worktree', 'add', '-q', '-b', 'feat/ferry', ferry)
  const from = (checkout: Checkout, over: Partial<CreateRequest> = {}, carry: string[] = []) =>
    x.create({ name: 'Ferry', folder: 'ferry', port: 30200, source: { type: 'worktree', parentId: parent.id, checkout, carry }, ...over })
  const pick = (over: Partial<CreateRequest> = {}, carry: string[] = []) => from({ type: 'existing', path: ferry }, over, carry)
  const make = (branch: string, start: string | null, over: Partial<CreateRequest> = {}, carry: string[] = []) => from({ type: 'new', branch, from: start }, over, carry)
  return { root, repo, data, outside, parent, ferry, from, pick, make, made: join(x.serversDir, 'ferry') }
}
export const named = async (x: App, name: string): Promise<ServerView> => (await x.h['servers.list'](undefined)).find((s) => s.name === name)!
export const branches = async (repo: string) => (await git(repo, 'branch', '--format=%(refname:short)')).split('\n').filter(Boolean)
export const listed = (repo: string) => git(repo, 'worktree', 'list', '--porcelain')
export const status = (dir: string) => git(dir, 'status', '--porcelain', '--untracked-files=all')
export const journal = async (x: App) => JSON.parse(await readFile(join(x.dir, 'app', 'creating.json'), 'utf8')).data as unknown[]
export const tearDown = async (x: App, id: string, options: TeardownOptions, typedName: string | null = null) => {
  const plan = await x.h['servers.planTeardown']({ id, options })
  return x.app.jobs.wait((await x.h['servers.teardown']({ planId: plan.id, typedName })).jobId)
}
/** Nothing of a failed or interrupted creation may remain. */
export async function expectNoTrace(x: App, repo: string, before: string) {
  expect(await listed(repo)).toBe(before)
  expect(await x.h['servers.list'](undefined)).toHaveLength(1)
  expect(existsSync(join(x.serversDir, 'ferry'))).toBe(false)
  expect(await readdir(join(x.dir, 'app', 'worktrees')).catch(() => [])).toEqual([])
  expect(await journal(x)).toEqual([])
}
