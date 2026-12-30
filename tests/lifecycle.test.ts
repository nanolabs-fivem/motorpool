import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createConnection } from 'mysql2/promise'
import { describe, expect, it } from 'vitest'
import { runTool } from '../src/main/core/run'
import { git, harness, mariadb, MARIADB } from './helpers/app'
import { tmp } from './helpers/tmp'

const NOTHING = { deleteFiles: false, dropDatabase: false, backupDatabase: false }
const FILES = { ...NOTHING, deleteFiles: true }

/** Cfgs in configs/, secrets not committed. */
async function repo(port = 30120): Promise<string> {
  const dir = await tmp()
  await git(dir, 'init', '-q', '-b', 'main')
  await mkdir(join(dir, 'server-data', 'configs'), { recursive: true })
  await writeFile(join(dir, 'server-data', 'server.cfg'), 'exec ./configs/networking.cfg\nexec ./configs/secrets.cfg\n')
  await writeFile(join(dir, 'server-data', 'configs', 'networking.cfg'), `endpoint_add_tcp "0.0.0.0:${port}"\nendpoint_add_udp "0.0.0.0:${port}"\n`)
  await git(dir, 'add', '-A')
  await git(dir, 'commit', '-qm', 'x')
  return dir
}

describe('creating', () => {
  it('blank: ready to start, key only in the private file', async () => {
    const x = await harness()
    const key = await x.h['keys.add']({ label: 'Main', key: 'cfxk_abcdefghijk' })
    expect(await x.create({ licenseKeyId: key.id })).toMatchObject({ status: 'done' })
    const [s] = await x.h['servers.list'](undefined)
    expect(s).toMatchObject({ port: 30200, problems: [], trusted: true })
    const data = join(x.serversDir, 'gig', 'server-data')
    expect((await readdir(data)).sort()).toEqual(['.gitignore', 'motorpool.cfg', 'resources', 'server.cfg'])
    expect(await readFile(join(data, 'server.cfg'), 'utf8')).not.toContain('cfxk_')
    expect(await readdir(join(x.serversDir, 'gig'))).toEqual(['server-data'])
  })
  it('refuses an existing folder and leaves it alone', async () => {
    const x = await harness()
    await mkdir(join(x.serversDir, 'gig'), { recursive: true })
    await expect(x.create({})).rejects.toThrow('already exists')
  })
  it('git failure removes the folder and records nothing', async () => {
    const x = await harness()
    const job = await x.create({ source: { type: 'git', url: 'https://127.0.0.1:1/none.git', branch: null, cfg: null } })
    expect(job.status).toBe('failed')
    expect(await readdir(x.serversDir)).toEqual([])
    expect(await x.h['servers.list'](undefined)).toEqual([])
  })
  it('cleans up after a crash, but only what carries its marker', async () => {
    const x = await harness()
    await mkdir(join(x.serversDir, 'half'), { recursive: true })
    await writeFile(join(x.serversDir, 'half', '.motorpool-creating'), 'aaaa')
    await mkdir(join(x.serversDir, 'mine'))
    await writeFile(join(x.dir, 'app', 'creating.json'), JSON.stringify({ version: 1, data: [
      { id: 'aaaa', rootDir: join(x.serversDir, 'half'), database: null },
      { id: 'bbbb', rootDir: join(x.serversDir, 'mine'), database: null }
    ] }))
    const again = await harness(x.dir)
    expect(await readdir(x.serversDir)).toEqual(['mine'])
    expect(await again.h['app.notices'](undefined)).toHaveLength(2)
  })
})

