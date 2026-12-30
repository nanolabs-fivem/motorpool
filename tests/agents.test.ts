import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { agentInstructions, agentTools } from '@shared/agents'
import { contract } from '@shared/contract'
import { Snapshot, type ProcIdentity } from '../src/main/core/processes'
import { addServer, allow, ask, statusOf, until } from './helpers/agents'
import { fakeFx, git, harness } from './helpers/app'
import { harbour, named } from './helpers/harbour'

const ACTIONS = ['start_server', 'stop_server', 'restart_server'] as const
const refused = (code: string, text = '') => ({ ok: false, error: { code, message: expect.stringContaining(text) } })

describe('what agents may ask for', () => {
  it('is exactly these five tools', () => {
    expect(Object.entries(agentTools).map(([name, t]) => [name, t.access, t.annotations.readOnlyHint ?? false, t.annotations.destructiveHint ?? false])).toEqual([
      ['list_servers', 'read', true, false],
      ['read_console', 'read', true, false],
      ['start_server', 'control', false, false],
      ['stop_server', 'control', false, true],
      ['restart_server', 'control', false, true]
    ])
  })
  it('never includes a method of the UI, whatever the access', async () => {
    const x = await harness()
    await allow(x, 'control')
    for (const method of [...Object.keys(contract), 'toString', '__proto__', 'constructor']) expect(await ask(x, method, { id: 'a', folder: x.dir })).toMatchObject(refused('bad-request'))
  })
  it('is refused by the app itself: all when off, actions when reading', async () => {
    const x = await harness(undefined, { command: fakeFx })
    const { id } = await addServer(x, 'a', 30151)
    const inputs = { list_servers: { folder: x.dir }, read_console: { server: id }, start_server: { server: id, folder: x.dir }, stop_server: { server: id, folder: x.dir }, restart_server: { server: id, folder: x.dir } }
    const codes = async () => Promise.all(Object.entries(inputs).map(async ([tool, input]) => { const r = await ask(x, tool, input); return r.ok ? 'ok' : r.error.code }))
    expect((await x.h['settings.get'](undefined)).agents).toBe('off')
    expect(await codes()).toEqual(['off', 'off', 'off', 'off', 'off'])
    await allow(x, 'read')
    expect(await codes()).toEqual(['ok', 'ok', 'read-only', 'read-only', 'read-only'])
    expect(statusOf(x, id)).toBe('stopped')
    await allow(x, 'control')
    expect(await ask(x, 'start_server', inputs.start_server)).toMatchObject({ ok: true, value: { server: { id, name: 'a' }, status: 'running', port: 30151, reason: null } })
    await x.app.close()
  })
  it('stays as set when another setting is saved', async () => {
    const x = await harness()
    await allow(x, 'read')
    const saved = await x.h['settings.update'](contract['settings.update'].input.parse({ stopGraceSeconds: 5 }))
    expect(saved).toMatchObject({ agents: 'read', stopGraceSeconds: 5 })
  })
  it('gets a plain answer to requests from another version and to nonsense', async () => {
    const x = await harness()
    await allow(x, 'control')
    expect(await x.app.answerAgent({ v: 2, tool: 'list_servers' })).toMatchObject(refused('version', 'Restart this session'))
    for (const bad of [null, 1, 'x', [], {}, { v: 1 }, { v: 1, tool: 'list_servers', cwd: 'C:\\', input: null }, { v: 1, tool: 'list_servers', cwd: 'C:\\', input: { folder: '\\\\host\\share' } }]) expect(await x.app.answerAgent(bad)).toMatchObject(refused('invalid'))
  })
})

describe('a model that does not know the tools yet', () => {
  it('is told what they need in as much as Codex shows', () => expect(agentInstructions.length).toBeLessThan(240))
  it('can list without a folder, and hears which one was used', async () => {
    const x = await harness()
    await allow(x, 'read')
    const { id, rootDir } = await addServer(x, 'a', 30165)
    expect(await ask(x, 'list_servers', {}, rootDir)).toMatchObject({ ok: true, value: { folder: rootDir, here: { id } } })
    expect(await ask(x, 'list_servers', { folder: x.dir }, rootDir)).toMatchObject({ ok: true, value: { folder: x.dir, here: null } })
  })
  it('must name server and folder to act, and is told how to', async () => {
    const x = await harness()
    await allow(x, 'control')
    const { id } = await addServer(x, 'a', 30166)
    for (const tool of ACTIONS) {
      for (const folder of [undefined, null, '/c/project', 'project', '\\\\host\\share']) expect(await ask(x, tool, { server: id, folder })).toMatchObject(refused('invalid', 'Call again with "folder": the full Windows path'))
      expect(await ask(x, tool, { folder: x.dir })).toMatchObject(refused('invalid', 'Call again with "server": the id or exact name'))
    }
    expect(statusOf(x, id)).toBe('stopped')
  })
})

