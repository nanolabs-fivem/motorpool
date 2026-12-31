import { join } from 'node:path'
import { AppError, messageOf } from './errors'
import { startProgram } from './run'

const EXPLORER = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe')
const INFO_TIMEOUT_MS = 2000

/**
 * Opens FiveM and joins a server on this PC.
 * FiveM closes with an error when Motorpool is its parent process, so Explorer opens the link.
 * Explorer's exit code is ignored because it is 1 even when this works.
 */
export async function joinInGame(port: number, start = startProgram, get: typeof fetch = fetch): Promise<void> {
  const link = `fivem://connect/127.0.0.1:${port}${await launchFlagsOrNone(port, get)}`
  try {
    await start(EXPLORER, [link])
  } catch (e) {
    throw new AppError('open', `FiveM could not be opened. ${messageOf(e)}`)
  }
}

/** The game build and pure level to start FiveM on. Without them the link still joins, and FiveM asks to restart if it has to. */
async function launchFlagsOrNone(port: number, get: typeof fetch): Promise<string> {
  try {
    const res = await get(`http://127.0.0.1:${port}/info.json`, { signal: AbortSignal.timeout(INFO_TIMEOUT_MS) })
    const { vars } = (await res.json()) as { vars?: { sv_enforceGameBuild?: unknown; sv_pureLevel?: unknown } }
    const build = String(vars?.sv_enforceGameBuild)
    if (!/^\d+$/.test(build)) return ''
    const pure = String(vars?.sv_pureLevel)
    // FiveM passes each `?` piece on as a whole argument, so `&` would end up inside the build flag.
    return /^[12]$/.test(pure) ? `?-b${build}?pure_${pure}` : `?-b${build}`
  } catch {
    return ''
  }
}
