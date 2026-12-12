import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { IPC_CHANNELS, type SessionPaneEvent } from '../shared/ipc-contracts'
import type { PiDesktopAPI } from './index'

test('pane subscriptions expose only runtime and transcript, independent of native IPC and the active chat', async () => {
  const require = createRequire(import.meta.url)
  require('electron')
  const electron = require.cache[require.resolve('electron')]!
  const original = electron.exports
  const ipcRenderer = new EventEmitter()
  let api!: PiDesktopAPI
  electron.exports = {
    ipcRenderer,
    contextBridge: { exposeInMainWorld(_name: string, value: PiDesktopAPI) { api = value } },
  }
  try {
    // The preload captures Electron and exposes its bridge at import time.
    await import('./index')
    const nativeEvent = { sender: ipcRenderer }
    const pane: SessionPaneEvent = { runtimeId: 'background', event: { type: 'agent_start' } }
    const first: unknown[][] = []
    const second: unknown[][] = []
    const offFirst = api.session.onPaneEvent((...args) => first.push(args))
    const offSecond = api.session.onPaneEvent((...args) => second.push(args))
    ipcRenderer.emit(IPC_CHANNELS.EVENT_PI, nativeEvent, pane.event)
    ipcRenderer.emit(IPC_CHANNELS.EVENT_SESSION_PANE, nativeEvent, pane)
    offFirst()
    ipcRenderer.emit(IPC_CHANNELS.EVENT_SESSION_PANE, nativeEvent, { ...pane, runtimeId: 'another' })
    offSecond()
    ipcRenderer.emit(IPC_CHANNELS.EVENT_SESSION_PANE, nativeEvent, pane)
    assert.deepEqual(first, [['background', pane.event]])
    assert.deepEqual(second, [['background', pane.event], ['another', pane.event]])
  } finally {
    electron.exports = original
  }
})
