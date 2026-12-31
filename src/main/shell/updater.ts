import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { basename, dirname, join } from 'node:path'
import type { ClientRequest } from 'electron'
import electronUpdater, { type AppUpdater, type ProgressInfo } from 'electron-updater'
import type { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor'
import { AppError, messageOf } from '../core/errors'
import { runTool } from '../core/run'
import type { UpdateSource } from '../core/updates'

const REG = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')

/** True when Windows would uninstall this very copy. An unpacked build or a copied folder is packaged too, but updating it would replace another one. */
export function isInstalled(): Promise<boolean> {
  const uninstaller = join(dirname(process.execPath), `Uninstall ${basename(process.execPath)}`)
  return runTool(REG, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/d', '/f', `"${uninstaller}"`]).then(
    () => true,
    (e) => (console.error('not an installed copy', messageOf(e)), false)
  )
}

/**
 * Returns how to end the newest request. The library cannot: its timeout waits for an event that Electron never sends,
 * and its cancelling is only noticed when more bytes arrive. Electron tells nobody about an abort, so the error does.
 */
function endingRequestsOf(updater: AppUpdater): () => void {
  const executor = Reflect.get(updater, 'httpExecutor') as Pick<ElectronHttpExecutor, 'createRequest'>
  const createRequest = executor.createRequest.bind(executor)
  let newest: ClientRequest | undefined
  executor.createRequest = (options, onResponse) => (newest = createRequest(options, onResponse))
  return () => {
    newest?.abort()
    newest?.emit('error', new Error('Nothing was received for too long'))
  }
}

/** Releases on GitHub, as electron-builder describes them in the installed app. */
export function releases(): UpdateSource {
  const { autoUpdater } = electronUpdater
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  autoUpdater.disableWebInstaller = true
  const endRequest = endingRequestsOf(autoUpdater)
  let installer: string | undefined

  return {
    find: async () => {
      const found = await autoUpdater.checkForUpdates()
      return found?.isUpdateAvailable ? found.updateInfo.version : null
    },
    download: async (onBytes, signal) => {
      const report = ({ percent }: ProgressInfo): void => onBytes(percent)
      const token = new electronUpdater.CancellationToken()
      const cancel = (): void => {
        token.cancel()
        endRequest()
      }
      signal.addEventListener('abort', cancel, { once: true })
      autoUpdater.on('download-progress', report)
      try {
        installer = (await autoUpdater.downloadUpdate(token))[0]
      } catch (e) {
        if (isDamaged(e)) throw new AppError('damaged', 'The downloaded update was damaged, so it was thrown away. Try again.')
        throw e
      } finally {
        autoUpdater.off('download-progress', report)
        signal.removeEventListener('abort', cancel)
      }
    },
    // Not `quitAndInstall`: that quits the app even when the installer did not start.
    startInstaller: async () => {
      if (!installer) throw new Error('No update was downloaded')
      const child = spawn(installer, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' })
      await once(child, 'spawn')
      child.unref()
    }
  }
}
const isDamaged = (e: unknown): boolean => e instanceof Error && 'code' in e && e.code === 'ERR_CHECKSUM_MISMATCH'