describe('picking the server', () => {
  it('needs an id or a name only one server has, and an id beats a name', async () => {
    const x = await harness()
    await allow(x, 'read')
    const [a, b] = [await addServer(x, 'a', 30152, { name: 'Same' }), await addServer(x, 'b', 30153, { name: 'Same' })]
    const twin = await ask(x, 'read_console', { server: 'Same' })
    expect(twin).toMatchObject(refused('ambiguous', a.id))
    expect(twin).toMatchObject(refused('ambiguous', b.id))
    await x.h['servers.update']({ id: b.id, patch: { name: a.id } })
    expect(await ask(x, 'read_console', { server: a.id })).toMatchObject({ ok: true, value: { server: { id: a.id } } })
    expect(await ask(x, 'read_console', { server: 'nope' })).toMatchObject(refused('no-server'))
  })
  it('says which server a folder runs as', async () => {
    const x = await harness()
    await allow(x, 'read')
    const { id } = await addServer(x, 'a', 30154)
    await mkdir(join(x.dir, 'a', 'sub'))
    await mkdir(join(x.dir, 'ab'))
    expect(await ask(x, 'list_servers', { folder: join(x.dir, 'A', 'sub') })).toMatchObject({ value: { here: { id }, note: null } })
    expect(await ask(x, 'list_servers', { folder: join(x.dir, 'ab') })).toMatchObject({ value: { here: null, note: 'This folder is not part of a server in Motorpool.' } })
    expect(await ask(x, 'list_servers', { folder: join(x.dir, 'gone') })).toMatchObject(refused('no-folder'))
  })
})