describe('copying', () => {
  async function original(x: Awaited<ReturnType<typeof harness>>) {
    const root = join(x.dir, 'elsewhere', 'orig')
    const data = join(root, 'server-data')
    await mkdir(join(data, 'cache'), { recursive: true })
    await mkdir(join(data, 'configs'))
    await writeFile(join(data, 'cache', 'big'), 'x')
    await writeFile(join(data, 'server.cfg'), 'exec ./configs/net.cfg\nexec ./configs/secrets.cfg\n')
    await writeFile(join(data, 'configs', 'net.cfg'), 'endpoint_add_tcp "0.0.0.0:30120"\n')
    await writeFile(join(data, 'configs', 'secrets.cfg'), 'sv_licenseKey cfxk_original1\nset mysql_connection_string "mysql://root:pw@localhost/live"\n')
    const outside = await tmp()
    await writeFile(join(outside, 'secret.txt'), 'x')
    await symlink(outside, join(data, 'linked'), 'junction')
    const [proposal] = await x.h['servers.inspect']({ dir: root })
    return { data, server: await x.h['servers.adopt']({ name: 'Orig', client: '', rootDir: root, launch: proposal!.launch, port: proposal!.port }) }
  }
  it('gets its own port, loses the original database, skips cache and links, and leaves the original untouched', async () => {
    const x = await harness()
    const { data, server } = await original(x)
    const before = await readFile(join(data, 'configs', 'secrets.cfg'), 'utf8')
    expect(await x.create({ source: { type: 'copy', serverId: server.id } })).toMatchObject({ status: 'done' })
    const copy = (await x.h['servers.list'](undefined)).find((s) => s.name === 'Gig')!
    expect(copy).toMatchObject({ port: 30200, problems: [] })
    const to = join(x.serversDir, 'gig', 'server-data')
    expect((await readdir(to)).sort()).toEqual(['configs', 'motorpool.cfg', 'server.cfg'])
    expect(await readFile(join(to, 'configs', 'secrets.cfg'), 'utf8')).not.toContain('live')
    expect(await readFile(join(data, 'configs', 'secrets.cfg'), 'utf8')).toBe(before)
  })
  it('refuses while the original might be running', async () => {
    const x = await harness()
    const { server } = await original(x)
    x.procs.push({ pid: 5, ppid: 0, created: 1, exe: join(x.artifactsDir, '38435', 'FXServer.exe'), cmd: '', name: 'FXServer.exe', cwd: null })
    await expect(x.create({ source: { type: 'copy', serverId: server.id } })).rejects.toThrow('Stop Orig first')
  })
})

describe('adopting', () => {
  it('finds each server in a parent folder, and treats a single server as one', async () => {
    const x = await harness()
    for (const n of ['one', 'two']) {
      await mkdir(join(x.dir, 'all', n, 'server-data'), { recursive: true })
      await writeFile(join(x.dir, 'all', n, 'server-data', 'server.cfg'), '')
    }
    await writeFile(join(x.dir, 'all', 'two', 'fxmanager-windows.exe'), '')
    const roots = async (dir: string) => (await x.h['servers.inspect']({ dir })).map((p) => [p.rootDir.slice(x.dir.length + 5), p.launch.type])
    expect(await roots(join(x.dir, 'all'))).toEqual([['one', 'fxserver'], ['two', 'program'], ['two', 'fxserver']])
    expect(await roots(join(x.dir, 'all', 'one'))).toEqual([['one', 'fxserver']])
  })
  it('swaps the licence key of a server it made, and of no other', async () => {
    const x = await harness()
    const [a, b] = [await x.h['keys.add']({ label: 'a', key: 'cfxk_aaaaaaaa' }), await x.h['keys.add']({ label: 'b', key: 'cfxk_bbbbbbbb' })]
    await x.create({ licenseKeyId: a.id })
    const s = (await x.h['servers.list'](undefined))[0]!
    expect(s.keyEditable).toBe(true)
    await x.h['servers.setKey']({ id: s.id, keyId: b.id })
    const cfg = await readFile(join(x.serversDir, 'gig', 'server-data', 'motorpool.cfg'), 'utf8')
    expect(cfg).toContain('cfxk_bbbbbbbb')
    expect(cfg).not.toContain('cfxk_aaaaaaaa')
  })
  it('refuses folders that hold more than one server', async () => {
    const x = await harness()
    await x.create({})
    const launch = (await x.h['servers.list'](undefined))[0]!.launch
    for (const rootDir of [x.dir, x.serversDir, join(x.serversDir, 'gig'), join(x.serversDir, 'gig', 'server-data'), x.artifactsDir, 'C:\\', 'C:\\Windows\\System32'])
      await expect(x.h['servers.adopt']({ name: 'n', client: '', rootDir, launch, port: null }), rootDir).rejects.toThrow(/folder|drive/)
  })
})

