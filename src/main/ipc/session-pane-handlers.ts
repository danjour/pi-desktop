import { ipcMain, type WebContents } from 'electron'
import { agentEngineLabel, DEFAULT_AGENT_ENGINE_LABEL } from '../../shared/agent-engine-label'
import { t } from '../../shared/i18n'
import {
  IPC_CHANNELS, isRuntimeBusy, promptRefusal,
  type PiResponseEvent, type PiRpcEvent, type SessionPaneEvent, type SessionPaneMessagesResponse, type SessionRuntimeInfo,
} from '../../shared/ipc-contracts'
import { buildPlanningPrompt } from '../../shared/planning-prompt'
import type { PiRpcManager } from '../pi-rpc-manager'
import type { IpcContext } from './context'
import { readRuntimeMessages, readStoppedRuntimeMessages } from './session-runtime-io'
import { loadAppSettings } from './settings'
import { isObject, isString, MAX_SUBMISSION_TEXT_LENGTH } from './validation'

interface PaneTarget {
  runtime: SessionRuntimeInfo
  manager: PiRpcManager
}

function accepted(response: PiResponseEvent | null): PiResponseEvent {
  if (response?.success !== true) throw new Error(response?.error || t('errors.pi.commandFailedFallback'))
  return response
}

function requireIdle(runtime: SessionRuntimeInfo, engineBusy = false): void {
  if (!engineBusy && !isRuntimeBusy(runtime.activity)) return
  throw new Error(runtime.activity === 'needs-approval'
    ? t('quickChat.needsApproval')
    : t('chat.reattached.stillWorking', { agent: agentEngineLabel(runtime.engine) ?? DEFAULT_AGENT_ENGINE_LABEL }))
}

