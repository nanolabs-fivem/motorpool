import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ArtifactService } from '../src/main/core/artifacts'
import { FEED_URL, ISSUES_URL, issuesOf, mergeCatalog, parseFeed, parseHistory, parseIssues } from '../src/main/core/catalog'
import { Jobs } from '../src/main/core/jobs'
import { request } from '../src/main/core/net'
import { runTool } from '../src/main/core/run'
import { tmp } from './helpers/tmp'

const cdn = (n: string) => `https://cfx-downloads.akamaized.net/prod/${n}`
const feed = {
  recommended: '38435', recommended_download: cdn('a/server.zip'),
  optional: '38435', optional_download: cdn('a/server.zip'),
  latest: '38790', latest_download: cdn('b/server.zip'),
  support_policy_eol: { '38435': '9999-12-30T10:18:00Z', '38004': '2027-01-28T10:07:00Z' }
}
const page = (items: object[]) =>
  `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { legacy: { latest: { windows: items } } } } })}</script></html>`

describe('catalogue', () => {
  it('merges channels, history and support dates, newest first', () => {
    const history = parseHistory(page([
      { subtitle: 'build 38435', downloadURL: cdn('x/server.7z') },
      { subtitle: 'build 38004', downloadURL: cdn('y/server.7z') }
    ]))
    const all = mergeCatalog(parseFeed(feed), history)
    expect(all.map((e) => e.build)).toEqual(['38790', '38435', '38004'])
    expect(all[1]).toMatchObject({ channels: ['recommended', 'optional'], supportEnds: null, url: cdn('a/server.zip') })
    expect(all[2]!.supportEnds).toBe('2027-01-28T10:07:00Z')
  })
  it('ignores downloads from anywhere but the Cfx hosts over https', () => {
    expect(parseHistory(page([
      { subtitle: 'build 1111', downloadURL: 'https://evil.example/server.7z' },
      { subtitle: 'build 2222', downloadURL: 'http://runtime.fivem.net/server.7z' },
      { subtitle: 'build ../x', downloadURL: cdn('a/server.7z') }
    ]))).toEqual([])
  })
  it('matches reported issues to single builds and overlapping ranges, skipping bad entries', () => {
    const issues = parseIssues({ brokenArtifacts: [
      { artifact: '12913-12932', reason: 'Node crash' }, { artifact: '12913-14177', reason: 'High CPU' },
      { artifact: '8509', reason: 'State bags' }, { artifact: 'soon', reason: 'x' }, { artifact: '1' }, null
    ] })
    expect(issues).toHaveLength(3)
    expect(issuesOf('12913', issues)).toEqual(['Node crash', 'High CPU'])
    expect(issuesOf('12932', issues)).toEqual(['Node crash', 'High CPU'])
    expect(issuesOf('14177', issues)).toEqual(['High CPU'])
    expect(issuesOf('8509', issues)).toEqual(['State bags'])
    expect(issuesOf('850', issues)).toEqual([])
    expect(() => parseIssues({})).toThrow()
  })
})

async function setup(archive: Buffer | null, usedBy: { id: string; name: string }[] = [], running = false, issues = async () => Response.json({ brokenArtifacts: [] })) {
  const dir = await tmp()
  const jobs = new Jobs(() => {})
  const fake = (async (url: string) => {
    if (url === FEED_URL) return Response.json(feed)
    if (url === ISSUES_URL) return issues()
    if (String(url).startsWith('https://docs')) return new Response('changed', { status: 200 })
    return new Response(archive && new Uint8Array(archive), { headers: { 'content-length': String(archive?.length ?? 0) } })
  }) as typeof fetch
  const service = new ArtifactService({ dir: () => dir, jobs, usedBy: () => usedBy, isRunningFrom: async () => running, changed: () => {}, fetch: fake })
  return { dir, jobs, service }
}
async function zip(files: string[]): Promise<Buffer> {
  const dir = await tmp()
  for (const f of files) {
    await mkdir(join(dir, 'in', f, '..'), { recursive: true })
    await writeFile(join(dir, 'in', f), 'x')
  }
  await runTool('C:\\Windows\\System32\\tar.exe', ['-a', '-cf', join(dir, 'o.zip'), '-C', join(dir, 'in'), '.'])
  return (await import('node:fs/promises')).readFile(join(dir, 'o.zip'))
}

