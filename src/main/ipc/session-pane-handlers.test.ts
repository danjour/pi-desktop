import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import type { IpcMainInvokeEvent } from 'electron'
import {
  IPC_CHANNELS as IPC, type PiResponseEvent, type PiRpcEvent, type SessionPaneEvent, type SessionPaneMessagesResponse,
} from '../../shared/ipc-contracts'
import { stripInjectedPreamble } from '../../shared/session-preview'
import { makeTempDir } from '../../shared/temp-dir.test-helper'
import { configureGuiDataDir } from '../app-data-paths'
import { createPiEventRouter } from '../pi-event-router'
import type { PiRpcManager } from '../pi-rpc-manager'
import type { IpcContext } from './context'

// Load main modules only once the Electron registrar has been replaced.
type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
const handlers = new Map<string, Handler>()
const require = createRequire(import.meta.url)
require('electron')
const electron = require.cache[require.resolve('electron')]!
const original = electron.exports
before(() => {
  electron.exports = {
    ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
    app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => process.cwd() },
  }
})
after(() => { electron.exports = original })

// Feed the engine's wire format so the real delta tracker and both event
// streams (generic and named, including approvals) see the same inputs.
function receive(manager: PiRpcManager, event: PiRpcEvent): void {
  manager['handleLine'](JSON.stringify(event))
}

async function fixture(t: TestContext) {
  const root = makeTempDir('pi-panes-')
  configureGuiDataDir(root)
  const { WorkspaceManager } = await import('../workspace-manager')
  const { registerSessionPaneHandlers } = await import('./session-pane-handlers')
  const { saveAppSettings } = await import('./settings')
  await saveAppSettings({ permissionMode: 'plan-readonly' })
  const wm = new WorkspaceManager()
  const updates: SessionPaneEvent[] = []
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: {}, isDestroyed: () => false,
    send(channel: string, payload: SessionPaneEvent) {
      assert.equal(channel, IPC.EVENT_SESSION_PANE)
      updates.push(payload)
    },
  })
  t.after(async () => {
    contents.emit('destroyed')
    await wm.stopAll()
  })
  const event = { sender: contents, senderFrame: contents.mainFrame } as unknown as IpcMainInvokeEvent
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args)
  const workspace = await wm.createWorkspace('Project', root)
  async function live(id: string, pid: number) {
    const { runtimeId } = await wm.createNewSessionRuntime(workspace.id)
    const manager = wm.getSessionRuntimeManager(runtimeId)!
    const state = { sessionFile: join(root, `${id}.jsonl`), sessionId: id, isStreaming: false, isCompacting: false }
    const commands: Record<string, unknown>[] = []
    manager.getStatus = () => ({ status: 'running', pid, error: null, engine: 'pi' })
    manager.getEngineKind = () => 'pi'
    manager.start = async () => manager.getStatus()
    manager.sendCommand = async (command): Promise<PiResponseEvent> => {
      commands.push(command)
      if (command.type === 'prompt') {
        receive(manager, { type: 'agent_start' })
        receive(manager, { type: 'agent_end', messages: [] })
      }
      const data = command.type === 'get_messages' ? { messages: [{ role: 'user', content: id }] } : state
      return { type: 'response', command: String(command.type), success: true, data }
    }
    // Use the real binding and claim path, with no child process.
    await wm.startSessionRuntime(runtimeId, { env: { PI_DESKTOP_PERMISSION_MODE: 'plan-readonly' } })
    manager.start = async () => assert.fail('a pane must not start or restart a process')
    commands.length = 0
    return { runtimeId, manager, state, commands }
  }
  const background = await live('background', 11)
  const active = await live('active', 12)
  registerSessionPaneHandlers({
    workspaceManager: wm,
    assertMainSender(candidate: IpcMainInvokeEvent) {
      if (candidate.sender !== event.sender || candidate.senderFrame !== event.senderFrame) throw new Error('Unauthorized')
    },
  } as IpcContext)
  return { root, wm, workspace, background, active, contents, updates, event, invoke, saveAppSettings }
}

test('a background pane gets its own streaming prefix, plan prompt and abort without switching sessions', async (t) => {
  const { wm, background, active, invoke } = await fixture(t)
  const { runtimeId, manager, commands } = background
  receive(manager, { type: 'message_update', message: {}, assistantMessageEvent: { type: 'text_delta', delta: 'prefix' } })
  const history = await invoke(IPC.SESSION_PANE_MESSAGES, runtimeId) as SessionPaneMessagesResponse
  assert.deepEqual(history.data.messages, [{ role: 'user', content: 'background' }])
  assert.deepEqual(history.data.streaming, { content: 'prefix', thinking: '' })
  receive(manager, { type: 'message_end', message: {} })
  const response = await invoke(IPC.SESSION_PANE_PROMPT, runtimeId, 'inspect this') as PiResponseEvent
  assert.equal(response.success, true)
  const prompt = commands.find((command) => command.type === 'prompt')!
  assert.notEqual(prompt.message, 'inspect this')
  assert.equal(stripInjectedPreamble(String(prompt.message)), 'inspect this')
  assert.equal(wm.getSessionRuntime(runtimeId)?.activity, 'completed')
  receive(manager, { type: 'agent_start' })
  const aborted = await invoke(IPC.SESSION_PANE_ABORT, runtimeId) as PiResponseEvent
  assert.equal(aborted.success, true)
  assert.equal(commands.at(-1)?.type, 'abort')
  assert.deepEqual(active.commands, [])
  assert.equal(wm.getActiveSessionRuntime()?.runtimeId, active.runtimeId)
})

