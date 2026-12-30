import { createHash } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { resolve } from 'node:path'
import { MAX_REQUEST_BYTES, pipeNameOf } from '@shared/agents'
import type { Reply } from '@shared/contract'

/** A client sends one short line and reads one back, so anything slower is stuck or gone. */
const PATIENCE_MS = 5000

export const pipeOf = (appDir: string): string => pipeNameOf(resolve(appDir), (text) => createHash('sha256').update(text).digest('hex'))

export interface PipeServer {
  /** Takes no new requests. Ones already accepted may still be answered. */
  close: () => void
}
/** One JSON line in, one out, then the connection ends. A client can never hang or crash the app, only itself. */
export function servePipe(name: string, answer: (request: unknown) => Promise<Reply<unknown>>, patienceMs = PATIENCE_MS): Promise<PipeServer> {
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy())
    void readLine(socket, patienceMs).then(async (line) => {
      if (line === null) return
      const reply = await answer(parsed(line))
      if (socket.destroyed) return
      const giveUp = setTimeout(() => socket.destroy(), patienceMs)
      socket.once('close', () => clearTimeout(giveUp))
      socket.end(`${JSON.stringify(reply)}\n`)
    })
  })
  return new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(name, () => {
      server.off('error', fail)
      server.on('error', (e) => console.error('agent pipe', e))
      done({ close: () => void server.close() })
    })
  })
}

/** The first line a client sends, or null when it sends too much, takes too long or leaves. */
function readLine(socket: Socket, patienceMs: number): Promise<string | null> {
  return new Promise((done) => {
    const chunks: Buffer[] = []
    let size = 0
    const finish = (line: string | null): void => {
      clearTimeout(timer)
      socket.off('data', onData)
      if (line === null) socket.destroy()
      // Keeps noticing when the client leaves, and drops whatever else it sends.
      else socket.resume()
      done(line)
    }
    const onData = (chunk: Buffer): void => {
      const end = chunk.indexOf('\n')
      const part = end < 0 ? chunk : chunk.subarray(0, end)
      size += part.length
      if (size > MAX_REQUEST_BYTES) return finish(null)
      chunks.push(part)
      if (end >= 0) finish(Buffer.concat(chunks).toString('utf8'))
    }
    const timer = setTimeout(() => finish(null), patienceMs)
    socket.on('data', onData)
    socket.once('close', () => finish(null))
  })
}
function parsed(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}
