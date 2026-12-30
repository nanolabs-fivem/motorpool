import { existsSync } from 'node:fs'
import { readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { renameRetry } from '../src/main/core/fsx'
import { git, harness } from './helpers/app'
import { branches, harbour, FILES, KEEP, listed, named, put, tearDown } from './helpers/harbour'

describe('tearing down a worktree server', () => {
  it('needs the typed name for an existing one, and stops when work changed but the counts did not', async () => {
    const x = await harness()
    const d = await harbour(x)
    await d.pick()
    const { id } = await named(x, 'Ferry')
    await put(d.ferry, { 'one.lua': '' })
    const plan = await x.h['servers.planTeardown']({ id, options: FILES })
    expect(plan).toMatchObject({ blockers: [], losesWork: true, confirmByName: true })
    expect(plan.warnings.join()).toContain('1 uncommitted change.')
    expect(plan.warnings.join()).not.toMatch(/not pushed|stash/)
    await renameRetry(join(d.ferry, 'one.lua'), join(d.ferry, 'two.lua'))
    const job = await x.app.jobs.wait((await x.h['servers.teardown']({ planId: plan.id, typedName: 'Ferry' })).jobId)
    expect(job.error).toContain('Something changed')
    const fresh = await x.h['servers.planTeardown']({ id, options: FILES })
    await git(d.ferry, 'commit', '-q', '--allow-empty', '-m', 'one')
    expect((await x.app.jobs.wait((await x.h['servers.teardown']({ planId: fresh.id, typedName: 'Ferry' })).jobId)).error).toContain('Something changed')
    expect(existsSync(d.ferry)).toBe(true)
    expect(await tearDown(x, id, FILES, 'Ferry')).toMatchObject({ status: 'done', error: null })
    expect(existsSync(d.ferry)).toBe(false)
    expect(await listed(d.repo)).not.toContain('ferry')
    expect(await branches(d.repo)).toContain('feat/ferry')
    expect(existsSync(d.data)).toBe(true)
  })
  it('counts commits only a detached HEAD holds, but not the stashes and branches of the parent', async () => {
    const x = await harness()
    const d = await harbour(x)
    await writeFile(join(d.data, 'server.cfg'), 'changed')
    await git(d.repo, 'stash')
    await d.make('two', 'main')
    const { id } = await named(x, 'Ferry')
    await git(d.made, 'checkout', '-q', '--detach')
    expect(await x.h['servers.planTeardown']({ id, options: FILES })).toMatchObject({ warnings: [], losesWork: false, confirmByName: false })
    await git(d.made, 'commit', '-q', '--allow-empty', '-m', 'lone')
    const plan = await x.h['servers.planTeardown']({ id, options: FILES })
    expect(plan.warnings.join()).toContain('1 commit that no branch holds')
    expect(plan.confirmByName).toBe(true)
  })
  it('warns about commits only its record still holds when the folder is already gone', async () => {
    const x = await harness()
    const d = await harbour(x)
    await d.make('two', 'main')
    const { id } = await named(x, 'Ferry')
    await git(d.made, 'checkout', '-q', '--detach')
    await git(d.made, 'commit', '-q', '--allow-empty', '-m', 'lone')
    await rm(d.made, { recursive: true })
    const plan = await x.h['servers.planTeardown']({ id, options: FILES })
    expect(plan.warnings.join()).toContain('1 commit that no branch holds')
    expect(plan.confirmByName).toBe(true)
  })
  it("is blocked by somebody else's lock, unless the files stay", async () => {
    const x = await harness()
    const d = await harbour(x)
    await d.pick()
    const { id } = await named(x, 'Ferry')
    await git(d.repo, 'worktree', 'lock', '--reason', 'agent at work', d.ferry)
    expect((await x.h['servers.planTeardown']({ id, options: FILES })).blockers).toEqual(['Git says this worktree is locked: agent at work. Unlock it first.'])
    expect((await x.h['servers.planTeardown']({ id, options: KEEP })).blockers).toEqual([])
  })
  it('can be tried again when the folder could not be moved, and clears the record when it is already gone', async () => {
    let open = true
    const x = await harness(undefined, { trash: async (path) => { if (open) throw new Error('in use'); await rm(path, { recursive: true }) } })
    const d = await harbour(x)
    await d.make('two', 'main')
    const { id } = await named(x, 'Ferry')
    expect((await tearDown(x, id, FILES)).error).toContain('in use')
    expect(await listed(d.repo)).toContain('ferry')
    expect(await named(x, 'Ferry')).toMatchObject({ problems: [] })
    open = false
    await rm(d.made, { recursive: true })
    expect(await tearDown(x, id, FILES)).toMatchObject({ status: 'done', error: null })
    expect(await listed(d.repo)).not.toContain('refs/heads/two')
  })
})

describe('the parent of a worktree', () => {
  it('cannot be torn down while a worktree server exists, with or without its files', async () => {
    const x = await harness()
    const d = await harbour(x)
    await d.make('two', 'main')
    for (const options of [KEEP, FILES]) {
      const { blockers } = await x.h['servers.planTeardown']({ id: d.parent.id, options })
      expect(blockers[0]).toBe('Tear down Ferry first. It is a worktree of this server.')
    }
  })
  it('names worktrees Motorpool does not know, inside its folder or not, only when files would go', async () => {
    const x = await harness()
    const d = await harbour(x)
    const [far, gone] = [join(x.dir, 'far'), join(x.dir, 'gone')]
    for (const path of [far, gone]) await git(d.repo, 'worktree', 'add', '-q', '--detach', path)
    await rm(gone, { recursive: true })
    const { blockers } = await x.h['servers.planTeardown']({ id: d.parent.id, options: FILES })
    expect([...blockers].sort()).toEqual([far, d.ferry].sort().map((path) => `${path} is a git worktree that would be lost or broken. Remove it first.`))
    expect((await x.h['servers.planTeardown']({ id: d.parent.id, options: KEEP })).blockers).toEqual([])
    await git(d.repo, 'worktree', 'remove', '--force', far)
    await git(d.repo, 'worktree', 'remove', '--force', d.ferry)
    expect((await x.h['servers.planTeardown']({ id: d.parent.id, options: FILES })).blockers).toEqual([])
  })
  it.each(['resources/[a]/[b]/[c]/core/web/tools/x', 'cache', 'resources/core/node_modules'])('is not torn down with a worktree of an unrelated repository in %s', async (place) => {
    const x = await harness()
    const [root, other] = [join(x.dir, 'plain'), join(x.dir, 'other')]
    await put(root, { 'server.cfg': '' })
    await put(other, { 'a.lua': '' })
    await git(other, 'init', '-q', '-b', 'main')
    await git(other, 'add', '-A')
    await git(other, 'commit', '-qm', 'x')
    const inside = join(root, ...place.split('/'), 'dev')
    await git(other, 'worktree', 'add', '-q', inside)
    const s = await x.h['servers.adopt']({ name: 'Plain', client: '', rootDir: root, port: null, launch: { type: 'fxserver', build: '38435', dataDir: root, cfg: 'server.cfg', onesync: true, extraArgs: [] } })
    expect((await x.h['servers.planTeardown']({ id: s.id, options: FILES })).blockers).toEqual([`${inside} is a git worktree that would be lost or broken. Remove it first.`])
  })
  it('is not torn down when git cannot list its worktrees', async () => {
    const x = await harness()
    const d = await harbour(x)
    await renameRetry(join(d.repo, '.git', 'HEAD'), join(d.repo, '.git', 'HEADx'))
    expect((await x.h['servers.planTeardown']({ id: d.parent.id, options: FILES })).blockers.join()).toContain('Git could not list the worktrees')
  })
  it('is copied without its worktrees, also while one of them runs', async () => {
    const x = await harness()
    const root = join(x.dir, 'whole')
    await put(root, { 'server.cfg': 'sv_licenseKey cfxk_parent1234', 'resources/a.lua': '' })
    await git(root, 'init', '-q', '-b', 'main')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-qm', 'x')
    const inside = join(root, 'trees', 'one')
    await git(root, 'branch', 'worktrees/kept')
    await git(root, 'worktree', 'add', '-q', inside)
    const parent = await x.h['servers.adopt']({ name: 'Whole', client: '', rootDir: root, port: 30120, launch: { type: 'fxserver', build: '38435', dataDir: root, cfg: 'server.cfg', onesync: true, extraArgs: [] } })
    await x.create({ name: 'One', folder: 'one', source: { type: 'worktree', parentId: parent.id, checkout: { type: 'existing', path: inside }, carry: [] } })
    x.procs.push({ pid: 5, ppid: 0, created: 1, exe: join(x.artifactsDir, '38435', 'FXServer.exe'), cmd: '+exec server.cfg', name: 'FXServer.exe', cwd: inside })
    expect(await x.create({ name: 'Copy', folder: 'copy', source: { type: 'copy', serverId: parent.id } })).toMatchObject({ status: 'done', error: null })
    expect(await named(x, 'One')).toMatchObject({ run: { status: 'external', pid: 5 } })
    const copied = join(x.serversDir, 'copy', 'server-data')
    expect(await readdir(join(copied, 'trees'))).toEqual([])
    // Nor do its git records name them, or the copy could not be torn down before the original's worktrees.
    x.procs.length = 0
    expect((await x.h['servers.planTeardown']({ id: (await named(x, 'Copy')).id, options: FILES })).blockers).toEqual([])
    expect(await branches(copied)).toEqual(['main', 'one', 'worktrees/kept'])
  })
})
