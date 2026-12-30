import { spawn } from 'node:child_process'
import { copyFile, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { ConsoleLine, ServerRecord } from '@shared/domain'
import { baseEnv } from '../src/main/core/launch'
import { suggestPort } from '../src/main/core/ports'
import { Snapshot, WindowsProcessTable, type Proc, type ProcessTable } from '../src/main/core/processes'
import { JsonFile } from '../src/main/core/store'
import { RunRecords, Supervisor } from '../src/main/core/supervisor'
import { tmp } from './helpers/tmp'

const table = new WindowsProcessTable()
afterAll(() => table.dispose())
const fake = resolve('tests/helpers/fake-server.cjs')

const server = (id: string, dir: string, over: Partial<ServerRecord> = {}): ServerRecord => ({
  id, name: id, client: '', notes: '', rootDir: dir, origin: 'created', port: null, database: null, trusted: true, worktree: null, createdAt: '', lastStartedAt: null,
  launch: { type: 'fxserver', build: '38435', dataDir: dir, cfg: 'server.cfg', onesync: true, extraArgs: [] }, ...over
})

async function rig(servers: ServerRecord[], modes: Record<string, [string, number]> = {}, using: ProcessTable = table) {
  const lines: ConsoleLine[] = []
  const locked = new Set<string>()
  const sup = new Supervisor({
    // New objects each time, as after a settings save.
    servers: () => servers.map((s) => ({ ...s })),
    exeOf: (b) => `C:\\lib\\${b}\\FXServer.exe`,
    problems: async () => [],
    prepare: async () => [],
    appDir: 'C:\\motorpool-app',
    isLocked: () => locked.has('a'),
    table: using,
    runs: await JsonFile.open(join(await tmp(), 'runs.json'), RunRecords, {}, () => {}),
    graceMs: () => 1000,
    onState: () => {},
    onConsole: (_id, l) => lines.push(...l),
    onCleared: () => {},
    onStarted: async () => {},
    command: (s) => ({ exe: process.execPath, args: [fake, modes[s.id]?.[0] ?? 'ok', String(modes[s.id]?.[1] ?? 0)], cwd: s.rootDir, env: baseEnv({ ...process.env, MOTORPOOL_TEST_SECRET: 'leak' }) })
  })
  return { sup, lines, locked }
}
const until = async (check: () => boolean, ms = 12_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 30))
  }
}
const cfg = async (dir: string, port: number) => writeFile(join(dir, 'server.cfg'), `endpoint_add_tcp "127.0.0.1:${port}"`)

describe('running real processes', () => {
  it('starts, becomes ready when its port answers, takes commands, stops cleanly and hides our environment', async () => {
    const dir = await tmp()
    const port = await suggestPort(new Set([30120]))
    await cfg(dir, port)
    const { sup, lines } = await rig([server('a', dir)], { a: ['ok', port] })
    await sup.start('a')
    await expect(sup.start('a')).rejects.toThrow('already running')
    await until(() => sup.state('a').status === 'running')
    sup.command('a', 'status')
    await until(() => lines.some((l) => l.text === 'got status'))
    expect(lines.some((l) => l.text === 'env clean')).toBe(true)
    await sup.stop('a')
    expect(sup.state('a').status).toBe('stopped')
  })
  it('reports a failed boot with the reason FXServer gave', async () => {
    const { sup } = await rig([server('a', await tmp())], { a: ['crash', 0] })
    await sup.start('a')
    await until(() => sup.state('a').status === 'crashed')
    expect(sup.state('a')).toMatchObject({ exitCode: 1, reason: 'This server does not have a license key specified.' })
  })
  it('forces a server that ignores quit', async () => {
    const { sup } = await rig([server('a', await tmp())], { a: ['stubborn', 0] })
    await sup.start('a')
    await sup.stop('a')
    expect(sup.isDown('a')).toBe(true)
  })
  it('cleans up a detached child that outlives its parent', async () => {
    const { sup, lines } = await rig([server('a', await tmp())], { a: ['family', 0] })
    await sup.start('a')
    await until(() => lines.some((l) => l.text.startsWith('child ')))
    const pid = Number(lines.find((l) => l.text.startsWith('child '))!.text.slice(6))
    expect((await table.snapshot()).get(pid)).toBeDefined()
    await sup.stop('a')
    expect((await table.snapshot()).get(pid)).toBeUndefined()
  })
  it('refuses a second server on the same port, even while the first is still starting', async () => {
    const [d1, d2] = [await tmp(), await tmp()]
    const port = await suggestPort(new Set([30120]))
    await cfg(d1, port)
    await cfg(d2, port)
    const { sup } = await rig([server('a', d1), server('b', d2)])
    const [first, second] = await Promise.allSettled([sup.start('a'), sup.start('b')])
    expect(first.status).toBe('fulfilled')
    expect(second).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('in use by a') } })
    await sup.stopAll()
  })
  it('refuses a port held by another program', async () => {
    const dir = await tmp()
    const port = await suggestPort(new Set([30120]))
    await cfg(dir, port)
    const squatter = createServer().listen(port, '127.0.0.1')
    await new Promise((r) => squatter.once('listening', r))
    const { sup } = await rig([server('a', dir)])
    await expect(sup.start('a')).rejects.toThrow('another program')
    squatter.close()
  })
  it('will not start code from a repository until it is trusted', async () => {
    const { sup } = await rig([server('a', await tmp(), { trusted: false })])
    await expect(sup.start('a')).rejects.toThrow('trust')
  })
})