describe('working in a git worktree', () => {
  /** The parent runs, and must still be the same process after whatever an agent tried. */
  const rig = async (port: number) => {
    const x = await harness(undefined, { command: fakeFx })
    const d = await harbour(x)
    await writeFile(join(d.data, 'configs', 'networking.cfg'), `endpoint_add_tcp "0.0.0.0:${port}"\n`)
    await allow(x, 'control')
    await x.h['servers.start']({ id: d.parent.id })
    await until(() => statusOf(x, d.parent.id) === 'running')
    const pid = () => (x.app.supervisor.state(d.parent.id) as { pid: number }).pid
    const before = pid()
    const parentIsSafe = async (folder: string, cwd: string, text = '') => {
      for (const tool of ACTIONS) expect(await ask(x, tool, { server: d.parent.id, folder }, cwd), `${tool} ${folder} ${cwd}`).toMatchObject(refused('other-checkout', text))
      expect([statusOf(x, d.parent.id), pid()]).toEqual(['running', before])
    }
    return { x, d, parentIsSafe }
  }
  it('never reaches the parent from an unregistered worktree inside it, wherever the session began', async () => {
    const { x, d, parentIsSafe } = await rig(30155)
    const deep = join(d.ferry, 'server-data', 'resources')
    await parentIsSafe(deep, deep, 'not a server in Motorpool')
    await parentIsSafe(deep, d.repo)
    await parentIsSafe(d.repo, deep)
    expect(await ask(x, 'list_servers', { folder: deep })).toMatchObject({ value: { here: null, note: 'This folder is a git worktree of Harbour, but not a server in Motorpool.' } })

    // Through a link, from a repository cloned into the worktree, and after git lost its record of the worktree.
    const link = join(x.dir, 'link')
    await symlink(d.ferry, link, 'junction')
    await parentIsSafe(link, d.repo)
    const nested = join(deep, 'own')
    await mkdir(nested, { recursive: true })
    await git(nested, 'init', '-q')
    await parentIsSafe(nested, d.repo)
    await rm(join(d.repo, '.git', 'worktrees', 'ferry'), { recursive: true })
    await parentIsSafe(deep, d.repo)

    // From the parent's own checkout it still works, and reading is never limited.
    expect(await ask(x, 'read_console', { server: 'Harbour' }, deep)).toMatchObject({ ok: true })
    expect(await ask(x, 'stop_server', { server: 'Harbour', folder: d.data }, d.repo)).toMatchObject({ ok: true, value: { status: 'stopped' } })
    await x.app.close()
  })
  it('acts on the server made from the worktree, and only on that one', async () => {
    const { x, d, parentIsSafe } = await rig(30156)
    await d.pick({ port: 30157 })
    const own = await named(x, 'Ferry')
    await parentIsSafe(d.ferry, d.repo, `Use Ferry (${own.id})`)
    await parentIsSafe(d.repo, d.ferry)
    expect(await ask(x, 'list_servers', { folder: join(d.ferry, 'server-data') })).toMatchObject({ value: { here: { id: own.id }, note: null } })
    // A subagent in the worktree, whose session began in the parent.
    expect(await ask(x, 'start_server', { server: 'Ferry', folder: d.ferry }, d.repo)).toMatchObject({ ok: true, value: { server: { id: own.id, rootDir: d.ferry }, status: 'running', port: 30157 } })

    const inner = join(d.ferry, '.claude', 'worktrees', 'inner')
    await git(d.ferry, 'worktree', 'add', '-q', '-b', 'inner', inner)
    for (const tool of ACTIONS) expect(await ask(x, tool, { server: own.id, folder: inner }, d.repo)).toMatchObject(refused('other-checkout'))
    await parentIsSafe(inner, d.repo)
    expect(await ask(x, 'list_servers', { folder: inner })).toMatchObject({ value: { here: null, note: expect.stringContaining('git worktree of Harbour') } })
    expect(statusOf(x, own.id)).toBe('running')
    await x.app.close()
  })
  it('refuses when it cannot tell where the session began', async () => {
    const x = await harness()
    await allow(x, 'control')
    const { id } = await addServer(x, 'a', 30158)
    for (const cwd of ['\\\\host\\share', '']) expect(await ask(x, 'list_servers', {}, cwd)).toMatchObject(refused('no-folder'))
    for (const cwd of ['\\\\host\\share', '', join(x.dir, 'gone')]) expect(await ask(x, 'start_server', { server: id, folder: x.dir }, cwd)).toMatchObject(refused('no-folder'))
  })
})

