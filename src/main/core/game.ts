import { join } from 'node:path'
import { AppError, messageOf } from './errors'
import { startProgram } from './run'

const EXPLORER = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe')

/**
 * Opens FiveM and joins a server on this PC.
 * FiveM closes with an error when Motorpool is its parent process, so Explorer opens the link.
 * Explorer's exit code is ignored because it is 1 even when this works.
 */
export async function joinInGame(port: number, start = startProgram): Promise<void> {
  try {
    await start(EXPLORER, [`fivem://connect/127.0.0.1:${port}`])
  } catch (e) {
    throw new AppError('open', `FiveM could not be opened. ${messageOf(e)}`)
  }
}
