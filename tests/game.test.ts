import { expect, it } from 'vitest'
import { joinInGame } from '../src/main/core/game'

const PLAIN = 'fivem://connect/127.0.0.1:30122'

const serving = (body: string): typeof fetch => async () => new Response(body)
const withVars = (vars: Record<string, string>) => serving(JSON.stringify({ vars }))

async function linkFor(get: typeof fetch): Promise<string> {
  let link = ''
  await joinInGame(30122, async (_exe, args) => void (link = args.join(' ')), get)
  return link
}

it('has Explorer open the link, because FiveM refuses to be started by Motorpool', async () => {
  const started: [string, string[]][] = []
  await joinInGame(30122, async (exe, args) => void started.push([exe, args]), withVars({}))
  expect(started).toEqual([[expect.stringMatching(/\\explorer\.exe$/i), [PLAIN]]])
})

it('starts FiveM on the build and pure level the server reports', async () => {
  const asked: string[] = []
  const get: typeof fetch = async (url) => {
    asked.push(String(url))
    return new Response(JSON.stringify({ vars: { sv_enforceGameBuild: '3258', sv_pureLevel: '1' } }))
  }
  expect(await linkFor(get)).toBe(`${PLAIN}?-b3258?pure_1`)
  expect(asked).toEqual(['http://127.0.0.1:30122/info.json'])
})

it.each<Record<string, string>>([{}, { sv_pureLevel: '0' }])('asks for the build alone when the server has no pure level (%o)', async (pure) => {
  expect(await linkFor(withVars({ sv_enforceGameBuild: '3258', ...pure }))).toBe(`${PLAIN}?-b3258`)
})

it.each([
  ['unreachable', (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch],
  ['not JSON', serving('<html>Not found</html>')],
  ['null', serving('null')],
  ['without vars', serving('{}')],
  ['without a build', withVars({ sv_pureLevel: '1' })]
])('uses the plain link when info.json is %s', async (_case, get) => {
  expect(await linkFor(get)).toBe(PLAIN)
})

it('keeps a hostile build off the command line', async () => {
  expect(await linkFor(withVars({ sv_enforceGameBuild: '3258" --evil', sv_pureLevel: '1' }))).toBe(PLAIN)
})

it('keeps a hostile pure level off the command line', async () => {
  expect(await linkFor(withVars({ sv_enforceGameBuild: '3258', sv_pureLevel: '1?-evil' }))).toBe(`${PLAIN}?-b3258`)
})

it('says so when Explorer cannot be started', async () => {
  await expect(joinInGame(30122, () => Promise.reject(new Error('Blocked.')), withVars({}))).rejects.toMatchObject({ code: 'open', message: 'FiveM could not be opened. Blocked.' })
})
