import { spawn } from 'node:child_process'
import { connect, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { build } from 'vite'
import { beforeAll, expect, it } from 'vitest'
import { agentTools, MAX_REQUEST_BYTES } from '@shared/agents'
import { agentClients } from '../src/main/core/agents'
import { pipeOf, servePipe } from '../src/main/core/pipe'
import { runTool } from '../src/main/core/run'
import { addServer, allow, until } from './helpers/agents'
import { fakeFx, harness } from './helpers/app'
import { put } from './helpers/harbour'
import { tmp } from './helpers/tmp'

const outDir = resolve('node_modules/.cache/mcp-test')
const script = join(outDir, 'mcp.js')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'error', resolve: { alias: { '@shared': resolve('src/shared') } }, build: { ssr: true, outDir, emptyOutDir: true, rollupOptions: { input: 'src/mcp/index.ts', output: { entryFileNames: 'mcp.js' } } } })
})

/** Sends raw bytes, and gives what came back once the connection ends. */
const raw = (pipe: string, send: (s: Socket) => void): Promise<string> =>
  new Promise((done) => {
    let text = ''
    const socket = connect(pipe, () => send(socket))
    socket.on('data', (d) => (text += d)).on('error', () => undefined).on('close', () => done(text))
  })
const request = `${JSON.stringify({ v: 1, tool: 'list_servers', cwd: 'C:\\', input: {} })}\n`

it('outlives clients that send nonsense, too much, too slowly, or leave', async () => {
  const pipe = pipeOf(await tmp())
  let asked = 0
  const server = await servePipe(pipe, async (r) => {
    asked++
    await new Promise((r) => setTimeout(r, 50))
    return { ok: true, value: r }
  }, 400)
  const [nonsense, nested, tooMuch, endless, silent, dripping, ...good] = await Promise.all([
    raw(pipe, (s) => s.write('{"v":\xff\n')),
    raw(pipe, (s) => s.write(`${'['.repeat(MAX_REQUEST_BYTES)}\n`)),
    raw(pipe, (s) => s.write(`${'x'.repeat(MAX_REQUEST_BYTES + 1)}\n`)),
    raw(pipe, (s) => s.write('x'.repeat(MAX_REQUEST_BYTES * 20))),
    raw(pipe, () => undefined),
    raw(pipe, (s) => { const t = setInterval(() => s.write('x'), 50); s.once('close', () => clearInterval(t)) }),
    ...Array.from({ length: 40 }, () => raw(pipe, (s) => { s.write(request.slice(0, 9)); setTimeout(() => s.write(request.slice(9)), 20) })),
    ...Array.from({ length: 10 }, () => raw(pipe, (s) => { s.write(request); setTimeout(() => s.destroy(), 10) })).map((p) => p.then(() => null))
  ])
  expect([nonsense, nested].map((t) => JSON.parse(t!))).toEqual([{ ok: true, value: null }, { ok: true, value: null }])
  expect([tooMuch, endless, silent, dripping]).toEqual(['', '', '', ''])
  expect(good.filter((t) => t !== null).map((t) => JSON.parse(t!))).toEqual(Array(40).fill({ ok: true, value: JSON.parse(request) }))
  expect(asked).toBe(52)
  await expect(servePipe(pipe, async () => ({ ok: true, value: 0 }))).rejects.toThrow()
  server.close()
})

const connectClient = async (data: string, mode: 'auto' | 'legacy') => {
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } })
  const { APPDATA: _real, ...env } = process.env as Record<string, string>
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [script], env: { ...env, MOTORPOOL_DATA: data }, cwd: data, stderr: 'ignore' }))
  const use = async (name: string, args: object = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: { ...args } })
    const { text } = (content as { text: string }[])[0]!
    return isError ? { error: text } : { value: JSON.parse(text) }
  }
  return { client, use }
}

