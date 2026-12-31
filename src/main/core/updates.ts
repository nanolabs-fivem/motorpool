import type { UpdateStatus } from '@shared/domain'
import { AppError, messageOf } from './errors'

const FIRST_CHECK_MS = 15_000
const CHECK_EVERY_MS = 4 * 60 * 60_000
const STALLED_AFTER_MS = 2 * 60_000

export interface UpdateSource {
  /** The newest version, or null when this is it. */
  find(): Promise<string | null>
  /**
   * Resolves only once the download is complete and proven to be what was released.
   * Reports whenever bytes arrive, even if the percentage barely moves. After `signal`, rejects with nothing left running.
   */
  download(onBytes: (percent: number) => void, signal: AbortSignal): Promise<void>
  /** Resolves once the installer runs without us, and rejects if it does not. */
  startInstaller(): Promise<void>
}
export interface UpdateDeps {
  current: string
  /** Null when this copy was not installed, so nothing could replace it. */
  source: UpdateSource | null
  emit: (update: UpdateStatus) => void
  /** Asks only if something would be stopped. False when the user would rather keep it running. */
  confirmClose: () => Promise<boolean>
  /** Rejects if something still runs afterwards. */
  close: () => Promise<void>
  /** Makes the app usable again after `close`. */
  reopen: () => void
  exit: () => void
}

/** Finds, downloads and installs newer versions. Never two downloads or two installers at once. */
export class Updates {
  private update: UpdateStatus = { status: 'none' }
  private checking: Promise<string | null> | null = null
  private installing: Promise<void> | null = null

  constructor(private readonly deps: UpdateDeps) {}

  get(): { current: string; update: UpdateStatus } {
    return { current: this.deps.current, update: this.update }
  }

  watch(): void {
    if (!this.deps.source) return
    const check = (): void => void this.check().catch((e) => console.error('automatic update check', messageOf(e)))
    setTimeout(check, FIRST_CHECK_MS)
    setInterval(check, CHECK_EVERY_MS)
  }

  async check(): Promise<UpdateStatus> {
    const source = this.requireSource()
    if (this.isUnderWay) return this.update
    this.checking ??= this.find(source).finally(() => (this.checking = null))
    const version = await this.checking
    // Update may have been clicked while this was looking.
    if (!this.isUnderWay) this.set(version ? { status: 'available', version } : { status: 'none' })
    return this.update
  }

  install(): Promise<void> {
    this.installing ??= this.downloadAndInstall().finally(() => (this.installing = null))
    return this.installing
  }

  private get isUnderWay(): boolean {
    return ['downloading', 'ready', 'installing'].includes(this.update.status)
  }

  private requireSource(): UpdateSource {
    if (this.deps.source) return this.deps.source
    throw new AppError('not-installed', 'This copy of Motorpool was not installed, so it cannot update itself.')
  }

  private async find(source: UpdateSource): Promise<string | null> {
    try {
      return await source.find()
    } catch (e) {
      console.error('update check', messageOf(e))
      throw new AppError('update-check', 'Motorpool could not check for updates. Check your internet connection, or try again later.')
    }
  }

  private async downloadAndInstall(): Promise<void> {
    const source = this.requireSource()
    if (this.update.status === 'none') throw new AppError('no-update', 'There is no newer version to install.')
    // The installer already runs, and this app is about to end.
    if (this.update.status === 'installing') return
    const { version } = this.update
    if (this.update.status !== 'ready' && !(await this.download(source, version))) return
    if (!(await this.deps.confirmClose())) return

    this.set({ status: 'installing', version })
    try {
      await this.deps.close()
      await source.startInstaller()
    } catch (e) {
      this.deps.reopen()
      this.fail(version, e, 'The update could not be installed. Try again.')
      return
    }
    this.deps.exit()
  }

  private async download(source: UpdateSource, version: string): Promise<boolean> {
    let shown = 0
    this.set({ status: 'downloading', version, percent: shown })
    const stalled = new AbortController()
    const watchdog = setTimeout(() => stalled.abort(), STALLED_AFTER_MS)
    try {
      await source.download((exact) => {
        watchdog.refresh()
        const percent = Math.floor(exact)
        if (percent === shown) return
        shown = percent
        this.set({ status: 'downloading', version, percent })
      }, stalled.signal)
    } catch (e) {
      this.fail(version, e, 'The update could not be downloaded. Check your internet connection and try again.')
      return false
    } finally {
      clearTimeout(watchdog)
    }
    this.set({ status: 'ready', version })
    return true
  }

  private fail(version: string, e: unknown, otherwise: string): void {
    console.error('update', messageOf(e))
    this.set({ status: 'failed', version, message: e instanceof AppError ? e.message : otherwise })
  }

  private set(update: UpdateStatus): void {
    this.update = update
    this.deps.emit(update)
  }
}
