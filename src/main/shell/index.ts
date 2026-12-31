import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, safeStorage, session, shell, Tray, type WebContents } from 'electron'
import type { AppEvent } from '@shared/contract'
import { createApp, type App } from '../core/app'
import { closingQuestion, type Closing } from '../core/closing'
import { editorFor, editorList, openFolder, type ProgramFolders } from '../core/editors'
import { AppError, messageOf } from '../core/errors'
import { joinInGame } from '../core/game'
import { dataOf, panelUrlOf } from '../core/launch'
import { pipeOf, servePipe, type PipeServer } from '../core/pipe'
import { WindowsProcessTable } from '../core/processes'
import { Updates } from '../core/updates'
import type { Cipher } from '../core/vault'
import { dispatch, type Handlers } from './ipc'
import { isInstalled, releases } from './updater'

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
/** True from the question until the app ends or the user says no, so Quit and Update never both close it. */
let leaving = false
/** What the page last said about text that would be lost. */
let hasUnsaved = false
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
  window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) hasUnsaved = false
  })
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

function shellHandlers(core: App, updates: Updates): Handlers {
  return {
    ...core.handlers,
    'updates.get': () => updates.get(),
    'updates.check': () => updates.check(),
    'updates.install': () => updates.install(),
    'updates.setUnsaved': (unsaved) => void (hasUnsaved = unsaved),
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
        await joinInGame(port)
      } else {
        const url = panelUrlOf(server.launch)
        if (!url) throw new AppError('no-panel', 'This server has no web panel.')
        await shell.openExternal(url)
      }
    }
  }
}

const runningServers = (core: App): string[] =>
  core
    .servers()
    .filter((s) => ['starting', 'running', 'stopping'].includes(core.supervisor.state(s.id).status))
    .map((s) => s.name)

async function confirmClosing(core: App, purpose: Closing['purpose']): Promise<boolean> {
  const question = closingQuestion({ purpose, running: runningServers(core), hasJobs: core.jobs.busy, hasUnsaved })
  if (!question) return true
  show()
  const { response } = await dialog.showMessageBox(window!, { type: 'question', defaultId: 1, cancelId: 1, ...question })
  return response === 0
}
async function mayLeave(core: App, purpose: Closing['purpose']): Promise<boolean> {
  if (leaving) {
    show()
    return false
  }
  leaving = true
  let agreed = false
  try {
    agreed = await confirmClosing(core, purpose)
  } finally {
    leaving = agreed
  }
  return agreed
}

async function openAgentPipe(core: App): Promise<void> {
  agentPipe = await servePipe(pipeOf(app.getPath('userData')), core.answerAgent).catch((e) => (console.error('agent pipe', messageOf(e)), null))
}
async function closeCore(core: App): Promise<void> {
  agentPipe?.close()
  await core.close()
}

async function quit(core: App): Promise<void> {
  if (!(await mayLeave(core, 'quit'))) return
  quitting = true
  // Whatever goes wrong here, the app must still end.
  await closeCore(core).catch((e) => console.error(messageOf(e)))
  app.quit()
}

function updatesFor(core: App, isInstalledCopy: boolean, emit: (event: AppEvent) => void): Updates {
  return new Updates({
    current: app.getVersion(),
    source: isInstalledCopy ? releases() : null,
    emit: (update) => emit({ type: 'update', update }),
    confirmClose: () => mayLeave(core, 'update'),
    close: async () => {
      await closeCore(core)
      const left = runningServers(core)
      if (left.length) throw new AppError('still-running', `${left.join(', ')} could not be stopped, so the update was not installed.`)
    },
    reopen: () => {
      leaving = false
      core.reopen()
      void openAgentPipe(core)
    },
    exit: () => {
      quitting = true
      app.quit()
    }
  })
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
  const opening = createApp({ appDir, homeDir: homedir(), cipher, table, trash: (path) => shell.trashItem(path), emit, agentProgram })
  const ready = Promise.all([opening, app.isPackaged && isInstalled()]).then(([core, isInstalledCopy]) => ({ core, updates: updatesFor(core, isInstalledCopy, emit) }))

  ipcMain.handle('call', async (event, method: unknown, input: unknown) => {
    // Only our own page may ask for anything.
    if (event.senderFrame !== window?.webContents.mainFrame || !isOurPage(event.senderFrame?.url)) throw new Error('Refused')
    const { core, updates } = await ready
    return dispatch(shellHandlers(core, updates), method, input)
  })
  createWindow()
  const { core: running, updates } = await ready
  core = running
  buildTray(running)
  updates.watch()

  // Fetched early, so the New server form does not have to wait for the network.
  void Promise.resolve(running.handlers['artifacts.catalog']({ refresh: true })).catch(() => undefined)
  const watch = async (): Promise<void> => {
    if (!quitting) await running.observe().catch((e) => console.error(messageOf(e)))
    if (!quitting) setTimeout(watch, window?.isVisible() ? WATCH_MS : WATCH_MS * 6)
  }
  // Agents are let in after the first look, so they never see servers that run as stopped.
  void watch().then(async () => {
    if (!quitting) await openAgentPipe(running)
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
