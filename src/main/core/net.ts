import { AppError } from './errors'

/** Fetches with two retries for dropped connections, and errors a person can act on. */
export async function request(get: typeof fetch, url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const { timeoutMs, ...rest } = init
  const host = new URL(url).hostname
  for (let attempt = 0; ; attempt++) {
    const signals = [init.signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : null].filter((s) => s != null)
    let res: Response
    try {
      res = await get(url, { ...rest, signal: AbortSignal.any(signals) })
    } catch (e) {
      init.signal?.throwIfAborted()
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)))
        continue
      }
      const cause = e instanceof Error && e.cause instanceof Error && 'code' in e.cause ? ` (${String(e.cause.code)})` : ''
      throw new AppError('network', `Could not reach ${host}${cause}. Check your connection and try again.`)
    }
    if (res.ok) return res
    if (res.status >= 500 && attempt < 2) continue
    throw new AppError('network', `${host} answered with HTTP ${res.status}.`)
  }
}