/** Panes observe existing runtimes. They never open a session, start a child or change either active pointer. */
export function registerSessionPaneHandlers(ctx: IpcContext): void {
  const wm = ctx.workspaceManager
  const submitting = new Set<PiRpcManager>()

  function targetFor(runtimeId: unknown): PaneTarget {
    if (!isString(runtimeId) || !runtimeId.trim()) throw new Error('A non-empty runtimeId is required')
    const runtime = wm.getSessionRuntime(runtimeId)
    const manager = wm.getSessionRuntimeManager(runtimeId)
    if (!runtime || runtime.closed || !manager) throw new Error(t('errors.session.runtimeNotFound', { runtimeId }))
    return { runtime, manager }
  }

  // A restart reuses the manager and a fork can even reuse the process. Neither
  // should turn a pending read or send into an operation on another session.
  function currentBinding({ runtime, manager }: PaneTarget): SessionRuntimeInfo {
    const current = wm.getSessionRuntime(runtime.runtimeId)
    if (!current || current.closed || wm.getSessionRuntimeManager(runtime.runtimeId) !== manager ||
      current.status !== runtime.status || current.pid !== runtime.pid ||
      current.sessionPath !== runtime.sessionPath || current.sessionId !== runtime.sessionId) {
      throw new Error(t('quickChat.errors.staleBinding'))
    }
    return current
  }

  ipcMain.handle(IPC_CHANNELS.SESSION_PANE_MESSAGES, async (event, id: unknown): Promise<SessionPaneMessagesResponse> => {
    ctx.assertMainSender(event)
    const target = targetFor(id)
    const { manager, runtime } = target
    if (runtime.status !== 'running') {
      const messages = await readStoppedRuntimeMessages(runtime)
      currentBinding(target)
      return { type: 'response', command: 'get_messages', success: true, data: { messages, streaming: null } }
    }
    const response = await readRuntimeMessages(wm, manager)
    currentBinding(target)
    if (!isObject(response) || response.success !== true || !isObject(response.data) || !Array.isArray(response.data.messages)) {
      throw new Error(promptRefusal(response)?.reason || t('quickChat.errors.stateUnavailable'))
    }
    const prefix = manager.getStreamingText()
    return {
      ...response, type: 'response', command: 'get_messages', success: true,
      data: { ...response.data, messages: response.data.messages, streaming: prefix.content || prefix.thinking ? prefix : null },
    }
  })

  ipcMain.handle(IPC_CHANNELS.SESSION_PANE_PROMPT, async (event, id: unknown, text: unknown): Promise<PiResponseEvent> => {
    ctx.assertMainSender(event)
    if (!isString(text) || text.length > MAX_SUBMISSION_TEXT_LENGTH || !text.trim()) throw new Error('Invalid pane prompt')
    const target = targetFor(id)
    const { runtime, manager } = target
    const { runtimeId } = runtime
    if (runtime.status !== 'running') throw new Error(t('errors.pi.processNotRunning'))
    if (submitting.has(manager)) throw new Error(t('quickChat.errors.submitting'))
    requireIdle(runtime)
    submitting.add(manager)
    let sent = false
    try {
      const [state, { permissionMode }] = await Promise.all([manager.sendCommand({ type: 'get_state' }), loadAppSettings(wm)])
      const current = currentBinding(target)
      if (!state?.success || !isObject(state.data) || typeof state.data.isStreaming !== 'boolean') {
        throw new Error(state?.error || t('quickChat.errors.stateUnavailable'))
      }
      requireIdle(current, state.data.isStreaming || state.data.isCompacting === true)
      if (!wm.ownsRuntimeSession(runtimeId, state)) throw new Error(t('quickChat.errors.staleBinding'))
      if (current.permissionMode !== permissionMode) {
        throw new Error(t('chat.permissionModeRestart.idle', {
          agent: agentEngineLabel(manager.getEngineKind()), mode: t(`permissionMode.${permissionMode}.label`),
        }))
      }
      const message = permissionMode === 'plan-readonly' ? buildPlanningPrompt(text) : text
      // Mark only this runtime busy before yielding. WorkspaceManager settles
      // both Pi refusals and OMP's later prompt_result when no turn starts.
      wm.setSessionRuntimeActivity(runtimeId, 'working')
      sent = true
      return accepted(await wm.promptSessionRuntime(runtimeId, message))
    } catch (error) {
      const current = sent ? wm.getSessionRuntime(runtimeId) : null
      if (current?.activity === 'working' && current.pid === runtime.pid) wm.setSessionRuntimeActivity(runtimeId, 'failed')
      throw error
    } finally {
      submitting.delete(manager)
    }
  })

  ipcMain.handle(IPC_CHANNELS.SESSION_PANE_ABORT, async (event, id: unknown): Promise<PiResponseEvent> => {
    ctx.assertMainSender(event)
    const { runtime, manager } = targetFor(id)
    if (runtime.status !== 'running') throw new Error(t('errors.pi.processNotRunning'))
    return accepted(await manager.sendCommand({ type: 'abort' }))
  })

  // Only watched managers get a listener. A watch retains an empty tab against
  // pruning, not against the live-process budget. It belongs to one document.
  const watches = new Map<string, () => void>()
  let owner: WebContents | null = null
  function clear(): void {
    for (const dispose of watches.values()) dispose()
    watches.clear()
    owner?.off('did-navigate', clear)
    owner?.off('render-process-gone', clear)
    owner?.off('destroyed', clear)
    owner = null
  }
  function unwatch(id: string): void {
    watches.get(id)?.()
    watches.delete(id)
    if (!watches.size) clear()
  }
  wm.onSessionRuntime(({ closed, runtimeId }) => {
    if (closed) unwatch(runtimeId)
  })
  wm.onWorkspaceRemoved(() => {
    // Removing a whole project drops its runtimes without individual closed markers.
    for (const id of watches.keys()) if (!wm.getSessionRuntimeManager(id)) unwatch(id)
  })

  ipcMain.handle(IPC_CHANNELS.SESSION_WATCH_PANES, async (event, ids: unknown): Promise<void> => {
    ctx.assertMainSender(event)
    if (!Array.isArray(ids)) throw new Error('runtimeIds must be an array')
    // Validate the entire replacement first; a malformed request must not
    // silently leave the document subscribed to a partial set of panes.
    const next = new Map<string, PiRpcManager>()
    for (const id of ids) {
      const { runtime, manager } = targetFor(id)
      next.set(runtime.runtimeId, manager)
    }
    const { sender } = event
    if (owner && sender !== owner) clear()
    for (const id of watches.keys()) if (!next.has(id)) unwatch(id)
    if (!next.size) return
    if (!owner) {
      owner = sender
      sender.once('did-navigate', clear)
      sender.once('render-process-gone', clear)
      sender.once('destroyed', clear)
    }
    for (const [runtimeId, manager] of next) {
      if (watches.has(runtimeId)) continue
      const release = wm.retainSessionRuntime(runtimeId)
      const forward = (event: PiRpcEvent): void => {
        // The existing router alone owns approvals. Activating the runtime
        // and flushing its pending UI is the only way to answer from main.
        if (event.type === 'extension_ui_request' || event.type === 'response' || sender.isDestroyed()) return
        sender.send(IPC_CHANNELS.EVENT_SESSION_PANE, { runtimeId, event } satisfies SessionPaneEvent)
      }
      manager.on('event', forward)
      watches.set(runtimeId, () => {
        manager.off('event', forward)
        release()
      })
    }
  })
}
