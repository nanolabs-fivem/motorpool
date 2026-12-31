import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, safeStorage, session, shell, Tray, type WebContents } from 'electron'
import type { AppEvent } from '@shared/contract'
import { createApp, type App } from '../core/app'
import { editorFor, editorList, openFolder, type ProgramFolders } from '../core/editors'
import { AppError, messageOf } from '../core/errors'
import { dataOf, panelUrlOf } from '../core/launch'
import { pipeOf, servePipe, type PipeServer } from '../core/pipe'
import { WindowsProcessTable } from '../core/processes'
import type { Cipher } from '../core/vault'
import { dispatch, type Handlers } from './ipc'

const ROOT = import.meta.dirname
const PAGE = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(ROOT, '../renderer/index.html')).href
const isOurPage = (url: string | undefined): boolean => url?.startsWith(PAGE.replace(/index\.html$/, '')) ?? false
const RESOURCES = join(ROOT, '../../resources')
const ICON = join(RESOURCES, 'icon.ico')
const WATCH_MS = 5000
const { LOCALAPPDATA, ProgramFiles, 'ProgramFiles(x86)': ProgramFiles32 } = process.env
const PROGRAMS: ProgramFolders = { user: LOCALAPPDATA && join(LOCALAPPDATA, 'Programs'), machine: ProgramFiles, machine32: ProgramFiles32 }

let window: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let agentPipe: PipeServer | null = null

// Lets tests and trial runs use their own data without touching the real app's.
if (process.env.MOTORPOOL_DATA) app.setPath('userData', process.env.MOTORPOOL_DATA)
app.setAppUserModelId('dev.motorpool.app')

const cipher: Cipher = {
  encrypt: (plain) => {
    if (!safeStorage.isEncryptionAvailable()) throw new AppError('no-encryption', 'Windows encryption is not available, so secrets cannot be saved.')
    return safeStorage.encryptString(plain).toString('base64')
  },
  decrypt: (sealed) => safeStorage.decryptString(Buffer.from(sealed, 'base64'))
}

function show(): void {
  if (!window) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    show: false,
    icon: ICON,
    backgroundColor: '#0E0F10',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#B2B5BB', height: 40 },
    webPreferences: { preload: join(ROOT, '../preload/index.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  window.once('ready-to-show', () => window?.show())
  window.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    window?.hide()
  })
  window.on('closed', () => (window = null))
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  void window.loadURL(PAGE)
}

/** Our page may put text on the clipboard. Everything else is refused, reading it included. */
function allowOnlyCopying(): void {
  const isCopying = (contents: WebContents | null, permission: string, { isMainFrame, requestingUrl }: { isMainFrame: boolean; requestingUrl?: string }): boolean =>
    permission === 'clipboard-sanitized-write' && contents !== null && contents === window?.webContents && isMainFrame && isOurPage(requestingUrl)
  // Some features only check and never ask, and without a check handler Electron would let them.
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) => isCopying(contents, permission, details))
  session.defaultSession.setPermissionRequestHandler((contents, permission, answer, details) => answer(isCopying(contents, permission, details)))
}

function shellHandlers(core: App): Handlers {
  return {
    ...core.handlers,
    'dialog.pickFolder': async ({ title }) => {
      const result = await dialog.showOpenDialog(window!, { title, properties: ['openDirectory'] })
      return result.filePaths[0] ?? null
    },
    'dialog.pickProgram': async ({ title }) => {
      const result = await dialog.showOpenDialog(window!, { title, properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] })
      return result.filePaths[0] ?? null
    },
    'editors.list': () => editorList(core.settings().editor, PROGRAMS),
    'servers.open': async ({ id, target }) => {
      const server = core.servers().find((s) => s.id === id)
      if (!server) throw new AppError('no-server', 'That server is no longer in the list.')
      const folder = dataOf(server.launch)?.dir ?? server.rootDir
      if (target === 'folder') {
        const failure = await shell.openPath(server.rootDir)
        if (failure) throw new AppError('open', failure)
      } else if (target === 'editor') await openFolder(await editorFor(core.settings().editor, PROGRAMS), folder)
      else if (target === 'game') {
        const { port } = await core.viewOf(server)
        if (!port) throw new AppError('no-port', 'Its port is not known, so it cannot be joined from here.')
        await shell.openExternal(`fivem://connect/127.0.0.1:${port}`)
      } else {
        const url = panelUrlOf(server.launch)
        if (!url) throw new AppError('no-panel', 'This server has no web panel.')
        await shell.openExternal(url)
      }
    }
  }
}

