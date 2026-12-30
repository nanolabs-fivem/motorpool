import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { argsForRun, buildRunCfgs, databaseIn, factsOf, readCfgTree, readCfgTreeFrom, rewriteCfgTree, tokenize } from '../src/main/core/cfg'
import { tmp } from './helpers/tmp'

async function data(files: Record<string, string>): Promise<string> {
  const dir = await tmp()
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true })
    await writeFile(join(dir, name), text)
  }
  return dir
}

it('tokenises quotes and comments', () => {
  expect(tokenize('set x "a # b // c" # note').map((t) => t.text)).toEqual(['set', 'x', 'a # b // c'])
  expect(tokenize('exec"a.cfg"# why').map((t) => t.text)).toEqual(['exec', 'a.cfg'])
  expect(tokenize('exec a.cfg // why').map((t) => t.text)).toEqual(['exec', 'a.cfg'])
})
it.each([
  ['mysql://root:p@ss@localhost:3306/harbour-rp?charset=utf8mb4', 'harbour-rp'],
  ['mysql://root@localhost/x', 'x'],
  ['mysql://localhost', null],
  ['server=127.0.0.1;database=esx;userid=root;password=x', 'esx']
])('reads the database name from %s', (c, db) => expect(databaseIn(c)).toBe(db))

describe('cfg tree', () => {
  it('follows exec, tolerates missing files and loops', async () => {
    const dir = await data({
      'server.cfg': 'exec ./configs/net.cfg\nexec ./configs/gone.cfg\nsv_hostname "^1Dev"',
      'configs/net.cfg': 'endpoint_add_tcp "0.0.0.0:30120"\nendpoint_add_udp "0.0.0.0:30120"\nexec server.cfg'
    })
    const tree = await readCfgTree(dir, 'server.cfg')
    expect(factsOf(tree)).toMatchObject({ ports: [30120], hostname: 'Dev' })
    expect(tree.missing).toEqual([join('configs', 'gone.cfg').replace('\\', '/')])
  })
  it('never opens network, absolute, escaping or linked-out paths', async () => {
    const outside = await data({ 'x.cfg': 'sv_hostname leaked' })
    const dir = await data({ 'server.cfg': 'exec \\\\evil\\share\\x.cfg\nexec "C:/x.cfg"\nexec ../x.cfg\nexec link/x.cfg' })
    await symlink(outside, join(dir, 'link'), 'junction')
    const tree = await readCfgTree(dir, 'server.cfg')
    expect(tree.refused).toHaveLength(4)
    expect(factsOf(tree).hostname).toBeNull()
  })
  it('rewrites ports and drops secrets in whichever file they live, leaving the rest byte for byte', async () => {
    const dir = await data({
      'server.cfg': '# hi\r\nexec a.cfg\r\nensure  chat\r\n',
      'a.cfg': 'endpoint_add_tcp "127.0.0.1:30120" # tcp\r\nset mysql_connection_string "mysql://root:x@localhost/live"\r\nsv_licenseKey old_key_value\r\n'
    })
    const tree = await readCfgTree(dir, 'server.cfg')
    await rewriteCfgTree(tree, { port: 30125, dropKey: true, dropConnection: true })
    expect(await readFile(join(dir, 'a.cfg'), 'utf8')).toBe(
      'endpoint_add_tcp "127.0.0.1:30125" # tcp\r\n# Connection string removed by Motorpool. See motorpool.cfg.\r\n# Licence key moved to motorpool.cfg by Motorpool.\r\n'
    )
    expect(await readFile(join(dir, 'server.cfg'), 'utf8')).toBe('# hi\r\nexec a.cfg\r\nensure  chat\r\n')
  })
  it('removes a connection string when the copy gets no database', async () => {
    const dir = await data({ 'server.cfg': 'set mysql_connection_string "mysql://root:x@localhost/live"' })
    await rewriteCfgTree(await readCfgTree(dir, 'server.cfg'), { port: 1, dropKey: false, dropConnection: true })
    expect(factsOf(await readCfgTree(dir, 'server.cfg')).databases).toEqual([])
    expect(await readFile(join(dir, 'server.cfg'), 'utf8')).not.toContain('live')
  })
})

