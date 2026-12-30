import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ConsoleLine } from '@shared/domain'
import { ConsoleLogs, logOf } from '../src/main/core/consolelog'
import { addServer, statusOf, until } from './helpers/agents'
import { fakeFx, harness } from './helpers/app'
import { KEEP, put, tearDown } from './helpers/harbour'
import { tmp } from './helpers/tmp'

const out = (text: string, stream: ConsoleLine['stream'] = 'out'): ConsoleLine => ({ seq: 1, at: 0, stream, text })

it('keeps what each run printed, but no typed commands or notes, and goes with the server', async () => {
  const x = await harness(undefined, { command: fakeFx })
  const { id } = await addServer(x, 'a', 30131)
  const log = logOf(join(x.dir, 'app'), id)
  const runs = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((l) => l.startsWith('state ')).length
  for (const run of [1, 2]) {
    await x.h['servers.start']({ id })
    await until(() => statusOf(x, id) === 'running')
    await x.h['servers.command']({ id, text: 'set secret typed_secret' })
    await until(async () => (await runs()) === run)
    await x.h['servers.stop']({ id })
  }
  const text = await readFile(log, 'utf8')
  expect(text).not.toMatch(/typed_secret|Stopp/)
  const plan = await x.h['servers.planTeardown']({ id, options: KEEP })
  expect(plan.actions.join()).toContain(`Delete its console log from ${join(x.dir, 'app', 'logs')}`)
  await writeFile(log.replace('.log', '.previous.log'), 'old')
  expect(await tearDown(x, id, KEEP)).toMatchObject({ status: 'done' })
  expect([existsSync(log), existsSync(log.replace('.log', '.previous.log'))]).toEqual([false, false])
})
it('moves a full log aside in order, even while something reads it', async () => {
  const dir = await tmp()
  const logs = new ConsoleLogs(dir, (_id, text) => { throw new Error(text) }, 100)
  logs.append('a', [out('é'.repeat(40)), out('\u001b[31mred')])
  await logs.settled()
  const reader = await open(logOf(dir, 'a'))
  logs.append('a', [out('second'.repeat(5), 'err')])
  logs.append('a', [out('typed', 'in'), out('note', 'app'), out('third')])
  await logs.settled()
  await reader.close()
  expect(await readFile(logOf(dir, 'a').replace('.log', '.previous.log'), 'utf8')).toBe(`${'é'.repeat(40)}\n\u001b[31mred\n`)
  expect(await readFile(logOf(dir, 'a'), 'utf8')).toBe(`${'second'.repeat(5)}\nthird\n`)
})
it('says once per run that it cannot write, and leaves the server running', async () => {
  const x = await harness(undefined, { command: fakeFx })
  const { id } = await addServer(x, 'a', 30132)
  await writeFile(join(x.dir, 'app', 'logs'), 'in the way')
  const told = async () => (await x.h['servers.console']({ id })).filter((l) => l.stream === 'app' && l.text.includes('console log could not be written')).length
  for (let run = 0; run < 2; run++) {
    await x.h['servers.start']({ id })
    await until(async () => statusOf(x, id) === 'running' && (await told()) > 0)
    x.app.supervisor['write'](id, 'out', 'more')
    await new Promise((r) => setTimeout(r, 200))
    expect(await told()).toBe(1)
    expect(statusOf(x, id)).toBe('running')
    await x.h['servers.stop']({ id })
  }
})

/** Opens a file as some editors do, so that Windows refuses to delete it. Node itself always allows that. */
const hold = async (path: string) => {
  const child = spawn('powershell.exe', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${path}', 'Open', 'Read', 'ReadWrite'); 'held'; [Console]::In.ReadLine()`], { windowsHide: true })
  await new Promise((r) => child.stdout.once('data', r))
  return () => new Promise((r) => (child.once('close', r), child.stdin.end()))
}
it('finishes a teardown when a program holds the log, says which file is left, and removes it at the next launch', async () => {
  const x = await harness()
  const [gone, kept] = [await addServer(x, 'a', 30133), await addServer(x, 'b', 30134)]
  const logs = join(x.dir, 'app', 'logs')
  await put(logs, Object.fromEntries([`${gone.id}.log`, `${gone.id}.previous.log`, `${kept.id}.log`, `${kept.id}.previous.log`, 'notes.txt', 'my own.log', 'x.old.log'].map((name) => [name, ''])))
  const release = await hold(join(logs, `${gone.id}.log`))
  await x.h['app.notices'](undefined)
  expect(await tearDown(x, gone.id, KEEP)).toMatchObject({ status: 'done', error: null })
  expect((await x.h['servers.list'](undefined)).map((s) => s.id)).toEqual([kept.id])
  expect(await x.h['app.notices'](undefined)).toEqual([expect.stringContaining(join(logs, `${gone.id}.log`))])
  expect(await readdir(logs)).not.toContain(`${gone.id}.previous.log`)

  // Still held: the launch goes on, and says so again.
  const second = await harness(x.dir)
  expect(await second.h['app.notices'](undefined)).toEqual([expect.stringContaining(`${gone.id}.log`)])
  await release()
  const third = await harness(x.dir)
  expect(await third.h['app.notices'](undefined)).toEqual([])
  expect((await readdir(logs)).sort()).toEqual([`${kept.id}.log`, `${kept.id}.previous.log`, 'my own.log', 'notes.txt', 'x.old.log'].sort())
})
it.each(['damaged, with a backup', 'damaged, without one', 'gone'])('never removes logs when the server list was %s, not even at later launches', async (how) => {
  const x = await harness()
  const [a, b] = [await addServer(x, 'a', 30135), await addServer(x, 'b', 30136)]
  const [logs, list] = [join(x.dir, 'app', 'logs'), join(x.dir, 'app', 'servers.json')]
  await put(logs, { [`${a.id}.log`]: '', [`${b.id}.log`]: '' })
  if (how !== 'damaged, with a backup') await rm(`${list}.bak`)
  if (how === 'gone') await rm(list)
  else await writeFile(list, '{"version":1,"da')
  for (let launch = 0; launch < 3; launch++) {
    const next = await harness(x.dir)
    expect((await readdir(logs)).sort()).toEqual([`${a.id}.log`, `${b.id}.log`].sort())
    // The list is written again, and from now on looks sound.
    if (launch === 0) await addServer(next, 'c', 30137)
  }
})
it('leaves even a log it still has to delete while the server list cannot be trusted', async () => {
  const x = await harness()
  await addServer(x, 'a', 30138)
  const b = await addServer(x, 'b', 30139)
  const log = join(x.dir, 'app', 'logs', `${b.id}.log`)
  await put(x.dir, { [join('app', 'logs', `${b.id}.log`)]: '', [join('app', 'left-logs.json')]: JSON.stringify({ version: 1, data: [b.id] }), [join('app', 'servers.json')]: '{"da' })
  const next = await harness(x.dir)
  expect((await next.h['servers.list'](undefined)).map((s) => s.name)).toEqual(['a'])
  expect(existsSync(log)).toBe(true)
  await harness(x.dir)
  expect(existsSync(log)).toBe(false)
})