describe('starting and stopping', () => {
  it('refuses what Motorpool did not start, programs, and code nobody trusted', async () => {
    const killed: ProcIdentity[] = []
    const procs: ConstructorParameters<typeof Snapshot>[0] = []
    const x = await harness(undefined, { command: fakeFx, table: { snapshot: async () => new Snapshot([...procs]), killTree: async (t) => { killed.push(t); return true } } })
    await allow(x, 'control')
    const a = await addServer(x, 'a', 30159)
    const program = await addServer(x, 'p', 30160, { launch: { type: 'program', exe: process.execPath, args: [], cwd: x.dir, env: {}, data: null, build: null, panelUrl: null } })
    const stop = (server: string, tool = 'stop_server') => ask(x, tool, { server, folder: x.dir })

    expect(await stop(a.id)).toMatchObject(refused('not-running'))
    expect(await stop(a.id, 'restart_server')).toMatchObject(refused('not-running'))
    procs.push({ pid: 5, ppid: 0, created: 1, exe: join(x.artifactsDir, '38435', 'FXServer.exe'), cmd: '', name: 'FXServer.exe', cwd: a.rootDir })
    // Started elsewhere after our last look: the check still sees it as stopped, so the supervisor has to refuse.
    await expect(x.app.supervisor.stop(a.id, { ownOnly: true })).rejects.toThrow('not running under Motorpool')
    await expect(x.app.supervisor.restart(a.id, { ownOnly: true })).rejects.toThrow('not running under Motorpool')
    await x.app.observe()
    expect(statusOf(x, a.id)).toBe('external')
    for (const tool of ['stop_server', 'restart_server']) expect(await stop(a.id, tool)).toMatchObject(refused('not-ours', 'did not start'))
    expect(await stop(a.id, 'start_server')).toMatchObject(refused('running'))
    expect(killed).toEqual([])
    procs.pop()

    await x.h['servers.start']({ id: program.id })
    for (const tool of ['stop_server', 'restart_server']) expect(await stop(program.id, tool)).toMatchObject(refused('not-ours', 'by force'))
    expect(x.app.supervisor.isDown(program.id)).toBe(false)

    const cloned = join(x.dir, 'cloned')
    await mkdir(cloned)
    x.app.servers().push({ ...x.app.servers()[0]!, id: 'cloned', name: 'cloned', rootDir: cloned, trusted: false })
    expect(await stop('cloned', 'start_server')).toMatchObject(refused('untrusted', 'Ask them to start it in Motorpool'))
    await x.app.close()
  })
  it('two agents restarting at once end in one running server, and the console says who did it', async () => {
    let spawned = 0
    const x = await harness(undefined, { command: (real) => (spawned++, fakeFx!(real)) })
    await allow(x, 'control')
    const { id } = await addServer(x, 'a', 30161)
    const go = (tool: string) => ask(x, tool, { server: id, folder: x.dir })
    const starts = await Promise.all([go('start_server'), go('start_server')])
    for (const r of starts) expect(r).toMatchObject({ ok: true, value: { status: 'running' } })
    expect(spawned).toBe(1)
    const after = (starts[0] as { value: { next: string } }).value.next
    for (const r of await Promise.all([go('restart_server'), go('restart_server')])) expect(r).toMatchObject({ ok: true, value: { status: 'running' } })
    expect(spawned).toBe(2)
    const seen = await ask(x, 'read_console', { server: id, after })
    expect(seen).toMatchObject({ ok: true, value: { status: 'running', missed: true } })
    expect((seen as any).value.lines).toContain(`Restarted by an agent in ${x.dir}.`)
    expect(await go('stop_server')).toMatchObject({ ok: true, value: { status: 'stopped' } })
    await x.app.close()
  })
  it('answers in time while a slow start goes on, and tells the console when it fails later', async () => {
    let release = () => {}
    const slow = new Promise<void>((r) => (release = r))
    let isSlow = false
    const x = await harness(undefined, { command: fakeFx, agentWaitMs: 300, table: { snapshot: async () => (isSlow && (await slow), new Snapshot([])), killTree: async () => true } })
    await allow(x, 'control')
    const { id } = await addServer(x, 'a', 30162)
    isSlow = true
    const reply = await ask(x, 'start_server', { server: id, folder: x.dir })
    expect(reply).toMatchObject({ ok: true, value: { status: 'stopped', reason: null } })
    await rm(join(x.dir, 'a', 'server.cfg'))
    release()
    await until(async () => (await x.h['servers.console']({ id })).some((l) => l.text.includes('asked for this and it failed')))
    expect(x.app.supervisor.isDown(id)).toBe(true)
  })
})

it('reads a console in steps, without typed commands or colours', async () => {
  const x = await harness(undefined, { command: fakeFx })
  await allow(x, 'read')
  const [{ id }, other] = [await addServer(x, 'a', 30163), await addServer(x, 'b', 30164)]
  const print = (text: string, stream: 'out' | 'in' = 'out') => x.app.supervisor['write'](id, stream, text)
  const read = async (input: object = {}) => (await ask(x, 'read_console', { server: id, ...input }) as { value: { lines: string[]; next: string; missed: boolean } }).value
  expect(await read()).toMatchObject({ lines: [], missed: false })
  const start = (await read()).next
  for (const text of ['one', '\u001b[31mtwo\u001b[0m\u0007', 'three']) print(text)
  print('typed_secret', 'in')
  print('four')
  expect(await read({ limit: 2 })).toMatchObject({ lines: ['three', 'four'], missed: false })
  const first = await read({ after: start, limit: 3 })
  expect(first).toMatchObject({ lines: ['one', 'two', 'three'], missed: false })
  const second = await read({ after: first.next })
  expect(second).toMatchObject({ lines: ['four'], missed: false })
  expect(await read({ after: second.next })).toMatchObject({ lines: [], next: second.next, missed: false })
  // From another server, or from before the app restarted.
  for (const after of [second.next.replace(id, other.id), `old.${id}.3`, 'junk']) expect(await read({ after })).toMatchObject({ lines: ['one', 'two', 'three', 'four'], missed: true })

  for (let i = 0; i < 5600; i++) print(String(i).padEnd(4000, '.'))
  const gone = await read({ after: second.next, limit: 500 })
  expect(gone.missed).toBe(true)
  expect(gone.lines).toHaveLength(5)
  expect((await read({ limit: 500 })).lines.at(-1)).toMatch(/^5599/)
})
