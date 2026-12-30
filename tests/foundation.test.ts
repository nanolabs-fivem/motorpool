import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { Job } from '@shared/domain'
import { isInside } from '../src/main/core/fsx'
import { Jobs } from '../src/main/core/jobs'
import { JsonFile } from '../src/main/core/store'
import { Vault } from '../src/main/core/vault'
import { tmp } from './helpers/tmp'

const List = z.array(z.string())

describe('JsonFile', () => {
  it('serialises concurrent updates without losing any', async () => {
    const path = join(await tmp(), 'a.json')
    const file = await JsonFile.open(path, List, [], () => {})
    await Promise.all(Array.from({ length: 25 }, (_, i) => file.update((v) => [...v, String(i)])))
    expect((await JsonFile.open(path, List, [], () => {})).get()).toHaveLength(25)
  })
  it('restores the backup, keeps the damaged file and says so', async () => {
    const dir = await tmp()
    const path = join(dir, 'a.json')
    const file = await JsonFile.open(path, List, [], () => {})
    await file.update(() => ['one'])
    await file.update(() => ['one', 'two'])
    await writeFile(path, '{"version":1,"da')
    const notices: string[] = []
    expect((await JsonFile.open(path, List, [], (n) => notices.push(n))).get()).toEqual(['one'])
    expect(notices).toHaveLength(2)
    expect((await readdir(dir)).some((f) => f.includes('damaged'))).toBe(true)
  })
  it('a rejected update leaves the value alone and later updates still run', async () => {
    const file = await JsonFile.open(join(await tmp(), 'a.json'), List, ['x'], () => {})
    await expect(file.update(() => { throw new Error('no') })).rejects.toThrow('no')
    expect(await file.update((v) => [...v, 'y'])).toEqual(['x', 'y'])
  })
})

it('Vault never writes a key in plain text or returns it in a listing', async () => {
  const path = join(await tmp(), 'vault.json')
  const cipher = { encrypt: (s: string) => Buffer.from(s).toString('base64'), decrypt: (s: string) => Buffer.from(s, 'base64').toString() }
  const vault = await Vault.open(path, cipher, () => {})
  const info = await vault.addKey('Main', 'cfxk_secretsecret1234')
  expect(await readFile(path, 'utf8')).not.toContain('secretsecret')
  expect(JSON.stringify(vault.listKeys())).not.toContain('secretsecret')
  expect(vault.revealKey(info.id)).toBe('cfxk_secretsecret1234')
})

describe('isInside', () => {
  it.each([
    ['C:\\a\\b', 'c:\\A', true],
    ['C:\\a', 'C:\\a\\', true],
    ['C:\\ab', 'C:\\a', false],
    ['C:\\a\\..\\b', 'C:\\a', false]
  ])('%s in %s: %s', (child, parent, expected) => expect(isInside(child, parent)).toBe(expected))
})

describe('Jobs', () => {
  const spec = (steps: Parameters<Jobs['start']>[0]['steps']) => ({ kind: 'create' as const, title: 't', lock: 'l', steps, resultId: 'r' })

  it('undoes the failed step and earlier ones in reverse, never later ones', async () => {
    const log: string[] = []
    const step = (n: string, fail = false) => ({
      title: n,
      run: async () => { if (fail) throw new Error('boom') },
      undo: async () => void log.push(n)
    })
    const jobs = new Jobs(() => {})
    const job = await jobs.wait(jobs.start(spec([step('a'), step('b'), step('c', true), step('d')])))
    expect(log).toEqual(['c', 'b', 'a'])
    expect(job).toMatchObject({ status: 'failed', error: 'boom', resultId: null })
    expect(job.steps.map((s) => s.status)).toEqual(['undone', 'undone', 'failed', 'pending'])
  })
  it('reports what it could not undo', async () => {
    const jobs = new Jobs(() => {})
    const job = await jobs.wait(jobs.start(spec([{ title: 'a', run: async () => { throw new Error('x') }, undo: async () => { throw new Error('locked') } }])))
    expect(job.error).toContain('Could not undo "a": locked')
  })
  it('cancels, undoes, and refuses overlapping locks', async () => {
    const seen: Job[] = []
    let undone = false
    const jobs = new Jobs((j) => seen.push(j))
    const id = jobs.start(spec([{ title: 'a', run: ({ signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('x')))), undo: async () => { undone = true } }]))
    expect(() => jobs.start(spec([]))).toThrow('already in progress')
    await new Promise((r) => setTimeout(r, 5))
    jobs.cancel(id)
    expect(await jobs.wait(id)).toMatchObject({ status: 'cancelled', error: null })
    expect(undone).toBe(true)
    expect(jobs.busy).toBe(false)
  })
})
