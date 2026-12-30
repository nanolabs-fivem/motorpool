import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const importsIn = (dir: string): [string, string][] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .flatMap((f) => [...readFileSync(join(dir, f), 'utf8').matchAll(/from '([^']+)'/g)].map((m): [string, string] => [f, m[1]!]))

it('core knows nothing about Electron, the shell or the UI', () => {
  expect(importsIn('src/main/core').filter(([, i]) => /electron|shell|renderer|preload/.test(i))).toEqual([])
})
it('shared depends only on zod and itself', () => {
  expect(importsIn('src/shared').filter(([, i]) => i !== 'zod' && !i.startsWith('./'))).toEqual([])
})
it('what agents may ask for does not depend on the UI contract', () => {
  expect(importsIn('src/shared').filter(([f]) => f === 'agents.ts').map(([, i]) => i)).toEqual(['zod', './domain'])
})
it('the program agents run knows only shared types, Node and the MCP SDK', () => {
  expect(importsIn('src/mcp').filter(([, i]) => !/^(node:|@shared\/|@modelcontextprotocol\/server)/.test(i))).toEqual([])
  expect([...importsIn('src/main'), ...importsIn('src/shared')].filter(([, i]) => /modelcontextprotocol|\/mcp/.test(i))).toEqual([])
})
it('the renderer never reaches into the main process', () => {
  expect(importsIn('src/renderer').filter(([, i]) => /electron|main\/|^node:/.test(i))).toEqual([])
})
