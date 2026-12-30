import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ServerView } from '@shared/domain'
import { renameRetry } from '../src/main/core/fsx'
import { unlockWorktree } from '../src/main/core/git'
import { fakeFx, git, harness } from './helpers/app'
import { branches, harbour, expectNoTrace, FILES, journal, KEEP, listed, LIVE, named, put, status, tearDown, type App } from './helpers/harbour'
import { tmp } from './helpers/tmp'

vi.mock(import('../src/main/core/git'), async (original) => {
  const real = await original()
  return { ...real, unlockWorktree: vi.fn(real.unlockWorktree) }
})

describe('an existing worktree inside its parent', () => {
  it('runs beside the parent with its own port and key, changes no tracked file, and tears down on its own', async () => {
    const x = await harness(undefined, { command: fakeFx })
    const d = await harbour(x)
    const exclude = join(d.repo, '.git', 'info', 'exclude')
    const [port, parentPort] = [30117, 30119]
    await writeFile(join(d.data, 'configs', 'networking.cfg'), `endpoint_add_tcp "0.0.0.0:${parentPort}"\nsv_licenseKey cfxk_tracked1\n`)
    await git(d.repo, 'commit', '-qam', 'port and a tracked key')
    await git(d.ferry, 'reset', '-q', '--hard', 'main')
    const [before, excludeBefore] = [await listed(d.repo), await readFile(exclude, 'utf8').catch(() => null)]
    const [a, b] = [await x.h['keys.add']({ label: 'a', key: 'cfxk_aaaaaaaa' }), await x.h['keys.add']({ label: 'b', key: 'cfxk_bbbbbbbb' })]

    await x.h['servers.start']({ id: d.parent.id })
    expect(await d.pick({ port, licenseKeyId: a.id })).toMatchObject({ status: 'done', error: null })
    const s = await named(x, 'Ferry')
    expect(s).toMatchObject({
      rootDir: d.ferry, origin: 'adopted', port, problems: [], usesDatabase: null, keyEditable: true, branch: 'feat/ferry', trusted: true, portHeldBy: null,
      worktree: { parentId: d.parent.id }, launch: { dataDir: join(d.ferry, 'server-data'), extraArgs: ['+set', 'keep', 'me'] }
    })
    await x.h['servers.setKey']({ id: s.id, keyId: b.id })
    await x.h['servers.start']({ id: s.id })

    const told = async (id: string) => {
      for (;;) {
        const line = (await x.h['servers.console']({ id })).find((l) => l.text.startsWith('state '))
        if (line) return JSON.parse(line.text.slice(6)) as { ports: number[]; convars: Record<string, string>; cwd: string; args: string[] }
        await new Promise((r) => setTimeout(r, 20))
      }
    }
    const [mine, theirs] = [await told(s.id), await told(d.parent.id)]
    expect(theirs).toMatchObject({ ports: [parentPort], convars: { mysql_connection_string: LIVE } })
    expect(mine).toMatchObject({ ports: [port], cwd: join(d.ferry, 'server-data'), convars: { motorpool_id: s.id, sv_licenseKey: 'cfxk_bbbbbbbb', from_branch: 'main', harbour_phone: 'abc', keep: 'me' } })
    expect(JSON.stringify(mine)).not.toContain('live')
    expect(mine.args.join(' ')).not.toMatch(/cfxk_|secrets/)
    expect((await x.h['servers.console']({ id: s.id }))[0]).toMatchObject({ stream: 'app', text: 'Using configs/secrets.cfg from Harbour, because the worktree does not have it.' })

    await x.h['servers.stop']({ id: s.id })
    expect(x.app.supervisor.isDown(d.parent.id)).toBe(false)
    expect(await status(d.ferry)).toBe('')
    expect(await readFile(exclude, 'utf8').catch(() => null)).toBe(excludeBefore)
    await x.h['servers.stop']({ id: d.parent.id })

    expect(await tearDown(x, s.id, KEEP)).toMatchObject({ status: 'done', error: null })
    expect(await listed(d.repo)).toBe(before)
    expect(await status(d.ferry)).toBe('')
    expect(await readdir(join(x.dir, 'app', 'worktrees'))).toEqual([])
    expect(await journal(x)).toEqual([])
  })
  it("reads the parent's ignored config at every start, and refuses to start when it stops being safe", async () => {
    const x = await harness(undefined, { command: fakeFx })
    const d = await harbour(x)
    await d.pick()
    const { id } = await named(x, 'Ferry')
    expect((await named(x, 'Ferry')).problems).toEqual([])
    await writeFile(join(d.data, 'configs', 'secrets.cfg'), `sv_licenseKey cfxk_parent1234\nset other_db "${LIVE}"`)
    expect((await named(x, 'Ferry')).problems.join()).toContain('name Motorpool does not know')
    await expect(x.h['servers.start']({ id })).rejects.toThrow('name Motorpool does not know')
    await rm(join(d.data, 'configs', 'secrets.cfg'))
    expect((await named(x, 'Ferry')).problems).toEqual(['No licence key is set in its config.'])
  })
  it('says so when the folder is no longer its worktree', async () => {
    const x = await harness()
    const d = await harbour(x)
    await d.pick()
    await renameRetry(join(d.ferry, '.git'), join(d.ferry, '.gitx'))
    expect((await named(x, 'Ferry')).problems.join()).toContain('no longer a git worktree of Harbour')
  })
  it("refuses a data folder that is a link to the parent's, and never takes the parent's process for its own", async () => {
    const x = await harness()
    const d = await harbour(x)
    const own = join(d.ferry, 'server-data')
    const swap = async () => {
      await renameRetry(own, `${own}.real`)
      await symlink(d.data, own, 'junction')
    }
    const problem = async () => (await x.h['worktrees.options']({ id: d.parent.id })).worktrees[0]!.problem
    await swap()
    expect(await problem()).toContain('leads outside the worktree')
    await expect(d.pick()).rejects.toThrow('leads outside the worktree')
    await rm(own)
    await renameRetry(`${own}.real`, own)
    await d.pick()
    await swap()
    const { id, problems } = await named(x, 'Ferry')
    expect(problems.join()).toContain('leads outside the worktree')
    await expect(x.h['servers.start']({ id })).rejects.toThrow('leads outside the worktree')
    x.procs.push({ pid: 5, ppid: 0, created: 1, exe: join(x.artifactsDir, '38435', 'FXServer.exe'), cmd: '+exec server.cfg', name: 'FXServer.exe', cwd: d.data })
    await x.app.supervisor.observe()
    expect([await named(x, 'Harbour'), await named(x, 'Ferry')].map((s) => s.run.status)).toEqual(['external', 'stopped'])
  })
  it('refuses a data folder another server also uses', async () => {
    const x = await harness()
    const d = await harbour(x)
    await x.create({ name: 'Alias', folder: 'alias' })
    const alias = join(x.serversDir, 'alias', 'server-data')
    await rm(alias, { recursive: true })
    await symlink(join(d.ferry, 'server-data'), alias, 'junction')
    await expect(d.pick()).rejects.toThrow('Alias uses the same server data folder')
    await rm(alias)
    await d.pick()
    await symlink(join(d.ferry, 'server-data'), alias, 'junction')
    expect((await named(x, 'Ferry')).problems.join()).toContain('Alias uses the same server data folder')
  })
  it('only lets settings change that do not lead away from the worktree', async () => {
    const x = await harness(undefined, { command: fakeFx })
    const d = await harbour(x)
    await d.pick({ port: 30116 })
    const s = await named(x, 'Ferry')
    if (s.launch.type !== 'fxserver') throw new Error('unexpected')
    const update = async (patch: Parameters<App['h']['servers.update']>[0]['patch']) => x.h['servers.update']({ id: s.id, patch })
    await expect(update({ launch: { ...s.launch, dataDir: d.data } })).rejects.toThrow('always runs from its worktree')
    await expect(update({ port: null })).rejects.toThrow('port of its own')
    expect(await update({ launch: { ...s.launch, onesync: false } })).toMatchObject({ launch: { onesync: false } })
    await x.h['servers.start']({ id: s.id })
    await expect(update({ port: 30300 })).rejects.toThrow('Stop it')
    expect(await update({ name: 'Trucks', port: s.port, launch: { ...s.launch, onesync: false } })).toMatchObject({ name: 'Trucks' })
    await x.h['servers.stop']({ id: s.id })
    expect(await update({ port: 30300 })).toMatchObject({ port: 30300 })
  })
})