test('stopped panes read bounded file history passively, and cannot prompt or abort', async (t) => {
  const { root, wm, workspace, active, invoke } = await fixture(t)
  const file = join(root, 'saved.jsonl')
  const message = { role: 'user', content: 'saved question' }
  await writeFile(file, JSON.stringify({ type: 'message', message }) + '\n')
  const { runtimeId } = wm.openSessionRuntime(workspace.id, file)
  wm.getSessionRuntimeManager(runtimeId)!.start = async () => assert.fail('a passive read must not start an engine')
  await invoke(IPC.SESSION_WATCH_PANES, [runtimeId])
  const history = await invoke(IPC.SESSION_PANE_MESSAGES, runtimeId) as SessionPaneMessagesResponse
  assert.deepEqual(history.data, { messages: [message], streaming: null })
  await assert.rejects(invoke(IPC.SESSION_PANE_PROMPT, runtimeId, 'no'))
  await assert.rejects(invoke(IPC.SESSION_PANE_ABORT, runtimeId))
  assert.equal(wm.getSessionRuntime(runtimeId)?.status, 'stopped')
  assert.equal(wm.getActiveSessionRuntime()?.runtimeId, active.runtimeId)
})

test('foreign senders, subframes, stale IDs and malformed payloads cannot reach a runtime or install a watch', async (t) => {
  const { background, active, invoke, event, updates } = await fixture(t)
  const id = background.runtimeId
  for (const channel of [IPC.SESSION_PANE_MESSAGES, IPC.SESSION_PANE_PROMPT, IPC.SESSION_PANE_ABORT, IPC.SESSION_WATCH_PANES]) {
    const args = channel === IPC.SESSION_WATCH_PANES ? [[id]] : [id, 'prompt']
    for (const foreign of [{ ...event, sender: {} }, { ...event, senderFrame: {} }]) {
      await assert.rejects(handlers.get(channel)!(foreign as IpcMainInvokeEvent, ...args), /Unauthorized/)
    }
    for (const bad of [null, {}, '', 'missing']) {
      await assert.rejects(invoke(channel, channel === IPC.SESSION_WATCH_PANES ? [id, bad] : bad, 'prompt'))
    }
  }
  await assert.rejects(invoke(IPC.SESSION_WATCH_PANES, id))
  for (const bad of [' ', 1, { message: 'injected' }, 'x'.repeat(1_000_001)]) {
    await assert.rejects(invoke(IPC.SESSION_PANE_PROMPT, id, bad))
  }
  receive(background.manager, { type: 'agent_start' })
  assert.deepEqual(updates, [])
  assert.deepEqual(background.commands, [])
  assert.deepEqual(active.commands, [])
})

test('a pending send cannot be duplicated, retargeted after close, or block a different pane', async (t) => {
  const { wm, background, active, invoke } = await fixture(t)
  const pending = once(background.manager, 'release-state')
  const send = background.manager.sendCommand
  background.manager.sendCommand = async (command) => {
    if (command.type === 'get_state') await pending
    return send(command)
  }
  const first = invoke(IPC.SESSION_PANE_PROMPT, background.runtimeId, 'first')
  await assert.rejects(invoke(IPC.SESSION_PANE_PROMPT, background.runtimeId, 'duplicate'))
  await invoke(IPC.SESSION_PANE_PROMPT, active.runtimeId, 'independent')
  await wm.closeSessionRuntime(background.runtimeId)
  background.manager.emit('release-state')
  await assert.rejects(first)
  assert.equal(background.commands.some((cmd) => cmd.type === 'prompt'), false)
  assert.equal(active.commands.filter((cmd) => cmd.type === 'prompt').length, 1)
})