describe('ArtifactService', () => {
  it('installs into place, leaves no staging behind, and survives losing the history page', async () => {
    const { dir, jobs, service } = await setup(await zip(['FXServer.exe', 'citizen/a.txt']))
    expect(await jobs.wait(await service.install('38435'))).toMatchObject({ status: 'done', resultId: '38435' })
    expect(await readdir(dir)).toEqual(['38435'])
    const catalog = await service.catalog(false)
    expect(catalog.warning).toContain('past builds')
    expect(catalog.installed[0]).toMatchObject({ build: '38435', sizeBytes: 2 })
    await expect(service.install('38435')).rejects.toThrow('already installed')
  })
  it('adds reported issues to listed and installed builds only, and keeps them when a later check fails', async () => {
    let up = true
    const { dir, service } = await setup(null, [], false, async () => up
      ? Response.json({ recommendedArtifact: '99999', brokenArtifacts: [{ artifact: '38000-38435', reason: 'Crashes' }, { artifact: '99999', reason: 'Not listed' }] })
      : new Response('', { status: 404 }))
    await mkdir(join(dir, '38001'))
    await writeFile(join(dir, '38001', 'FXServer.exe'), 'x')
    const first = await service.catalog(true)
    expect(first.available.map((a) => [a.build, a.issues])).toEqual([['38790', []], ['38435', ['Crashes']]])
    expect(first.installed[0]).toMatchObject({ build: '38001', issues: ['Crashes'] })
    expect(first.issuesWarning).toBeNull()
    up = false
    const second = await service.catalog(true)
    expect(second.available).toEqual(first.available)
    expect(second.issuesWarning).toContain('reported issues')
  })
  it('rejects an archive without a server in it and cleans up', async () => {
    const { dir, jobs, service } = await setup(await zip(['readme.txt']))
    const job = await jobs.wait(await service.install('38435'))
    expect(job).toMatchObject({ status: 'failed' })
    expect(job.error).toContain('FXServer.exe is missing')
    expect(await readdir(dir)).toEqual([])
  })
  it('never overwrites a folder that is already there', async () => {
    const { dir, jobs, service } = await setup(await zip(['FXServer.exe', 'citizen/a.txt']))
    await mkdir(join(dir, '38435'))
    await writeFile(join(dir, '38435', 'mine.txt'), 'x')
    expect((await jobs.wait(await service.install('38435'))).error).toContain('not a complete build')
    expect(await readdir(join(dir, '38435'))).toEqual(['mine.txt'])
  })
  it('refuses to remove a build that is assigned or running', async () => {
    for (const [users, running, text] of [[[{ id: 'a', name: 'Harbour' }], false, 'used by Harbour'], [[], true, 'running from']] as const) {
      const { dir, service } = await setup(null, [...users], running)
      await mkdir(join(dir, '38435'))
      await writeFile(join(dir, '38435', 'FXServer.exe'), 'x')
      await expect(service.remove('38435')).rejects.toThrow(text)
      expect(await readdir(dir)).toEqual(['38435'])
    }
  })
})

describe('request', () => {
  it('retries dropped connections, then names the host', async () => {
    let calls = 0
    const flaky = (async () => { if (++calls < 3) throw new TypeError('fetch failed'); return new Response('ok') }) as typeof fetch
    expect(await (await request(flaky, 'https://a.example/x')).text()).toBe('ok')
    const dead = (async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ENOTFOUND' }) }) }) as typeof fetch
    await expect(request(dead, 'https://a.example/x')).rejects.toThrow('Could not reach a.example (ENOTFOUND)')
  })
  it('stops at once when cancelled', async () => {
    const abort = new AbortController()
    let calls = 0
    const slow = (async () => { calls++; abort.abort(); throw new Error('aborted') }) as typeof fetch
    await expect(request(slow, 'https://a.example/x', { signal: abort.signal })).rejects.toThrow()
    expect(calls).toBe(1)
  })
})