async function quit(core: App): Promise<void> {
  const running = core.servers().filter((s) => ['starting', 'running', 'stopping'].includes(core.supervisor.state(s.id).status))
  if (running.length || core.jobs.busy) {
    const names = running.map((s) => s.name).join(', ')
    show()
    const { response } = await dialog.showMessageBox(window!, {
      type: 'question',
      buttons: [running.length ? 'Stop and quit' : 'Cancel jobs and quit', 'Keep running'],
      defaultId: 1,
      cancelId: 1,
      message: running.length ? `Stop ${names} and quit?` : 'Something is still in progress',
      detail: core.jobs.busy ? 'Unfinished jobs will be cancelled and cleaned up.' : 'Closing the window instead keeps servers running in the tray.'
    })
    if (response !== 0) return
  }
  quitting = true
  agentPipe?.close()
  // Whatever goes wrong here, the app must still end.
  await core.close().catch((e) => console.error(messageOf(e)))
  app.quit()
}

/** White on a dark taskbar, near black on a light one. A path lets Windows pick the size for the display. */
const trayIcon = (): string => join(RESOURCES, nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? 'tray-on-dark.ico' : 'tray-on-light.ico')

function buildTray(core: App): void {
  tray = new Tray(trayIcon())
  nativeTheme.on('updated', () => tray?.setImage(trayIcon()))
  tray.on('click', show)
  refreshTray(core)
}
function refreshTray(core: App): void {
  if (!tray) return
  const active = core.servers().filter((s) => core.supervisor.state(s.id).status === 'running')
  tray.setToolTip(active.length ? `Motorpool: ${active.map((s) => s.name).join(', ')} running` : 'Motorpool: nothing running')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Motorpool', click: show },
      { type: 'separator' },
      ...active.map((s) => ({ label: `Stop ${s.name}`, click: () => void core.supervisor.stop(s.id).catch((e) => dialog.showErrorBox('Could not stop it', messageOf(e))) })),
      { type: 'separator' as const },
      { label: 'Quit', click: () => void quit(core) }
    ])
  )
}

async function main(): Promise<void> {
  await app.whenReady()
  Menu.setApplicationMenu(process.env.ELECTRON_RENDERER_URL ? Menu.getApplicationMenu() : null)
  allowOnlyCopying()

  const table = new WindowsProcessTable()
  let core: App | null = null
  const emit = (event: AppEvent): void => {
    if (window && !window.isDestroyed()) window.webContents.send('event', event)
    if (event.type === 'servers.changed' && core) refreshTray(core)
  }
  const appDir = app.getPath('userData')
  const agentProgram = { exe: process.execPath, script: join(ROOT, 'mcp.js'), dataDir: process.env.MOTORPOOL_DATA || null }
  const ready = createApp({ appDir, homeDir: homedir(), cipher, table, trash: (path) => shell.trashItem(path), emit, agentProgram })

  ipcMain.handle('call', async (event, method: unknown, input: unknown) => {
    // Only our own page may ask for anything.
    if (event.senderFrame !== window?.webContents.mainFrame || !isOurPage(event.senderFrame?.url)) throw new Error('Refused')
    return dispatch(shellHandlers(await ready), method, input)
  })
  createWindow()
  core = await ready
  buildTray(core)

  const running = core
  // Fetched early, so the New server form does not have to wait for the network.
  void Promise.resolve(core.handlers['artifacts.catalog']({ refresh: true })).catch(() => undefined)
  const watch = async (): Promise<void> => {
    if (!quitting) await running.observe().catch((e) => console.error(messageOf(e)))
    if (!quitting) setTimeout(watch, window?.isVisible() ? WATCH_MS : WATCH_MS * 6)
  }
  // Agents are let in after the first look, so they never see servers that run as stopped.
  void watch().then(async () => {
    if (!quitting) agentPipe = await servePipe(pipeOf(appDir), core!.answerAgent).catch((e) => (console.error('agent pipe', messageOf(e)), null))
  })

  app.on('second-instance', show)
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    void quit(running)
  })
  app.on('will-quit', () => table.dispose())
  // Windows is shutting down: there is no time to ask.
  window?.on('session-end', () => (quitting = true))
}

if (app.requestSingleInstanceLock()) {
  main().catch((e) => {
    dialog.showErrorBox('Motorpool could not start', messageOf(e))
    quitting = true
    app.exit(1)
  })
} else app.quit()