describe('review regressions', () => {
  it('a copy cannot reach the original through one-line configs, extra cfgs or launch arguments', async () => {
    const x = await harness()
    const root = join(x.dir, 'orig')
    await mkdir(root)
    const live = 'mysql://root:pw@localhost/live'
    await writeFile(join(root, 'server.cfg'), `set a 1; set mysql_connection_string "${live}"; set b 2\nendpoint_add_tcp "0.0.0.0:30120"; endpoint_add_udp "0.0.0.0:30120"\n`)
    await writeFile(join(root, 'db.cfg'), `set mysql_connection_string "${live}"\n`)
    const s = await x.h['servers.adopt']({ name: 'Orig', client: '', rootDir: root, port: 30120, launch: { type: 'fxserver', build: '38435', dataDir: root, cfg: 'server.cfg', onesync: true, extraArgs: ['+exec', 'db.cfg', '+set', 'mysql_connection_string', live, '+set', 'keep', 'me'] } })
    expect(await x.create({ source: { type: 'copy', serverId: s.id } })).toMatchObject({ status: 'done', error: null })
    const data = join(x.serversDir, 'gig', 'server-data')
    const text = await readFile(join(data, 'server.cfg'), 'utf8') + await readFile(join(data, 'db.cfg'), 'utf8')
    expect(text).not.toContain('live')
    expect(text).not.toContain('30120')
    expect(text).toContain('; set b 2')
    const copy = (await x.h['servers.list'](undefined)).find((v) => v.name === 'Gig')!
    expect(copy.launch).toMatchObject({ extraArgs: ['+exec', 'motorpool.cfg', '+exec', 'db.cfg', '+set', 'keep', 'me'] })
    expect(copy).toMatchObject({ port: 30200, usesDatabase: null })
  })
  it('refuses a copy whose config runs a file outside it', async () => {
    const x = await harness()
    const root = join(x.dir, 'orig')
    await mkdir(root)
    await writeFile(join(root, 'server.cfg'), 'exec "C:/orig/secrets.cfg"')
    const s = await x.h['servers.adopt']({ name: 'Orig', client: '', rootDir: root, port: null, launch: { type: 'fxserver', build: '38435', dataDir: root, cfg: 'server.cfg', onesync: true, extraArgs: [] } })
    expect((await x.create({ source: { type: 'copy', serverId: s.id } })).error).toContain('outside its server data folder')
  })
  it('a copy of an untrusted server is untrusted, and a new key wins over one in the repo', async () => {
    const x = await harness()
    const source = await repo()
    await writeFile(join(source, 'server-data', 'configs', 'networking.cfg'), 'endpoint_add_tcp "0.0.0.0:30120"\nsv_licenseKey cfxk_fromrepo1\n')
    await git(source, 'commit', '-qam', 'key')
    await x.create({ source: { type: 'git', url: source, branch: null, cfg: null }, port: 30120 })
    const first = (await x.h['servers.list'](undefined))[0]!
    await x.create({ source: { type: 'copy', serverId: first.id }, name: 'Two', folder: 'two' })
    expect((await x.h['servers.list'](undefined)).map((s) => s.trusted)).toEqual([false, false])
    const key = await x.h['keys.add']({ label: 'n', key: 'cfxk_newnewnew' })
    await x.h['servers.setKey']({ id: first.id, keyId: key.id })
    const data = first.launch.type === 'fxserver' ? first.launch.dataDir : ''
    expect(await readFile(join(data, 'configs', 'networking.cfg'), 'utf8')).not.toContain('cfxk_')
    expect(await readFile(join(data, 'motorpool.cfg'), 'utf8')).toContain('cfxk_newnewnew')
  })
  it('a copy cannot reach the original through a cfg inside a resource, or through a git worktree', async () => {
    const x = await harness()
    const main = await repo()
    const root = join(x.dir, 'tree')
    await git(main, 'worktree', 'add', '-q', root)
    const data = join(root, 'server-data')
    await mkdir(join(data, 'resources', '[x]', 'core'), { recursive: true })
    await writeFile(join(data, 'server.cfg'), 'exec @core/db.cfg\nexec @gone/x.cfg\n')
    await writeFile(join(data, 'resources', '[x]', 'core', 'db.cfg'), 'set mysql_connection_string "mysql://root:pw@localhost/live"\nendpoint_add_udp "0.0.0.0:30120"\n')
    await copyFile(join(root, '.git'), join(data, '.git'))
    const exclude = join(main, '.git', 'info', 'exclude')
    const before = await readFile(exclude, 'utf8').catch(() => null)
    const s = await x.h['servers.adopt']({ name: 'Orig', client: '', rootDir: root, port: 30120, launch: { type: 'fxserver', build: '38435', dataDir: data, cfg: 'server.cfg', onesync: true, extraArgs: [] } })
    expect(s.usesDatabase).toBe('live')
    expect(await x.create({ source: { type: 'copy', serverId: s.id } })).toMatchObject({ status: 'done', error: null })
    const copy = join(x.serversDir, 'gig', 'server-data')
    const text = await readFile(join(copy, 'resources', '[x]', 'core', 'db.cfg'), 'utf8')
    expect(text).not.toContain('live')
    expect(text).not.toContain('30120')
    expect(await readdir(copy)).not.toContain('.git')
    expect(await readFile(exclude, 'utf8').catch(() => null)).toBe(before)
  })
  it('a key swap that fails leaves the old key working', async () => {
    const x = await harness()
    const source = await repo()
    const cfg = 'endpoint_add_tcp "0.0.0.0:30120"\nsv_licenseKey cfxk_onlyone12\n'
    await writeFile(join(source, 'server-data', 'configs', 'networking.cfg'), cfg)
    await git(source, 'commit', '-qam', 'key')
    await x.create({ source: { type: 'git', url: source, branch: null, cfg: null }, port: 30120 })
    const s = (await x.h['servers.list'](undefined))[0]!
    await expect(Promise.resolve().then(() => x.h['servers.setKey']({ id: s.id, keyId: '0123456789abcdef' }))).rejects.toThrow()
    const data = s.launch.type === 'fxserver' ? s.launch.dataDir : ''
    expect(await readFile(join(data, 'configs', 'networking.cfg'), 'utf8')).toContain('cfxk_onlyone12')
  })
  it('warns about unsaved work in part of a larger repo, even if git hides new files', async () => {
    const x = await harness()
    const mono = await repo()
    await git(mono, 'config', 'status.showUntrackedFiles', 'no')
    const root = join(mono, 'server-data')
    await writeFile(join(root, 'new.lua'), '')
    const s = await x.h['servers.adopt']({ name: 'Part', client: '', rootDir: root, port: null, launch: { type: 'fxserver', build: '38435', dataDir: root, cfg: 'server.cfg', onesync: true, extraArgs: [] } })
    const plan = await x.h['servers.planTeardown']({ id: s.id, options: FILES })
    expect(plan.warnings.join()).toContain('1 uncommitted change')
    expect(plan.warnings.join()).not.toContain('not pushed')
  })
  it('counts commits made without a branch', async () => {
    const x = await harness()
    await x.create({})
    const { id } = (await x.h['servers.list'](undefined))[0]!
    const upstream = await repo()
    const nested = join(x.serversDir, 'gig', 'sub')
    await git(x.dir, 'clone', '-q', upstream, nested)
    await git(nested, 'checkout', '-q', '--detach')
    await git(nested, 'commit', '-q', '--allow-empty', '-m', 'local only')
    const plan = await x.h['servers.planTeardown']({ id, options: FILES })
    expect(plan.warnings.join()).toContain('1 commit not pushed')
    expect(plan.confirmByName).toBe(true)
  })
  it('aborting a tool also ends what it started', async () => {
    const abort = new AbortController()
    let text = ''
    const run = runTool(process.execPath, ['-e', "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'inherit'});console.error('pid '+c.pid);setInterval(()=>{},1e3)"], { signal: abort.signal, onStderr: (t) => { text += t } })
    while (!text.includes('pid')) await new Promise((r) => setTimeout(r, 20))
    const pid = Number(text.slice(4))
    abort.abort()
    await expect(run).rejects.toThrow()
    expect(() => process.kill(pid, 0)).toThrow()
  })
})