describe('run cfgs of a worktree server', () => {
  const LIVE = 'mysql://root:pw@localhost/live'
  const own = { port: 30200, hasKey: true, privateCfg: 'C:\\my app\\motorpool.cfg', dir: 'C:\\my app\\run' }
  const build = async (worktree: Record<string, string>, parent: Record<string, string> = {}, over: Partial<typeof own> = {}) => {
    const dirs = [await data(worktree), await data(parent)]
    const run = buildRunCfgs(await readCfgTreeFrom(dirs, ['server.cfg']), ['server.cfg'], { ...own, ...over })
    return { ...run, dirs, text: Object.entries(run.files).filter(([name]) => name !== 'main.cfg').map(([, text]) => text).join('\n') }
  }

  it('takes ignored files from the parent, drops ports and logins, points exec at the copies and edits nothing', async () => {
    const files = {
      'server.cfg': '# Harbour\r\nexec ./configs/networking.cfg\r\nexec ./configs/secrets.cfg; set a 1\r\nexec configs/gone.cfg\r\nensure core\r\n',
      'configs/networking.cfg': 'endpoint_add_tcp "0.0.0.0:30120"\nendpoint_add_udp "0.0.0.0:30120"\n'
    }
    const secrets = `sv_licenseKey cfxk_parent1\nset mysql_connection_string "${LIVE}"\nset harbour_phone:key abc\n`
    const run = await build(files, { 'configs/secrets.cfg': secrets, 'configs/networking.cfg': 'endpoint_add_tcp "0.0.0.0:1"' })
    expect(run.problems).toEqual([])
    expect(run.files['main.cfg']).toBe('endpoint_add_tcp "127.0.0.1:30200"\nendpoint_add_udp "127.0.0.1:30200"\nexec "C:/my app/motorpool.cfg"\nexec "C:/my app/run/0.cfg"\n')
    expect(run.files['0.cfg']).toBe('# Harbour\r\nexec "C:/my app/run/1.cfg"\r\nexec "C:/my app/run/2.cfg"; set a 1\r\n# Missing file left out by Motorpool.\r\nensure core\r\n')
    expect(run.files['1.cfg']).toBe('# Port left out by Motorpool.\n# Port left out by Motorpool.\n')
    expect(run.files['2.cfg']).toBe('# Licence key left out by Motorpool.\n# Connection string left out by Motorpool.\nset harbour_phone:key abc\n')
    for (const [name, text] of Object.entries(files)) expect(await readFile(join(run.dirs[0]!, name), 'utf8')).toBe(text)
    expect(await readFile(join(run.dirs[1]!, 'configs/secrets.cfg'), 'utf8')).toBe(secrets)
  })
  it("keeps the parent's key when there is no other", async () => {
    expect((await build({ 'server.cfg': 'sv_licenseKey cfxk_parent1' }, {}, { hasKey: false })).text).toContain('cfxk_parent1')
  })
  // Each of these reaches the real FXServer's parser as a working command.
  it.each([
    ['no space before the quote', 'endpoint_add_tcp"0.0.0.0:30120"'],
    ['several on a line', `set a 1;endpoint_add_udp 0.0.0.0:30120;set mysql_connection_string "${LIVE}"`],
    ['a carriage return inside a comment', '# note\rendpoint_add_tcp "0.0.0.0:30120"'],
    ['toggle', `toggle mysql_connection_string "${LIVE}" "${LIVE}"`],
    ['another case and kind of set', `SETR MySQL_ConnectionString '${LIVE}'`]
  ])('leaves out %s', async (_what, line) => {
    const run = await build({ 'server.cfg': line })
    expect(run.text.replace(/^\s*#.*$/gm, '')).not.toMatch(/30120|live/)
    expect(run.problems).toEqual([])
  })
  it.each([
    ['a login under another name', `set my_db "${LIVE}"`, 'name Motorpool does not know'],
    ['a login in another style', 'set my_db "server=localhost;database=live;uid=root"', 'name Motorpool does not know'],
    ['a stored command', 'set x "endpoint_add_tcp 0.0.0.0:30120"\nvstr x', 'Motorpool cannot'],
    ['a file outside', 'exec ../other.cfg', 'outside its server data folder'],
    ['an absolute path', 'exec "C:/harbour/secrets.cfg"', 'outside its server data folder']
  ])('refuses %s, without repeating the value', async (_what, line, reason) => {
    const { problems } = await build({ 'server.cfg': line })
    expect(problems.join()).toContain(reason)
    expect(problems.join()).not.toMatch(/live|root|30120/)
  })
  it('leaves a cfg inside a resource alone, but refuses one that sets a port, itself or through another file', async () => {
    const files = { 'server.cfg': 'exec @core/ok.cfg', 'resources/[a]/core/ok.cfg': 'set x 1' }
    const fine = await build(files)
    expect(fine.problems).toEqual([])
    expect(fine.files['0.cfg']).toBe('exec @core/ok.cfg')
    expect((await build({ ...files, 'resources/[a]/core/ok.cfg': 'endpoint_add_tcp "0.0.0.0:30120"' })).problems.join()).toContain('resources/[a]/core/ok.cfg is run from inside a resource')
    expect((await build({ ...files, 'resources/[a]/core/ok.cfg': 'exec net.cfg', 'net.cfg': 'sv_licenseKey cfxk_x1234567' })).problems.join()).toContain('net.cfg is run from inside a resource')
  })
  it.each([
    ['a control character as a space', 'exec\x1fnet.cfg'],
    ['a block comment FXServer reads past', '  /* exec net.cfg'],
    ['a block comment after a command', 'set a "b" /* exec net.cfg'],
    ['JSON whose quotes hide the end of a command', 'set a {"b":"\\""}; exec net.cfg'],
    ['the same inside a comment, which FXServer looks for only afterwards', '# {"b":"\\""}; exec net.cfg'],
    ['JSON that goes on after its line', 'set a {\n"b":"\\""}; exec net.cfg'],
    ['JSON with escaped quotes and nothing after it', 'set a {"b":"\\"x\\""}'],
    ['JSON left open without an escaped quote', 'set a {\n"b": 1}'],
    ['the same starting in a comment', '# [\n"\\""]; exec net.cfg']
  ])('refuses %s, in its own cfg and in one inside a resource', async (_what, line) => {
    const net = { 'net.cfg': 'endpoint_add_tcp "0.0.0.0:30120"' }
    expect((await build({ ...net, 'server.cfg': `set x 1\n${line}` })).problems.join()).toMatch(/server.cfg line [23] uses/)
    expect((await build({ ...net, 'server.cfg': 'exec @core/x.cfg', 'resources/[a]/core/x.cfg': line })).problems.join()).toMatch(/core\/x.cfg line [12] uses/)
  })
  it('accepts what FXServer reads the same way: tabs, whole-line block comments, escaped quotes and [folders]', async () => {
    const text = '/* exec net.cfg */\n\tset a\t1 # /* x\nset motd "say \\"hi\\" [now]"\nensure [standalone]\nset b "/*"\nset c a/*\n# e.g. [example] "say \\"hi\\""\nsetr d ["money", {"a": [1, 2]}]; set e 1\n'
    expect(await build({ 'server.cfg': text })).toMatchObject({ problems: [], files: { '0.cfg': text } })
    expect(tokenize('set a "x \\"y\\" z" b').map((t) => t.text)).toEqual(['set', 'a', 'x "y" z', 'b'])
  })
  it('refuses a resource cfg it cannot find, and looks for it in linked category folders', async () => {
    const files = { 'server.cfg': 'exec @core/net.cfg' }
    expect((await build(files)).problems.join()).toContain('@core/net.cfg')
    expect((await build({ ...files, 'resources/[a]/core/other.cfg': '' })).problems.join()).toContain('@core/net.cfg')
    const linked = async (inside: boolean) => {
      const dir = await data({ ...files, 'resources/a.txt': '', 'shared/core/net.cfg': 'endpoint_add_tcp "0.0.0.0:30120"' })
      const outside = await data({ 'core/net.cfg': 'set x 1' })
      await symlink(inside ? join(dir, 'shared') : outside, join(dir, 'resources', '[group]'), 'junction')
      // A link back up must not go round for ever.
      await symlink(join(dir, 'resources'), join(dir, 'resources', '[loop]'), 'junction')
      return buildRunCfgs(await readCfgTree(dir, 'server.cfg'), ['server.cfg'], own).problems.join()
    }
    expect(await linked(true)).toContain('is run from inside a resource and sets a port')
    expect(await linked(false)).toContain('outside its server data folder')
  })
  it('refuses a tree it cannot read to the end', async () => {
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`c${i}.cfg`, '']))
    const { problems } = await build({ ...many, 'server.cfg': Object.keys(many).map((n) => `exec ${n}`).join('\n') })
    expect(problems.join()).toContain('more than 200 files')
  })
  it("does not fall back to the parent when the worktree's own file is a link that leads outside", async () => {
    const parent = await data({ 'configs/a.cfg': 'set x 1' })
    const worktree = await data({ 'server.cfg': 'exec configs/a.cfg' })
    await symlink(join(parent, 'configs'), join(worktree, 'configs'), 'junction')
    const tree = await readCfgTreeFrom([worktree, parent], ['server.cfg'])
    expect(tree.refused).toEqual(['configs/a.cfg'])
  })
  it('cleans the command line, and refuses what it cannot', () => {
    expect(argsForRun(['+exec', 'motorpool.cfg', '+set', 'mysql_connection_string', LIVE, '+endpoint_add_tcp', '0.0.0.0:30120', '+set', 'sv_licenseKey', 'x', '+set', 'keep', 'me'])).toEqual({ args: ['+set', 'keep', 'me'], problems: [] })
    expect(argsForRun(['+set', 'other', LIVE]).problems).toHaveLength(1)
    expect(argsForRun(['+set', 'a', 'b" "+exec" "net.cfg']).problems).toHaveLength(1)
    expect(argsForRun(['+set', 'a', 'b\x1fc']).problems).toHaveLength(1)
  })
})