describe('races and failures', () => {
  it('stop, quit and teardown all beat a start that has not spawned yet', async () => {
    const [dir, dir2, dir3] = [await tmp(), await tmp(), await tmp()]
    const one = await rig([server('a', dir)])
    const starting = one.sup.start('a')
    expect(one.sup.isDown('a')).toBe(false)
    await one.sup.stop('a')
    await starting
    expect(one.sup.state('a').status).toBe('stopped')

    const two = await rig([server('a', dir2)])
    const late = two.sup.start('a').catch((e: Error) => e.message)
    await two.sup.stopAll()
    await late
    expect(two.sup.isDown('a')).toBe(true)

    const three = await rig([server('a', dir3)])
    const blocked = three.sup.start('a')
    three.locked.add('a')
    await expect(blocked).rejects.toThrow('copied or torn down')
  })
  it('start, stop, start ends up started', async () => {
    const { sup } = await rig([server('a', await tmp())])
    const first = sup.start('a')
    const stop = sup.stop('a')
    await sup.start('a')
    await Promise.all([first, stop])
    expect(sup.isDown('a')).toBe(false)
    await sup.stop('a')
  })
  it('a failed force stop can be tried again', async () => {
    let fail = true
    const { sup } = await rig([server('a', await tmp())], { a: ['stubborn', 0] }, { snapshot: () => table.snapshot(), killTree: (t) => { if (fail) throw new Error('nope'); return table.killTree(t) } })
    await sup.start('a')
    await expect(sup.stop('a')).rejects.toThrow('nope')
    expect(sup.state('a').status).toBe('starting')
    fail = false
    await sup.stop('a')
    expect(sup.isDown('a')).toBe(true)
  })
  it('still becomes ready when the process list fails right after the spawn', async () => {
    const dir = await tmp()
    const port = await suggestPort(new Set([30120]))
    await cfg(dir, port)
    let looks = 0
    const { sup } = await rig([server('a', dir)], { a: ['ok', port] }, { snapshot: () => { if (++looks === 2) throw new Error('busy'); return table.snapshot() }, killTree: (t) => table.killTree(t) })
    await sup.start('a').catch(() => {})
    await until(() => sup.state('a').status === 'running')
    await sup.stop('a')
  })
  it('reads the working folder of a real FXServer.exe', async () => {
    const dir = await tmp()
    const exe = join(dir, 'FXServer.exe')
    await copyFile(process.execPath, exe)
    const child = spawn(exe, ['-e', 'setInterval(()=>{},1e3)'], { cwd: resolve('tests'), windowsHide: true })
    await new Promise((r) => setTimeout(r, 500))
    const seen = (await table.snapshot()).get(child.pid!)
    child.kill()
    await new Promise((r) => child.once('close', r))
    expect(seen?.cwd?.replace(/\\$/, '').toLowerCase()).toBe(resolve('tests').toLowerCase())
  })
})

