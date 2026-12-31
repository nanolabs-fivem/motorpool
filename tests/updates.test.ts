import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateStatus } from '@shared/domain'
import { closingQuestion } from '../src/main/core/closing'
import { AppError } from '../src/main/core/errors'
import { Updates, type UpdateDeps, type UpdateSource } from '../src/main/core/updates'
import { addServer, statusOf, until } from './helpers/agents'
import { fakeFx, harness } from './helpers/app'

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined))
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const gate = <T>() => {
  let open!: (value: T) => void
  let fail!: (error: Error) => void
  const passed = new Promise<T>((resolve, reject) => ([open, fail] = [resolve, reject]))
  return { passed, open, fail }
}

function rig(over: Partial<UpdateDeps & UpdateSource> = {}) {
  const calls: string[] = []
  const seen: UpdateStatus[] = []
  const step = <T>(name: keyof (UpdateDeps & UpdateSource), value: T) =>
    vi.fn(async (...args: unknown[]): Promise<any> => {
      calls.push(name)
      const given = over[name] as ((...args: unknown[]) => unknown) | undefined
      return given ? given(...args) : value
    })
  const source = { find: step('find', '2.0.0'), download: step('download', undefined), startInstaller: step('startInstaller', undefined) }
  const deps = {
    current: '1.0.0',
    source: over.source === null ? null : source,
    emit: (update: UpdateStatus) => void seen.push(update),
    confirmClose: step('confirmClose', true),
    close: step('close', undefined),
    reopen: () => void calls.push('reopen'),
    exit: () => void calls.push('exit')
  }
  const updates = new Updates(deps)
  return { updates, calls, seen, status: () => updates.get().update, statuses: () => seen.map((u) => u.status) }
}

describe('checking', () => {
  it('reports a newer version, and none once it is gone', async () => {
    const versions = ['2.0.0', null]
    const { updates } = rig({ find: async () => versions.shift()! })
    expect(await updates.check()).toEqual({ status: 'available', version: '2.0.0' })
    expect(await updates.check()).toEqual({ status: 'none' })
  })
  it('fails in plain words and leaves the status as it was', async () => {
    const answers = [async () => '2.0.0', async () => Promise.reject(new Error('404 https://github.com/x "method: GET"\n    at stack'))]
    const { updates, status } = rig({ find: () => answers.shift()!() })
    await updates.check()
    const error = await updates.check().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AppError)
    expect((error as AppError).message).not.toMatch(/404|http|stack/)
    expect(status()).toEqual({ status: 'available', version: '2.0.0' })
  })
  it('looks by itself after startup and again later, even after a failure', async () => {
    vi.useFakeTimers()
    const answers = [async () => Promise.reject(new Error('offline')), async () => '2.0.0']
    const { updates, calls, seen } = rig({ find: () => answers.shift()!() })
    updates.watch()
    expect(calls).toEqual([])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toEqual(['find'])
    expect(seen).toEqual([])
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000)
    expect(seen).toContainEqual({ status: 'available', version: '2.0.0' })
  })
  it('does nothing in a copy that was not installed, and says so when asked', async () => {
    vi.useFakeTimers()
    const { updates, calls } = rig({ source: null })
    updates.watch()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
    expect(calls).toEqual([])
    await expect(updates.check()).rejects.toThrow('was not installed')
    await expect(updates.install()).rejects.toThrow('was not installed')
  })
  it('cannot undo a download that began while it was looking', async () => {
    const late = gate<string | null>()
    const answers = [Promise.resolve('2.0.0'), late.passed]
    const download = gate<void>()
    const { updates, status } = rig({ find: () => answers.shift()!, download: () => download.passed })
    await updates.check()
    const checking = updates.check()
    const installing = updates.install()
    late.open(null)
    expect(await checking).toEqual({ status: 'downloading', version: '2.0.0', percent: 0 })
    download.open()
    await installing
    expect(status().status).toBe('installing')
  })
})

