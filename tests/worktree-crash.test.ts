import { existsSync } from 'node:fs'
import { readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { renameRetry } from '../src/main/core/fsx'
import { git, harness } from './helpers/app'
import { branches, harbour, journal, listed, named, put, status, type App } from './helpers/harbour'

describe('after a crash', () => {
  const ID = 'abcd1234'
  const REASON = `motorpool-creating ${ID}`
  /** Puts the disk in the state a crash would leave, then starts Motorpool again. */
  async function restart(x: App, worktree: object, rootDir: string, over: object = {}) {
    await put(join(x.dir, 'app', 'worktrees', ID), { 'motorpool.cfg': 'secret', 'run/main.cfg': '' })
    await writeFile(join(x.dir, 'app', 'creating.json'), JSON.stringify({ version: 1, data: [{ id: ID, rootDir, database: null, worktree, ...over }] }))
    const again = await harness(x.dir)
    return { notices: (await again.h['app.notices'](undefined)).join('\n'), again }
  }
  const expectClosed = async (x: App) => {
    expect(await journal(x)).toEqual([])
    expect(existsSync(join(x.dir, 'app', 'worktrees', ID))).toBe(false)
  }
  const recordOf = async (dir: string) => (await git(dir, 'rev-parse', '--absolute-git-dir')).trim()
  async function half(branch: string, reason = REASON) {
    const x = await harness()
    const d = await harbour(x)
    const before = await listed(d.repo)
    const base = (await git(d.repo, 'rev-parse', 'HEAD')).trim()
    await git(d.repo, 'worktree', 'add', '-q', '--lock', '--reason', reason, '-b', branch, d.made)
    return { x, d, before, base, entry: { repo: join(d.repo, '.git'), gitDir: await recordOf(d.made), isNew: true, branch, base, carried: [] as string[] } }
  }

  it('finishes one that is in the list: only our lock goes', async () => {
    const x = await harness()
    const d = await harbour(x)
    await d.make('two', 'main')
    const { id } = await named(x, 'Ferry')
    await git(d.repo, 'worktree', 'lock', '--reason', `motorpool-creating ${id}`, d.made)
    const entry = { repo: join(d.repo, '.git'), gitDir: await recordOf(d.made), isNew: true, branch: 'two', base: (await git(d.repo, 'rev-parse', 'HEAD')).trim(), carried: [] }
    const { notices, again } = await restart(x, entry, d.made, { id })
    expect(notices).toBe('')
    expect(await listed(d.repo)).not.toContain('locked')
    expect(await named(again, 'Ferry')).toMatchObject({ problems: [], branch: 'two' })
    expect(await journal(x)).toEqual([])
  })
  it('removes a new one that carries our lock, with its links, record and unused branch', async () => {
    const { x, d, before, entry } = await half('two')
    const link = join(d.made, 'server-data', 'resources', 'manager')
    await symlink(d.outside, link, 'junction')
    const { notices } = await restart(x, { ...entry, carried: [link] }, d.made)
    expect(notices).toContain('was interrupted')
    expect(existsSync(d.made)).toBe(false)
    expect(await readdir(x.bin)).toHaveLength(1)
    expect(await readFile(join(d.outside, 'linked.lua'), 'utf8')).toBe('shared')
    expect(await listed(d.repo)).toBe(before)
    expect(await branches(d.repo)).toEqual(['feat/ferry', 'main'])
    await expectClosed(x)
  })
  it('removes one cut off before git had finished it', async () => {
    const { x, d, before, entry } = await half('two')
    await restart(x, { ...entry, gitDir: null }, d.made)
    expect(existsSync(d.made)).toBe(false)
    expect(await listed(d.repo)).toBe(before)
    expect(await branches(d.repo)).toEqual(['feat/ferry', 'main'])
  })
  it('keeps a branch somebody has committed to', async () => {
    const { x, d, entry } = await half('two')
    await git(d.made, 'commit', '-q', '--allow-empty', '-m', 'work')
    await restart(x, entry, d.made)
    expect(await branches(d.repo)).toContain('two')
    expect(existsSync(d.made)).toBe(false)
    await expectClosed(x)
  })
  it.each([['another lock', 'mine, do not touch'], ['the lock of another job', 'motorpool-creating other']])('touches nothing in a new one with %s', async (_what, reason) => {
    const { x, d, entry } = await half('two', reason)
    const before = await listed(d.repo)
    const { notices } = await restart(x, entry, d.made)
    expect(notices).toContain('left as it is')
    expect(await listed(d.repo)).toBe(before)
    expect(await status(d.made)).toBe('')
    await expectClosed(x)
  })
  it('leaves a branch made under the name of ours after ours was renamed', async () => {
    const { x, d, base, entry } = await half('two')
    await git(d.made, 'branch', '-m', 'two', 'renamed')
    await git(d.repo, 'branch', 'two', base)
    const { notices } = await restart(x, entry, d.made)
    expect(notices).toContain('Branch two was left')
    expect(await branches(d.repo)).toEqual(['feat/ferry', 'main', 'renamed', 'two'])
    expect(existsSync(d.made)).toBe(false)
    await expectClosed(x)
  })
  it.each(['a link', 'another worktree'])('removes nothing carried when the existing worktree is now %s', async (kind) => {
    const x = await harness()
    const d = await harbour(x)
    await renameRetry(d.ferry, join(x.dir, 'moved'))
    if (kind === 'a link') await symlink(join(x.dir, 'moved'), d.ferry, 'junction')
    else await git(d.repo, 'worktree', 'add', '-q', '-f', '--detach', join(x.dir, 'second')).then(async () => {
      await renameRetry(join(x.dir, 'second'), d.ferry)
      await writeFile(join(d.repo, '.git', 'worktrees', 'second', 'gitdir'), `${join(d.ferry, '.git')}\n`)
    })
    const path = join(d.ferry, 'server-data', 'resources', 'manager')
    await put(path, { 'mine.lua': 'mine' })
    const { notices } = await restart(x, { repo: join(d.repo, '.git'), gitDir: join(d.repo, '.git', 'worktrees', 'ferry'), isNew: false, branch: null, base: null, carried: [path] }, d.ferry)
    expect(notices).toContain(`${path} was left`)
    expect(await readFile(join(path, 'mine.lua'), 'utf8')).toBe('mine')
    await expectClosed(x)
  })
  it('touches nothing in another folder that took the place of the one we locked', async () => {
    const { x, d, entry } = await half('two')
    await renameRetry(d.made, join(x.dir, 'moved'))
    await put(d.made, { 'mine.txt': 'x' })
    const { notices } = await restart(x, { ...entry, carried: [join(d.made, 'mine.txt')] }, d.made)
    expect(notices).toContain('left as it is')
    expect(existsSync(join(d.made, 'mine.txt'))).toBe(true)
    await expectClosed(x)
  })
  it('does not reach through a link that has replaced a folder above what was carried', async () => {
    const x = await harness()
    const d = await harbour(x)
    const resources = join(d.ferry, 'server-data', 'resources')
    await rm(resources, { recursive: true })
    await put(d.outside, { 'manager/keep.lua': 'theirs' })
    await symlink(d.outside, resources, 'junction')
    const carried = [join(resources, 'manager')]
    const { notices } = await restart(x, { repo: join(d.repo, '.git'), gitDir: join(d.repo, '.git', 'worktrees', 'ferry'), isNew: false, branch: null, base: null, carried }, d.ferry)
    expect(await readFile(join(d.outside, 'manager', 'keep.lua'), 'utf8')).toBe('theirs')
    expect(notices).toContain(`${carried[0]} was left`)
    await expectClosed(x)
  })
  it('touches nothing in a folder git does not list', async () => {
    const x = await harness()
    const d = await harbour(x)
    await put(d.made, { 'mine.txt': 'x' })
    const { notices } = await restart(x, { repo: join(d.repo, '.git'), gitDir: null, isNew: true, branch: null, base: null, carried: [] }, d.made)
    expect(notices).toContain('left as it is')
    expect(existsSync(join(d.made, 'mine.txt'))).toBe(true)
    await expectClosed(x)
  })
  it('leaves a branch when no worktree of ours proves that git made it for us', async () => {
    const x = await harness()
    const d = await harbour(x)
    await git(d.repo, 'branch', 'two')
    const base = (await git(d.repo, 'rev-parse', 'HEAD')).trim()
    const { notices } = await restart(x, { repo: join(d.repo, '.git'), gitDir: null, isNew: true, branch: 'two', base, carried: [] }, d.made)
    expect(notices).toContain('Branch two was left')
    expect(await branches(d.repo)).toContain('two')
    await expectClosed(x)
  })
  it('never removes an existing worktree, only what was carried into it', async () => {
    const x = await harness()
    const d = await harbour(x)
    const before = await listed(d.repo)
    const resources = join(d.ferry, 'server-data', 'resources')
    await put(resources, { 'manager/a.lua': '', 'new.lua': 'work' })
    const carried = [join(resources, 'manager'), d.ferry, d.data]
    const { notices } = await restart(x, { repo: join(d.repo, '.git'), gitDir: join(d.repo, '.git', 'worktrees', 'ferry'), isNew: false, branch: null, base: null, carried }, d.ferry)
    expect(notices).toContain('left alone')
    expect(existsSync(join(resources, 'manager'))).toBe(false)
    expect(await readFile(join(resources, 'new.lua'), 'utf8')).toBe('work')
    expect(existsSync(d.data)).toBe(true)
    expect(await listed(d.repo)).toBe(before)
    expect(await readdir(x.bin)).toEqual([])
    await expectClosed(x)
  })
  it('reads servers and journals written before worktrees existed', async () => {
    const x = await harness()
    await x.create({})
    const path = join(x.dir, 'app', 'servers.json')
    const old = JSON.parse(await readFile(path, 'utf8'))
    for (const s of old.data) delete s.worktree
    await writeFile(path, JSON.stringify(old))
    await writeFile(join(x.dir, 'app', 'creating.json'), JSON.stringify({ version: 1, data: [{ id: 'old', rootDir: join(x.serversDir, 'half'), database: null }] }))
    const again = await harness(x.dir)
    expect(await named(again, 'Gig')).toMatchObject({ worktree: null, branch: null, problems: ['No licence key is set in its config.'] })
    expect(await journal(x)).toEqual([])
  })
})