describe('tearing down', () => {
  it('bins the folder and forgets the server', async () => {
    const x = await harness()
    await x.create({})
    const { id } = (await x.h['servers.list'](undefined))[0]!
    const plan = await x.h['servers.planTeardown']({ id, options: FILES })
    expect(plan).toMatchObject({ blockers: [], warnings: [], confirmByName: false })
    const { jobId } = await x.h['servers.teardown']({ planId: plan.id, typedName: null })
    expect(await x.app.jobs.wait(jobId)).toMatchObject({ status: 'done' })
    expect(await readdir(x.serversDir)).toEqual([])
    expect(await readdir(x.bin)).toHaveLength(1)
    expect(await x.h['servers.list'](undefined)).toEqual([])
    await expect(x.h['servers.teardown']({ planId: plan.id, typedName: null })).rejects.toThrow('out of date')
  })
  it('finds unsaved work in a nested repo, asks for the name, and stops if anything changed since', async () => {
    const x = await harness()
    await x.create({})
    const { id } = (await x.h['servers.list'](undefined))[0]!
    const nested = join(x.serversDir, 'gig', 'server-data', 'resources', '[local]', 'work')
    await mkdir(nested, { recursive: true })
    await git(nested, 'init', '-q')
    await writeFile(join(nested, '.gitignore'), 'keys.txt')
    await writeFile(join(nested, 'keys.txt'), 'x')
    const plan = await x.h['servers.planTeardown']({ id, options: FILES })
    expect(plan.confirmByName).toBe(true)
    expect(plan.warnings.join()).toMatch(/1 uncommitted change.*keys\.txt/)
    await expect(x.h['servers.teardown']({ planId: plan.id, typedName: 'gi' })).rejects.toThrow('Type Gig')
    const fresh = await x.h['servers.planTeardown']({ id, options: FILES })
    await writeFile(join(nested, 'more.lua'), 'x')
    const job = await x.app.jobs.wait((await x.h['servers.teardown']({ planId: fresh.id, typedName: 'Gig' })).jobId)
    expect(job.error).toContain('Something changed')
    expect(existsSync(nested)).toBe(true)
  })
  it('is blocked while the server might be running', async () => {
    const x = await harness()
    await x.create({})
    const { id } = (await x.h['servers.list'](undefined))[0]!
    x.procs.push({ pid: 5, ppid: 0, created: 1, exe: join(x.artifactsDir, '38435', 'FXServer.exe'), cmd: '', name: 'FXServer.exe', cwd: null })
    const plan = await x.h['servers.planTeardown']({ id, options: FILES })
    expect(plan.blockers).toHaveLength(1)
    await expect(x.h['servers.teardown']({ planId: plan.id, typedName: null })).rejects.toThrow('Stop it first')
  })
})