it.each(['auto', 'legacy'] as const)('an MCP client works through the real program, with the app closed, open and closed again (%s)', async (mode) => {
  const x = await harness(undefined, { command: fakeFx })
  const appDir = join(x.dir, 'app')
  const { id } = await addServer(x, 'a', mode === 'auto' ? 30171 : 30172)
  // Another way to write the same folder finds the same pipe.
  const { client, use } = await connectClient(`${appDir.toUpperCase().replaceAll('\\', '/')}/`, mode)
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(Object.keys(agentTools))
  const closed = { error: 'Motorpool is not running. Ask the user to open it.' }
  expect(await use('list_servers', { folder: x.dir })).toEqual(closed)

  const pipe = await servePipe(pipeOf(appDir), x.app.answerAgent)
  expect(await use('list_servers', { folder: x.dir })).toMatchObject({ error: expect.stringContaining('Agents may not use Motorpool') })
  await allow(x, 'control')
  expect(await use('start_server', { server: 'a', folder: x.dir })).toMatchObject({ value: { server: { id }, status: 'running' } })
  expect(await use('list_servers', { folder: join(x.dir, 'a') })).toMatchObject({ value: { here: { id }, servers: [{ id, status: 'running' }] } })
  expect(await use('read_console', { server: 'a' })).toMatchObject({ value: { lines: expect.arrayContaining([expect.stringMatching(/^state /)]) } })
  expect(await use('stop_server', { server: 'a', folder: x.dir })).toMatchObject({ value: { status: 'stopped' } })
  expect(await use('stop_server', { server: 'a' })).toMatchObject({ error: expect.stringContaining('Call again with "folder"') })
  expect(await use('list_servers')).toMatchObject({ value: { folder: expect.any(String), servers: [{ id }] } })
  expect(client.getInstructions()).toContain('list_servers')
  pipe.close()
  expect(await use('list_servers', { folder: x.dir })).toEqual(closed)
  await client.close()
  await x.app.close()
})
it('prints nothing but protocol, and ends with its client even while a call is open', async () => {
  const appDir = await tmp()
  let isAsked = false
  const pipe = await servePipe(pipeOf(appDir), () => ((isAsked = true), new Promise(() => undefined)))
  const child = spawn(process.execPath, [script], { env: { ...process.env, MOTORPOOL_DATA: appDir }, windowsHide: true })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
  send({ method: 'notifications/initialized' })
  send({ id: 2, method: 'tools/call', params: { name: 'list_servers', arguments: { folder: appDir } } })
  await until(() => isAsked)
  const ended = new Promise((r) => child.once('close', r))
  child.stdin.end()
  expect(await ended).toBe(0)
  for (const line of out.trim().split('\n')) expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' })
  pipe.close()
})

it.each(['pwsh.exe', 'powershell.exe'])('the commands to copy reach a program and an npm script whole, in %s', async (shell) => {
  const dir = await tmp()
  const program = { exe: "C:\\Users\\O'Brien $x `n\\M p.exe", script: 'C:\\a b\\app.asar\\out\\main\\mcp.js', dataDir: "D:\\it's data" }
  const print = resolve('tests/helpers/print-args.cjs')
  await put(dir, { 'shim.ps1': `& '${process.execPath}' '${print}' $args\n` })
  const [claude, codex] = agentClients(program)
  const env = (flag: string) => [flag, 'ELECTRON_RUN_AS_NODE=1', flag, `MOTORPOOL_DATA=${program.dataDir}`]
  const wanted = [['mcp', 'add', 'motorpool', '-s', 'user', ...env('-e'), '--', program.exe, program.script], ['mcp', 'add', 'motorpool', ...env('--env'), '--', program.exe, program.script]]
  const lines = [claude!, codex!].flatMap(({ command }) => {
    const args = command.slice(command.indexOf(' '))
    return [`& '${process.execPath}' '${print}'${args}`, `& '${join(dir, 'shim.ps1')}'${args}`]
  })
  const out = await runTool(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(lines.join('\n'), 'utf16le').toString('base64')])
  expect(out.trim().split(/\r?\n/).map((l) => JSON.parse(l))).toEqual([wanted[0], wanted[0], wanted[1], wanted[1]])
})