describe('recognising servers started elsewhere', () => {
  const FX = 'C:\\lib\\38435\\FXServer.exe'
  const proc = (pid: number, ppid: number, exe: string, cmd = '', cwd: string | null = null): Proc => ({ pid, ppid, created: pid, exe, cmd, name: exe.split('\\').at(-1)!, cwd })
  const see = async (procs: Proc[], servers: ServerRecord[]) => {
    const killed: number[] = []
    const { sup } = await rig(servers, {}, { snapshot: async () => new Snapshot(procs), killTree: async (t) => { killed.push(t.pid); return true } })
    await sup.observe()
    return { sup, killed }
  }
  it('uses the start script that launched it', async () => {
    const { sup, killed } = await see(
      [proc(1, 0, 'C:\\Windows\\System32\\cmd.exe', 'cmd /c ""C:\\srv\\a\\start.bat" "'), proc(2, 1, FX, `"${FX}" +exec server.cfg`)],
      [server('a', 'C:\\srv\\a'), server('b', 'C:\\srv\\b')]
    )
    expect(sup.state('a')).toMatchObject({ status: 'external', pid: 2 })
    expect(sup.state('b').status).toBe('stopped')
    await sup.stop('a')
    expect(killed).toEqual([2])
  })
  it('is not fooled by a folder whose name starts the same', async () => {
    const { sup } = await see([proc(1, 0, 'C:\\Windows\\System32\\cmd.exe', '"C:\\srv\\ab\\start.bat"'), proc(2, 1, FX)], [server('a', 'C:\\srv\\a')])
    expect(sup.state('a').status).toBe('unknown')
  })
  it('calls an unidentifiable FXServer unknown for every candidate and never stops it', async () => {
    const { sup, killed } = await see([proc(2, 1, FX, '+exec server.cfg')], [server('a', 'C:\\srv\\a'), server('b', 'C:\\srv\\b')])
    expect([sup.state('a').status, sup.state('b').status]).toEqual(['unknown', 'unknown'])
    expect(sup.isDown('a')).toBe(false)
    await expect(sup.stop('a')).rejects.toThrow('will not stop')
    expect(killed).toEqual([])
  })
  it('finds a manager by its outermost process and sees its game server', async () => {
    const exe = 'C:\\harbour\\fxmanager.exe'
    const harbour = server('harbour', 'C:\\harbour', { launch: { type: 'program', exe, args: [], cwd: 'C:\\harbour', env: {}, data: null, build: '38435', panelUrl: null } })
    const { sup } = await see([proc(5, 1, exe), proc(6, 5, exe), proc(7, 6, FX)], [harbour, server('a', 'C:\\srv\\a')])
    expect(sup.state('harbour')).toMatchObject({ status: 'external', pid: 5, game: true })
    expect(sup.state('a').status).toBe('stopped')
  })
  it('recognises a server by its working folder, whatever build it runs from', async () => {
    const { sup } = await see([proc(2, 1, 'D:\\other\\FXServer.exe', '+exec server.cfg', 'C:\\srv\\a\\')], [server('a', 'C:\\srv\\a'), server('b', 'C:\\srv\\b')])
    expect([sup.state('a').status, sup.state('b').status]).toEqual(['external', 'stopped'])
  })
  it('ignores an FXServer only when its working folder is provably not ours', async () => {
    const [ours, elsewhere] = [await tmp(), await tmp()]
    const at = async (p: Proc) => (await see([p], [server('a', ours)])).sup.state('a').status
    expect(await at(proc(2, 1, FX, '+exec server.cfg', elsewhere))).toBe('stopped')
    expect(await at(proc(2, 1, FX, '+exec server.cfg', 'D:\\not\\there'))).toBe('unknown')
    // Its build lives in the server's own folder, though it was started from somewhere else.
    expect(await at(proc(2, 1, join(ours, 'server', 'FXServer.exe'), '', elsewhere))).toBe('unknown')
    const link = join(elsewhere, 'link')
    await symlink(ours, link, 'junction')
    expect(await at(proc(2, 1, FX, '+exec server.cfg', link))).toBe('external')
    expect(await at(proc(2, 1, FX, `${FX} +set citizen_dir C:\\lib\\38435\\citizen +exec ${join(ours, 'server.cfg')} +set x 1`, elsewhere))).toBe('external')
    expect(await at(proc(2, 1, FX, `${FX} +set root ${ours} +set x 1`, elsewhere))).toBe('external')
  })
  it('tells a worktree server from the parent it sits in, by folder and by cfg path', async () => {
    const tree = server('w', 'C:\\srv\\p\\trees\\w', { worktree: { parentId: 'p', repo: 'C:\\srv\\p\\.git' } })
    const all = [server('p', 'C:\\srv\\p'), tree]
    const states = async (p: Proc, servers = all) => {
      const { sup } = await see([p], servers)
      return servers.map((s) => sup.state(s.id).status)
    }
    expect(await states(proc(2, 1, FX, '+exec server.cfg', 'C:\\srv\\p\\trees\\w\\data'))).toEqual(['stopped', 'external'])
    expect(await states(proc(2, 1, FX, '+exec server.cfg', 'C:\\srv\\p\\data'))).toEqual(['external', 'stopped'])
    expect(await states(proc(2, 1, FX, `${FX} +exec "C:\\srv\\p\\trees\\w\\server.cfg"`, 'D:\\not\\there'))).toEqual(['stopped', 'external'])
    expect(await states(proc(2, 1, FX, '+set motorpool_id p', 'C:\\srv\\p\\trees\\w'))).toEqual(['external', 'stopped'])
    // It runs in one and reads from the other, so either could be meant.
    expect(await states(proc(2, 1, FX, `${FX} +exec "C:\\srv\\p\\server.cfg"`, 'C:\\srv\\p\\trees\\w'))).toEqual(['unknown', 'unknown'])
    // Motorpool does not know this worktree, so all it can say is whose folder it is in.
    expect(await states(proc(2, 1, FX, '', 'C:\\srv\\p\\trees\\other'))).toEqual(['external', 'stopped'])
  })
  it('is not misled by an old script window that now runs another server', async () => {
    const cmd = proc(1, 0, 'C:\\Windows\\System32\\cmd.exe', 'cmd /k "C:\\srv\\a\\start.bat"')
    const both = [server('a', 'C:\\srv\\a'), server('b', 'C:\\srv\\b')]
    for (const fx of [proc(2, 1, FX, '+exec server.cfg', 'C:\\srv\\b\\server-data'), proc(2, 1, FX, '+set motorpool_id b', 'C:\\srv\\a')]) {
      const { sup } = await see([cmd, fx], both)
      expect([sup.state('a').status, sup.state('b').status]).toEqual(['stopped', 'external'])
    }
  })
  it('treats an FXServer Windows hides from us as possibly any server', async () => {
    const { sup } = await see([{ ...proc(2, 1, FX), exe: null }], [server('a', 'C:\\srv\\a')])
    expect(sup.state('a').status).toBe('unknown')
  })
  it('does not guess between two servers that share one manager', async () => {
    const exe = 'C:\\m\\fxmanager.exe'
    const m = (id: string) => server(id, `C:\\${id}`, { launch: { type: 'program', exe, args: [], cwd: 'C:\\m', env: {}, data: null, build: null, panelUrl: null } })
    const { sup } = await see([proc(5, 1, exe), proc(6, 5, exe)], [m('p'), m('q')])
    expect(sup.state('p')).toEqual({ status: 'unknown', pids: [5] })
    expect(sup.isDown('q')).toBe(false)
  })
  it('ignores a reused parent pid', () => {
    const child = { ...proc(9, 4, FX), created: 100 }
    expect(new Snapshot([{ ...proc(4, 0, 'x'), created: 200 }, child]).parent(child)).toBeUndefined()
  })
})