describe('what can be a worktree server', () => {
  it('lists worktrees with their problems, branches without symbolic refs, and only resource folders to carry', async () => {
    const x = await harness()
    const d = await harbour(x)
    const [gone, bare] = [join(x.dir, 'gone'), join(x.dir, 'bare')]
    await git(d.repo, 'worktree', 'add', '-q', '-b', 'gone', gone)
    await rm(gone, { recursive: true })
    await git(d.repo, 'worktree', 'add', '-q', '--detach', bare)
    await rm(join(bare, 'server-data'), { recursive: true })
    await git(d.repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    await git(d.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    const options = await x.h['worktrees.options']({ id: d.parent.id })
    expect(options).toMatchObject({ repoDir: d.repo, currentBranch: 'main', branches: ['feat/ferry', 'gone', 'main', 'origin/main'] })
    expect(options.carry).toEqual([{ path: 'resources/[off]/[mcp]', links: true }, { path: 'resources/manager', links: false }])
    const found = Object.fromEntries(options.worktrees.map((w) => [w.path, w.problem]))
    expect(found).toEqual({ [d.ferry]: null, [gone]: 'Its folder is missing.', [bare]: 'It has no server-data folder.' })
    await d.pick()
    expect((await x.h['worktrees.options']({ id: d.parent.id })).worktrees.find((w) => w.path === d.ferry)?.problem).toBe('Already in Motorpool as Ferry.')
    expect((await d.pick({ folder: 'again' }).catch((e: Error) => e)) as Error).toMatchObject({ message: expect.stringContaining('Already in Motorpool') })
  })
  it('refuses a worktree of a worktree, a copy of one, a plain folder, and adding one as an ordinary server', async () => {
    const x = await harness()
    const d = await harbour(x)
    const launch = { ...d.parent.launch, dataDir: join(d.ferry, 'server-data') } as ServerView['launch']
    await expect(x.h['servers.adopt']({ name: 'n', client: '', rootDir: d.ferry, launch, port: null })).rejects.toThrow('git worktree of Harbour')
    await d.pick()
    const { id } = await named(x, 'Ferry')
    await expect(Promise.resolve(x.h['worktrees.options']({ id }))).rejects.toMatchObject({ code: 'is-worktree' })
    await expect(x.create({ source: { type: 'copy', serverId: id } })).rejects.toMatchObject({ code: 'is-worktree' })
    await x.create({ name: 'Plain', folder: 'plain' })
    await expect(Promise.resolve(x.h['worktrees.options']({ id: (await named(x, 'Plain')).id }))).rejects.toMatchObject({ code: 'not-git' })
    await expect(d.from({ type: 'existing', path: d.repo })).rejects.toThrow('not a git worktree of Harbour')
  })
  it('a parent keeps running while a worktree is made from it, but a restart is refused before it stops', async () => {
    const x = await harness(undefined, { command: fakeFx })
    const d = await harbour(x)
    await writeFile(join(d.data, 'configs', 'networking.cfg'), 'endpoint_add_tcp "0.0.0.0:30118"\n')
    await x.h['servers.start']({ id: d.parent.id })
    const { jobId } = await x.h['servers.create']({ name: 'T', client: '', folder: 't', build: '38435', port: 30200, licenseKeyId: null, database: 'none', source: { type: 'worktree', parentId: d.parent.id, checkout: { type: 'existing', path: d.ferry }, carry: [] } })
    await expect(x.h['servers.restart']({ id: d.parent.id })).rejects.toThrow('A job is using it')
    expect(x.app.supervisor.isDown(d.parent.id)).toBe(false)
    expect(await x.app.jobs.wait(jobId)).toMatchObject({ status: 'done', error: null })
    await x.h['servers.stop']({ id: d.parent.id })
  })
})

describe('making a new worktree', () => {
  it('makes a branch from another, unlocked and clean, then removes the folder and record but keeps the branch', async () => {
    const x = await harness()
    const d = await harbour(x)
    const before = await listed(d.repo)
    expect(await d.make('feat/flight', 'main')).toMatchObject({ status: 'done', error: null })
    const s = await named(x, 'Ferry')
    expect(s).toMatchObject({ rootDir: d.made, origin: 'created', branch: 'feat/flight', problems: [] })
    expect(await listed(d.repo)).not.toContain('locked')
    expect(await status(d.made)).toBe('')
    await git(d.made, 'commit', '-q', '--allow-empty', '-m', 'work')
    const plan = await x.h['servers.planTeardown']({ id: s.id, options: FILES })
    expect(plan).toMatchObject({ blockers: [], warnings: [], confirmByName: false })
    expect(plan.actions).toContain('Keep branch feat/flight, with 2 commits not pushed')
    expect(await tearDown(x, s.id, FILES)).toMatchObject({ status: 'done', error: null })
    expect(await listed(d.repo)).toBe(before)
    expect(await branches(d.repo)).toContain('feat/flight')
    expect(await readdir(x.bin)).toHaveLength(1)
  })
  it('checks out a local branch as it is, and refuses one in use, a taken name and one that is not there', async () => {
    const x = await harness()
    const d = await harbour(x)
    await git(d.repo, 'branch', 'ready')
    await expect(d.make('feat/ferry', null)).rejects.toThrow('already checked out')
    await expect(d.make('ready', 'main')).rejects.toThrow('already a branch called ready')
    await expect(d.make('nope', null)).rejects.toThrow('no branch called nope')
    await expect(d.make('x', 'nope')).rejects.toThrow('no branch called nope')
    await expect(d.make('a..b', 'main')).rejects.toThrow('cannot be used as a branch name')
    expect(await d.make('ready', null)).toMatchObject({ status: 'done', error: null })
    expect((await named(x, 'Ferry')).branch).toBe('ready')
  })
  it('turns a remote-tracking branch into a local one that follows it, whatever the remote is called', async () => {
    const x = await harness()
    const d = await harbour(x)
    const tip = (await git(d.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'remote')).trim()
    for (const remote of ['origin', 'team/a']) await git(d.repo, 'remote', 'add', remote, join(x.dir, 'nowhere'))
    await git(d.repo, 'update-ref', 'refs/remotes/team/a/feat/y', tip)
    await git(d.repo, 'update-ref', 'refs/remotes/origin/main', tip)
    await git(d.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    await expect(d.make('origin/main', null)).rejects.toThrow('Pick main instead of origin/main')
    await expect(d.make('origin/HEAD', null)).rejects.toThrow('no branch called origin/HEAD')
    const before = await listed(d.repo)

    expect((await d.make('team/a/feat/y', null, {}, ['resources/nothing'])).error).toContain('no longer in the original')
    await expectNoTrace(x, d.repo, before)
    expect(await branches(d.repo)).toEqual(['feat/ferry', 'main'])
    expect(await readFile(join(d.repo, '.git', 'config'), 'utf8')).not.toContain('feat/y')

    expect(await d.make('team/a/feat/y', null)).toMatchObject({ status: 'done', error: null })
    expect((await named(x, 'Ferry')).branch).toBe('feat/y')
    expect((await git(d.made, 'rev-parse', '--abbrev-ref', '@{u}')).trim()).toBe('team/a/feat/y')
    expect((await git(d.made, 'rev-parse', 'HEAD')).trim()).toBe(tip)
  })
  it('leaves no trace when it fails or is cancelled', async () => {
    const x = await harness()
    const d = await harbour(x)
    const before = await listed(d.repo)
    await writeFile(join(d.data, 'configs', 'secrets.cfg'), `set other "${LIVE}"`)
    expect((await d.make('one', 'main')).error).toContain('name Motorpool does not know')
    await expectNoTrace(x, d.repo, before)
    await writeFile(join(d.data, 'configs', 'secrets.cfg'), '')
    for (const title of ['Check out the worktree', 'Write the config']) {
      const { jobId } = await x.h['servers.create']({ name: 'T', client: '', folder: 'ferry', build: '38435', port: 30200, licenseKeyId: null, database: 'none', source: { type: 'worktree', parentId: d.parent.id, checkout: { type: 'new', branch: 'two', from: 'main' }, carry: [] } })
      const cancel = setInterval(() => x.app.jobs.list().find((j) => j.id === jobId)?.steps.some((s) => s.title === title && s.status !== 'pending') && x.app.jobs.cancel(jobId), 0)
      const job = await x.app.jobs.wait(jobId)
      clearInterval(cancel)
      expect(job.status, title).toBe('cancelled')
      await expectNoTrace(x, d.repo, before)
      // Cut off between making the branch and the worktree, git leaves nothing that proves the branch is ours.
      if ((await branches(d.repo)).includes('two')) {
        expect(job).toMatchObject({ clean: false, error: expect.stringContaining('Branch two was left') })
        await git(d.repo, 'branch', '-D', 'two')
      } else expect(job).toMatchObject({ clean: true, error: null })
    }
  })
  /** Runs `act` when a step starts, before anything in it. */
  async function atStep(title: string, act: (x: App, d: Awaited<ReturnType<typeof harbour>>, jobId: string) => void, carry: string[] = []) {
    let ready: (() => void) | null = null
    let jobId = ''
    const x = await harness(undefined, {
      emit: (e) => {
        if (e.type !== 'job' || !e.job.steps.some((s) => s.title === title && s.status === 'running')) return
        jobId = e.job.id
        ready?.()
        ready = null
      }
    })
    const d = await harbour(x)
    ready = () => act(x, d, jobId)
    return { x, d, job: await d.make('two', 'main', {}, carry) }
  }
  const inLastStep = (act: Parameters<typeof atStep>[1]) => atStep('Add it to the list', act)
  it.each(['before', 'while'])('spares a folder that took the place of ours when cancelled %s it would be added', async (when) => {
    const { x, d, job } = await inLastStep((x, d, jobId) => {
      renameSync(d.made, join(x.dir, 'moved'))
      mkdirSync(d.made)
      writeFileSync(join(d.made, 'mine.txt'), 'mine')
      const cancel = () => void x.h['jobs.cancel']({ id: jobId })
      if (when === 'while') queueMicrotask(cancel)
      else cancel()
    })
    expect(job).toMatchObject({ status: 'cancelled', error: expect.stringContaining('was left as it is') })
    expect(await readFile(join(d.made, 'mine.txt'), 'utf8')).toBe('mine')
    expect((await x.h['servers.list'](undefined)).filter((s) => s.name === 'Ferry')).toEqual([])
  })
  it('keeps everything when cancelled too late, while it is added', async () => {
    const { x, d, job } = await inLastStep((x, _d, jobId) => queueMicrotask(() => void x.h['jobs.cancel']({ id: jobId })))
    expect(job).toMatchObject({ status: 'done', error: null })
    expect(await status(d.made)).toBe('')
    expect(await named(x, 'Ferry')).toMatchObject({ problems: [], branch: 'two' })
  })
  it.each(['folder', 'link'])('deletes nothing from a %s that took the place of our checkout after folders were carried into it', async (kind) => {
    const mine = 'server-data/resources/manager/mine.lua'
    const { x, d, job } = await atStep('Write the config', (x, d, jobId) => {
      renameSync(d.made, join(x.dir, 'moved'))
      const place = kind === 'link' ? join(x.dir, 'elsewhere') : d.made
      mkdirSync(join(place, mine, '..'), { recursive: true })
      writeFileSync(join(place, mine), 'mine')
      if (kind === 'link') symlinkSync(place, d.made, 'junction')
      void x.h['jobs.cancel']({ id: jobId })
    }, ['resources/manager'])
    expect(await readFile(join(d.made, mine), 'utf8')).toBe('mine')
    expect(job).toMatchObject({ status: 'cancelled', error: expect.stringContaining('was left as it is') })
    expect(await branches(d.repo)).toContain('two')
    expect(await journal(x)).toEqual([])
  })
  it.each(['another worktree', 'a link to ours'])('does not add %s that took the place of our checkout', async (kind) => {
    const { x, d, job } = await inLastStep((x, d) => {
      renameSync(d.made, join(x.dir, 'moved'))
      if (kind === 'a link to ours') return symlinkSync(join(x.dir, 'moved'), d.made, 'junction')
      // As `git worktree move` leaves it.
      renameSync(d.ferry, d.made)
      writeFileSync(join(d.repo, '.git', 'worktrees', 'ferry', 'gitdir'), `${join(d.made, '.git')}\n`)
    })
    expect(job).toMatchObject({ status: 'failed', error: expect.stringContaining('no longer the worktree Motorpool made') })
    expect(await x.h['servers.list'](undefined)).toHaveLength(1)
    expect(existsSync(join(d.made, 'server-data', 'server.cfg'))).toBe(true)
    expect(existsSync(join(x.dir, 'moved', 'server-data', 'server.cfg'))).toBe(true)
  })
  it('takes carried links with it when it is undone, but not what they lead to', async () => {
    const { x, d, job } = await atStep('Write the config', (x, _d, jobId) => void x.h['jobs.cancel']({ id: jobId }), ['resources/[off]/[mcp]'])
    expect(job).toMatchObject({ status: 'cancelled', error: null, clean: true })
    expect(existsSync(d.made)).toBe(false)
    expect(await readFile(join(d.outside, 'linked.lua'), 'utf8')).toBe('shared')
    expect(await branches(d.repo)).toEqual(['feat/ferry', 'main'])
    expect(await journal(x)).toEqual([])
  })
  it('works with our lock still on, and a teardown that keeps the files stops the next launch from removing them', async () => {
    const x = await harness()
    const d = await harbour(x)
    vi.mocked(unlockWorktree).mockRejectedValueOnce(new Error('no unlock'))
    const job = await d.make('two', 'main')
    expect(job).toMatchObject({ status: 'done', error: null })
    expect(await listed(d.repo)).toContain('locked motorpool-creating')
    expect(await journal(x)).toHaveLength(1)
    const s = await named(x, 'Ferry')
    expect((await x.h['servers.planTeardown']({ id: s.id, options: FILES })).blockers).toEqual([])
    expect(await tearDown(x, s.id, KEEP)).toMatchObject({ status: 'done', error: null })
    expect(await listed(d.repo)).not.toContain('locked')
    await harness(x.dir)
    expect(await status(d.made)).toBe('')
    expect(await readdir(x.bin)).toEqual([])
  })
})

describe('carried folders', () => {
  const CARRY = ['resources/[off]/[mcp]', 'resources/manager']
  it('copies files, makes links again to the same place, and stays invisible to git', async () => {
    const x = await harness()
    const d = await harbour(x)
    expect(await d.pick({}, CARRY)).toMatchObject({ status: 'done', error: null })
    const to = join(d.ferry, 'server-data', 'resources')
    expect(await readFile(join(to, '[off]', '[mcp]', 'bridge', 'fxmanifest.lua'), 'utf8')).toBe('bridge')
    expect((await readlink(join(to, '[off]', '[mcp]', 'link'))).replace(/\\$/, '')).toBe(d.outside)
    expect(await status(d.ferry)).toBe('')
  })
  it('refuses what is there already, not ignored or not a resource, and undoes only what it made', async () => {
    const x = await harness()
    const d = await harbour(x)
    const to = join(d.ferry, 'server-data', 'resources')
    await put(to, { 'manager/mine.lua': 'mine' })
    expect((await d.pick({}, CARRY)).error).toContain('already has resources/manager')
    expect(await readFile(join(to, 'manager', 'mine.lua'), 'utf8')).toBe('mine')
    expect(existsSync(join(to, '[off]', '[mcp]'))).toBe(false)
    expect(await readFile(join(d.outside, 'linked.lua'), 'utf8')).toBe('shared')
    await put(join(d.data, 'resources'), { 'fresh/a.lua': '' })
    expect((await d.pick({}, ['resources/fresh'])).error).toContain('does not ignore resources/fresh')
    expect((await d.pick({}, ['configs'])).error).toContain('not a resource folder')
    expect(await status(d.ferry)).toBe('')
    expect(await journal(x)).toEqual([])
  })
})

it('a folder outside any git repository offers no worktrees and needs no git', async () => {
  const x = await harness()
  const dir = await tmp()
  await put(dir, { 'server.cfg': '' })
  const s = await x.h['servers.adopt']({ name: 'Bare', client: '', rootDir: dir, port: null, launch: { type: 'fxserver', build: '38435', dataDir: dir, cfg: 'server.cfg', onesync: true, extraArgs: [] } })
  await expect(Promise.resolve(x.h['worktrees.options']({ id: s.id }))).rejects.toMatchObject({ code: 'not-git' })
  expect((await x.h['servers.planTeardown']({ id: s.id, options: FILES })).blockers).toEqual([])
})