test('a pane never steers, adopts a different session file, or submits with stale permissions', async (t) => {
  const { wm, background, active, invoke, saveAppSettings } = await fixture(t)
  const { runtimeId, state, commands } = background
  const submit = () => invoke(IPC.SESSION_PANE_PROMPT, runtimeId, 'no')
  for (const activity of ['working', 'needs-approval'] as const) {
    wm.setSessionRuntimeActivity(runtimeId, activity)
    await assert.rejects(submit())
  }
  wm.setSessionRuntimeActivity(runtimeId, null)
  state.isStreaming = true
  await assert.rejects(submit())
  state.isStreaming = false
  state.isCompacting = true
  await assert.rejects(submit())
  state.isCompacting = false
  const originalPath = state.sessionFile
  state.sessionFile = active.state.sessionFile
  await assert.rejects(submit())
  assert.equal(wm.getSessionRuntime(runtimeId)?.sessionPath, originalPath)
  state.sessionFile = originalPath
  await saveAppSettings({ permissionMode: 'ask-edits' })
  await assert.rejects(submit())
  assert.ok(commands.every((cmd) => cmd.type === 'get_state'))
  assert.equal(wm.getSessionRuntime(runtimeId)?.activity, null)
})

test('engine refusals reject with their reason and a failed prompt does not strand the pane as working', async (t) => {
  const { wm, background, invoke } = await fixture(t)
  const { manager, runtimeId } = background
  const send = manager.sendCommand
  manager.sendCommand = async (cmd): Promise<PiResponseEvent | null> => cmd.type === 'get_state' ? send(cmd) : {
    type: 'response', command: String(cmd.type), success: false, error: 'engine refused',
  }
  await assert.rejects(invoke(IPC.SESSION_PANE_PROMPT, runtimeId, 'try'), /engine refused/)
  assert.equal(wm.getSessionRuntime(runtimeId)?.activity, 'failed')
  assert.equal(wm.getSessionRuntime(runtimeId)?.promptRefusal, 'engine refused')
  await assert.rejects(invoke(IPC.SESSION_PANE_ABORT, runtimeId), /engine refused/)
  await assert.rejects(invoke(IPC.SESSION_PANE_MESSAGES, runtimeId), /engine refused/)
})

test('only subscribed panes receive events; replacing, clearing, closing and reloading release those views', async (t) => {
  const { wm, background, active, invoke, updates, contents } = await fixture(t)
  const watch = (...ids: string[]) => invoke(IPC.SESSION_WATCH_PANES, ids)
  const delta: PiRpcEvent = { type: 'message_update', message: {}, assistantMessageEvent: { type: 'text_delta', delta: 'a' } }
  await watch(background.runtimeId, background.runtimeId)
  receive(active.manager, delta)
  receive(background.manager, delta)
  await watch(active.runtimeId)
  receive(background.manager, delta)
  receive(active.manager, delta)
  assert.deepEqual(updates.map((update) => update.runtimeId), [background.runtimeId, active.runtimeId])
  assert.deepEqual(updates[0].event, { ...delta, assistantMessageEvent: { ...delta.assistantMessageEvent, offset: 0 } })
  await watch()
  receive(active.manager, delta)
  for (const signal of ['did-navigate', 'render-process-gone', 'destroyed']) {
    await watch(background.runtimeId)
    contents.emit(signal)
    receive(background.manager, delta)
  }
  await watch(background.runtimeId)
  await wm.closeSessionRuntime(background.runtimeId)
  assert.deepEqual(background.manager.getStreamingText(), { content: '', thinking: '' }, 'a stopped process discarded the earlier prefix')
  receive(background.manager, delta)
  assert.equal(updates.length, 2)
})

test('watching keeps an empty pane open until its document releases it', async (t) => {
  const { wm, background, invoke, contents } = await fixture(t)
  await writeFile(background.state.sessionFile, JSON.stringify({ type: 'session', id: 'empty' }) + '\n')
  await invoke(IPC.SESSION_WATCH_PANES, [background.runtimeId])
  assert.deepEqual(await wm.pruneEmptySessionRuntimes(), [])
  contents.emit('did-navigate')
  assert.equal((await wm.pruneEmptySessionRuntimes())[0]?.runtimeId, background.runtimeId)
})

test('background approvals stay queued until the normal main activation and flush', async (t) => {
  const { wm, workspace, background, invoke, updates } = await fixture(t)
  const dialogs: PiRpcEvent[] = []
  const router = createPiEventRouter({
    getActiveManager: () => wm.getActivePiManager(), workspaceIdFor: (manager) => wm.workspaceIdFor(manager),
    broadcastEvent: (event) => dialogs.push(event), broadcastPendingCounts: () => {}, now: Date.now,
  })
  wm.onPiManager((manager) => router.attachManager(manager))
  await invoke(IPC.SESSION_WATCH_PANES, [background.runtimeId])
  const request: PiRpcEvent = { type: 'extension_ui_request', id: 'approval', method: 'confirm', message: 'Allow?' }
  receive(background.manager, request)
  assert.deepEqual(updates, [])
  assert.deepEqual(dialogs, [])
  assert.equal(wm.getSessionRuntime(background.runtimeId)?.activity, 'needs-approval')
  assert.equal(router.getPendingCounts()[workspace.id], 1)
  await wm.activateRuntime(workspace.id, background.runtimeId)
  router.flush(workspace.id)
  assert.deepEqual(dialogs, [request])
})
