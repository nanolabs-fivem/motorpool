import { connect, createServer } from 'node:net'

export const DEFAULT_PORT = 30120

/** True when something accepts connections on this port locally. */
export function isListening(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (up: boolean): void => {
      socket.destroy()
      resolve(up)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

const canBind = (port: number, host: string): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)))
  })
/** Windows lets 0.0.0.0 and 127.0.0.1 share a port, so both must be free. */
export const isFree = async (port: number): Promise<boolean> => (await canBind(port, '0.0.0.0')) && (await canBind(port, '127.0.0.1'))

export async function suggestPort(taken: Set<number>): Promise<number> {
  for (let port = DEFAULT_PORT; port < DEFAULT_PORT + 1000; port++) if (!taken.has(port) && (await isFree(port))) return port
  return DEFAULT_PORT
}