describe('installing', () => {
  it('closes everything before the installer starts, and ends the app after', async () => {
    const { updates, calls, statuses } = rig()
    await updates.check()
    await updates.install()
    expect(calls).toEqual(['find', 'download', 'confirmClose', 'close', 'startInstaller', 'exit'])
    expect(statuses()).toEqual(['available', 'downloading', 'ready', 'installing'])
  })
  it('reports whole percents only, each once', async () => {
    const { updates, seen } = rig({ download: async (onPercent) => [0.2, 0.9, 1.1, 1.9, 50, 50.5, 100].forEach(onPercent) })
    await updates.check()
    await updates.install()
    expect(seen.flatMap((u) => (u.status === 'downloading' ? [u.percent] : []))).toEqual([0, 1, 50, 100])
  })
  it('downloads and installs once, however often it is asked', async () => {
    const closing = gate<void>()
    const { updates, calls } = rig({ close: () => closing.passed })
    await updates.check()
    const asked = [updates.install(), updates.install()]
    await vi.waitFor(() => expect(calls).toContain('close'))
    asked.push(updates.install())
    closing.open()
    await Promise.all(asked)
    await updates.install()
    for (const once of ['download', 'confirmClose', 'close', 'startInstaller', 'exit']) expect(calls.filter((c) => c === once)).toHaveLength(1)
  })
  it('keeps the download when the user says no, and only asks again next time', async () => {
    const answers = [false, true]
    const { updates, calls, status } = rig({ confirmClose: async () => answers.shift()! })
    await updates.check()
    await updates.install()
    expect(status()).toEqual({ status: 'ready', version: '2.0.0' })
    expect(await updates.check()).toEqual({ status: 'ready', version: '2.0.0' })
    await updates.install()
    expect(calls).toEqual(['find', 'download', 'confirmClose', 'confirmClose', 'close', 'startInstaller', 'exit'])
  })
  it('says once that a download failed, closes nothing, and can try again', async () => {
    const outcomes = [async () => Promise.reject(new Error('net::ERR_FAILED\n    at stack')), async () => Promise.reject(new AppError('damaged', 'It was damaged.')), async () => undefined]
    const { updates, calls, status, statuses } = rig({ download: () => outcomes.shift()!() })
    await updates.check()
    await updates.install()
    expect(statuses().filter((s) => s === 'failed')).toHaveLength(1)
    expect(status()).toMatchObject({ status: 'failed', message: expect.not.stringMatching(/net::|stack/) })
    await updates.install()
    expect(status()).toMatchObject({ status: 'failed', message: 'It was damaged.' })
    expect(calls).not.toContain('close')
    await updates.install()
    expect(calls.at(-1)).toBe('exit')
  })
  it.each(['close', 'startInstaller'] as const)('opens the app again when %s fails after everything was stopped', async (broken) => {
    const { updates, calls, status } = rig({ [broken]: async () => Promise.reject(new Error('spawn ENOENT')) })
    await updates.check()
    await updates.install()
    expect(calls.at(-1)).toBe('reopen')
    expect(calls).not.toContain('exit')
    if (broken === 'close') expect(calls).not.toContain('startInstaller')
    expect(status()).toMatchObject({ status: 'failed', version: '2.0.0', message: expect.not.stringContaining('ENOENT') })
  })
  it('gives up a download that receives nothing for two minutes, and can try again', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    const attempts = [
      (_: unknown, signal: AbortSignal) => {
        signals.push(signal)
        return new Promise<void>((_ok, no) => signal.addEventListener('abort', () => no(new Error('cancelled'))))
      },
      async (_: unknown, signal: AbortSignal) => void signals.push(signal)
    ]
    const { updates, status } = rig({ download: (onBytes, signal) => attempts.shift()!(onBytes, signal) })
    await updates.check()
    const installing = updates.install()
    await vi.advanceTimersByTimeAsync(119_000)
    expect(status().status).toBe('downloading')
    await vi.advanceTimersByTimeAsync(2_000)
    await installing
    expect(status()).toMatchObject({ status: 'failed', version: '2.0.0' })
    await updates.install()
    expect(status().status).toBe('installing')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(signals.map((s) => s.aborted)).toEqual([true, false])
  })
  it('does not take a slow connection for a stalled one', async () => {
    vi.useFakeTimers()
    const { updates, status } = rig({
      download: async (onBytes, signal) => {
        for (let minute = 1; minute <= 60; minute++) {
          await new Promise((r) => setTimeout(r, 60_000))
          signal.throwIfAborted()
          onBytes(minute / 100)
        }
      }
    })
    await updates.check()
    const installing = updates.install()
    await vi.advanceTimersByTimeAsync(61 * 60_000)
    await installing
    expect(status().status).toBe('installing')
  })
  it('refuses when there is nothing to install', async () => {
    const { updates, calls } = rig()
    await expect(updates.install()).rejects.toThrow(AppError)
    expect(calls).toEqual([])
  })
})

describe('the question before closing', () => {
  const idle = { running: [], hasJobs: false, hasUnsaved: false }
  it('is not asked when nothing would be lost', () => {
    expect(closingQuestion({ ...idle, purpose: 'update' })).toBeNull()
    expect(closingQuestion({ ...idle, purpose: 'quit' })).toBeNull()
  })
  it('is asked before an update loses typed text, but not before quitting', () => {
    expect(closingQuestion({ ...idle, hasUnsaved: true, purpose: 'update' })?.detail).toContain('Unsaved changes will be lost.')
    expect(closingQuestion({ ...idle, hasUnsaved: true, purpose: 'quit' })).toBeNull()
  })
  it('names everything an update would end, and says that Motorpool opens again', () => {
    const both = closingQuestion({ purpose: 'update', running: ['One', 'Two'], hasJobs: true, hasUnsaved: true })!
    expect(both.message).toBe('Stop One, Two and update?')
    for (const said of ['jobs will be cancelled', 'Unsaved changes will be lost', 'opens again', 'servers stay stopped']) expect(both.detail).toContain(said)
    const jobs = closingQuestion({ ...idle, hasJobs: true, purpose: 'update' })!
    expect(jobs.detail).toBe('Unfinished jobs will be cancelled and cleaned up. Motorpool closes to install the update, then opens again.')
  })
})

it('no server or job can start once the app closes for an update, until it opens again', async () => {
  const x = await harness(undefined, { command: fakeFx })
  const server = await addServer(x, 'one', 31_877)
  const closing = x.app.close()
  await expect(x.h['artifacts.install']({ build: '30000' })).rejects.toThrow('closing')
  await closing
  await expect(x.app.supervisor.start(server.id)).rejects.toThrow('closing')
  x.app.reopen()
  const { jobId } = await x.h['artifacts.install']({ build: '30000' })
  await x.app.jobs.wait(jobId)
  await x.app.supervisor.start(server.id)
  await until(() => statusOf(x, server.id) === 'running')
  await x.app.close()
  expect(statusOf(x, server.id)).toBe('stopped')
})