describe('trust', () => {
  it('a cloned server keeps the repo clean, uses the new port and must be trusted first', async () => {
    const x = await harness()
    const source = await repo()
    // The contract only allows remote addresses, so call past it with a local one.
    const job = await x.create({ source: { type: 'git', url: source, branch: null, cfg: null }, port: 30120 })
    expect(job).toMatchObject({ status: 'done', error: null })
    const s = (await x.h['servers.list'](undefined))[0]!
    expect(s).toMatchObject({ trusted: false, port: 30120 })
    await expect(x.h['servers.start']({ id: s.id })).rejects.toThrow('trust')
    const data = s.launch.type === 'fxserver' ? s.launch.dataDir : ''
    expect(await git(data, 'status', '--porcelain')).toBe('')
  })
})

describe.skipIf(!existsSync(MARIADB))('databases, against a private MariaDB', () => {
  it('clones into an isolated user, backs up, and drops only its own', async () => {
    const port = 33987
    const stop = await mariadb(port)
    const admin = await createConnection({ host: '127.0.0.1', port, user: 'root', password: 'test-root' })
    try {
      const x = await harness()
      await x.h['settings.update']({ databasePort: port })
      expect(await x.h['database.setLogin']({ user: 'root', password: 'test-root' })).toMatchObject({ reachable: true })
      await admin.query('CREATE DATABASE live')
      await admin.query('CREATE DATABASE mpXgig')
      await admin.query("CREATE TABLE live.players (name VARCHAR(50) CHARACTER SET utf8mb4)")
      await admin.query("INSERT INTO live.players VALUES ('Zoë 🚗')")
      const root = join(x.dir, 'orig')
      await mkdir(root)
      await writeFile(join(root, 'server.cfg'), 'endpoint_add_tcp "0.0.0.0:30120"\nset mysql_connection_string "mysql://root:test-root@127.0.0.1/live"\n')
      const [p] = await x.h['servers.inspect']({ dir: root })
      const orig = await x.h['servers.adopt']({ name: 'Orig', client: '', rootDir: root, launch: p!.launch, port: 30120 })

      expect(await x.create({ source: { type: 'copy', serverId: orig.id }, database: 'clone' })).toMatchObject({ status: 'done', error: null })
      const cfg = await readFile(join(x.serversDir, 'gig', 'server-data', 'motorpool.cfg'), 'utf8')
      const own = await createConnection(/"(mysql:[^"]+)"/.exec(cfg)![1]!)
      expect((await own.query('SELECT name FROM players'))[0]).toEqual([{ name: 'Zoë 🚗' }])
      for (const other of ['live', 'mpXgig']) await expect(own.query(`CREATE TABLE ${other}.t (a INT)`)).rejects.toThrow(/denied/)
      await own.end()

      const s = (await x.h['servers.list'](undefined)).find((v) => v.name === 'Gig')!
      expect(s.database?.name).toBe('mp_gig')
      const plan = await x.h['servers.planTeardown']({ id: s.id, options: { deleteFiles: true, dropDatabase: true, backupDatabase: true } })
      expect(await x.app.jobs.wait((await x.h['servers.teardown']({ planId: plan.id, typedName: null })).jobId)).toMatchObject({ status: 'done', error: null })
      const names = ((await admin.query('SHOW DATABASES'))[0] as { Database: string }[]).map((r) => r.Database)
      expect(names).toContain('live')
      expect(names).toContain('mpxgig')
      expect(names).not.toContain('mp_gig')
      // A leftover journal entry must never drop a database that a listed server uses.
      expect(await x.create({ database: 'empty', name: 'Again', folder: 'again' })).toMatchObject({ status: 'done', error: null })
      await writeFile(join(x.dir, 'app', 'creating.json'), JSON.stringify({ version: 1, data: [{ id: 'old', rootDir: join(x.serversDir, 'again'), database: 'mp_again' }] }))
      await harness(x.dir)
      expect(((await admin.query("SHOW DATABASES LIKE 'mp_again'"))[0] as unknown[]).length).toBe(1)

      // The backup outlives a teardown that fails after the database is gone.
      const again = (await x.h['servers.list'](undefined)).find((v) => v.name === 'Again')!
      const late = await x.h['servers.planTeardown']({ id: again.id, options: { deleteFiles: false, dropDatabase: true, backupDatabase: true } })
      const { jobId } = await x.h['servers.teardown']({ planId: late.id, typedName: null })
      const seen = setInterval(() => x.app.jobs.list().find((j) => j.id === jobId)?.steps.some((st) => st.title === 'Delete the database' && st.status !== 'pending') && x.app.jobs.cancel(jobId), 0)
      await x.app.jobs.wait(jobId)
      clearInterval(seen)
      expect(await readdir(x.backupsDir)).toHaveLength(2)

      const backup = (await readdir(x.backupsDir)).find((f) => f.startsWith('mp_gig'))
      expect(await readFile(join(x.backupsDir, backup!), 'utf8')).toContain('Zoë 🚗')
    } finally {
      await admin.end()
      await stop()
    }
  }, 90_000)
})
