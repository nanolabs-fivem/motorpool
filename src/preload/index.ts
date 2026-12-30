import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { AppEvent, MotorpoolApi, Reply } from '@shared/contract'

const api: MotorpoolApi = {
  call: async (method, ...args) => {
    const reply: Reply<never> = await ipcRenderer.invoke('call', method, args[0])
    // Only plain values survive the bridge, so the message carries everything the UI needs.
    if (!reply.ok) throw new Error(reply.error.message)
    return reply.value
  },
  on: (listener) => {
    const relay = (_: IpcRendererEvent, event: AppEvent): void => listener(event)
    ipcRenderer.on('event', relay)
    return () => void ipcRenderer.off('event', relay)
  }
}
contextBridge.exposeInMainWorld('motorpool', api)
