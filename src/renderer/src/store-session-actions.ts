import { t } from '../../shared/i18n'
import { isRuntimeBusy, type SessionRuntimeInfo, type SessionState, type SessionStats } from '../../shared/ipc-contracts'
import { normalizeForkMessages, type ForkPoint } from '../../shared/fork-point'
import { pathsEqual } from '../../shared/path-compare'
import { EDITED_TITLE_MAX_CHARS, truncateTitle } from '../../shared/session-preview'
import { applyOmpSubagentList } from '../../shared/subagent-task'
import { resendPrompt } from './utils/compose-prompt'
import { retainChatMessageIdentity } from './chat-session-state'
import { markUnansweredToolCallsRunning } from './reattached-tool-calls'
import { sessionSwitchGate } from './store-session-gate'
import type { AppActions, AppState, StoreGet } from './store'

/** The store's set, which takes a partial or an updater. */
export type SessionSet = (partial: Partial<AppState & AppActions> | ((state: AppState & AppActions) => Partial<AppState & AppActions>)) => void

let sessionListRefreshInFlight = false
let sessionListRefreshQueued = false

export interface SessionActionDeps {
  bumpLoad(): number
  load(): number
  bumpActivation(): number
  activation(): number
  bumpHistory(): number
  history(): number
  historyRuntime(): string | null
  setHistoryRuntime(id: string | null): void
  bumpStateRequest(): number
  stateRequest(): number
  idleTurnState(): Partial<AppState>
  generateId(): string
  scheduleSessionListRefresh(get: StoreGet): void
  forgetChats(set: SessionSet, get: StoreGet, chatIds: readonly string[]): void
  beginSessionLoad(set: SessionSet, get: StoreGet, extraState?: Partial<AppState>): void
  failSessionLoad(set: SessionSet, get: StoreGet, content: string): void
  applyActivatedRuntime(set: SessionSet, get: StoreGet, runtime: SessionRuntimeInfo | null, workspaceId: string | undefined, extra?: Partial<AppState>): void
  reportSessionSwitchError(set: SessionSet, get: StoreGet, gen: number, err: unknown): void
  parseMessagesChunked(raw: unknown[], gen: number): Promise<import('./message-parsing').DisplayMessage[] | null>
  enqueueAttachBackfill(get: StoreGet): Promise<void>
  withPromptRefusal(messages: import('./message-parsing').DisplayMessage[], runtime: SessionRuntimeInfo | undefined): import('./message-parsing').DisplayMessage[]
  sessionNamePatch(state: AppState, sessionFile: string | null, name: string): Partial<AppState>
  sessionTitleForFork(sessionName: string | null | undefined, messages: import('./message-parsing').DisplayMessage[]): string | null
  runSessionCommand(get: StoreGet, command: () => Promise<unknown>, errorText: (detail: string) => string): Promise<{ success?: boolean; error?: string; data?: { cancelled?: boolean } } | null>
  forkPointOfMessage(get: StoreGet, messageId: string): Promise<ForkPoint>
  reportChatError(get: StoreGet, errorText: (detail: string) => string, err: unknown): void
}

/** Session actions of the app store. The counters and chat helpers stay in store.ts. */
export function createSessionActions(set: SessionSet, get: StoreGet, deps: SessionActionDeps): Pick<AppActions,
  'createNewSession' | 'launchTask' | 'closeSessionTab' | 'switchSession' | 'activateRuntime' | 'reloadActiveSession'
  | 'openSessionItem' | 'refreshSessionState' | 'refreshSubagentTasks' | 'selectSubagentTask' | 'setSubagentTaskStatus'
  | 'refreshSessionStats' | 'refreshSessionList' | 'setSessionName' | 'loadForkMessages' | 'forkFrom' | 'branchFromMessage'
  | 'editAndResend' | 'cloneBranch'
> {
  return {
  createNewSession: async () => {
    const gen = deps.bumpLoad()
    try {
      // A new session owns a new Pi process. Never stop or warn about the
      // session the user is leaving; it continues working in the background.
      const result = await window.piDesktop.session.createNew() as SessionRuntimeInfo | { success?: boolean; error?: string } | null
      if (gen !== deps.load()) return
      if (result && 'success' in result && result.success === false) {
        get().addMessage({
          id: deps.generateId(),
          role: 'system',
          content: result.error ?? t('store.messages.cannotCreateSession'),
          timestamp: Date.now(),
        })
        set(deps.idleTurnState())
        return
      }
      get().clearMessages()
      const runtime = result && 'runtimeId' in result ? result : null
      set({
        currentView: 'chat',
        sessionState: null,
        sessionStats: null,
        composerFocusRequested: true,
        // A new session has no history to wait for. Show the empty chat
        // immediately; the runtime event hydrates its generated session path
        // when Pi is ready, while piStatus still communicates startup.
        sessionLoading: false,
        ...(runtime ? {
          activeSessionRuntimeId: runtime.runtimeId,
          piStatus: runtime.status === 'stopped' ? 'starting' : runtime.status,
          piPid: runtime.pid,
          piEngine: runtime.engine ?? 'pi',
          piError: runtime.error,
        } : {}),
      })
      // The runtime start is intentionally asynchronous. Its runtime event
      // hydrates this empty chat once Pi is ready.
      deps.scheduleSessionListRefresh(get)
    } catch (err) {
      if (gen !== deps.load()) return
      get().addMessage({
        id: deps.generateId(),
        role: 'system',
        content: t('store.messages.newSessionError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  launchTask: async (options) => {
    const prompt = options.prompt.trim()
    if (!prompt) return false
    let workspaceId = options.workspaceId
    let gen = 0
    try {
      if (get().activeWorkspace?.id !== workspaceId) {
        if (!(await get().activateWorkspace(workspaceId, { awaitingSession: true }))) return false
      }
      let reusedWorktree = false
      if (options.isolated) {
        const label = prompt.split(/\r?\n/, 1)[0]?.trim().slice(0, 60) || t('store.messages.defaultTaskLabel')
        const knownWorkspaceIds = new Set(get().workspaces.map((workspace) => workspace.id))
        const workspace = await window.piDesktop.workspace.createTab({
          name: label,
          sourceWorkspaceId: workspaceId,
          taskPrompt: prompt,
          startPi: false,
        })
        reusedWorktree = knownWorkspaceIds.has(workspace.id) || workspace.managed === false
        await get().loadWorkspaces()
        if (!(await get().activateWorkspace(workspace.id, { awaitingSession: true }))) return false
        workspaceId = workspace.id
      }

      gen = deps.bumpLoad()
      const runtime = await window.piDesktop.session.launchTask({
        workspaceId,
        prompt,
      })
      if (gen !== deps.load()) return false
      get().clearMessages()
      set({
        currentView: 'chat',
        sessionState: null,
        sessionStats: null,
        sessionLoading: true,
        activeSessionRuntimeId: runtime.runtimeId,
        piStatus: runtime.status === 'stopped' ? 'starting' : runtime.status,
        piPid: runtime.pid,
        piEngine: runtime.engine ?? 'pi',
        piError: runtime.error,
      })
      if (reusedWorktree) {
        get().addMessage({
          id: deps.generateId(),
          role: 'system',
          content: t('store.messages.reusedWorktree'),
          timestamp: Date.now(),
        })
      }
      deps.scheduleSessionListRefresh(get)
      return true
    } catch (err) {
      if (gen !== 0 && gen !== deps.load()) return false
      get().addMessage({
        id: deps.generateId(),
        role: 'system',
        content: t('store.messages.taskLaunchError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      set({ sessionLoading: false })
      return false
    }
  },

  closeSessionTab: async (runtimeId) => {
    const runtime = get().sessionRuntimes[runtimeId]
    if (!runtime) return

    if (isRuntimeBusy(runtime.activity)) {
      const confirmed = await get().requestConfirm({
        title: t('store.confirm.closeSessionTabTitle'),
        message: t('store.confirm.closeSessionTabMessage'),
        confirmLabel: t('store.confirm.closeTabLabel'),
        cancelLabel: t('store.confirm.keepWorkingLabel'),
        danger: true,
      })
      if (!confirmed) return
    }

    const wasActive = runtimeId === get().activeSessionRuntimeId || runtime.active
    try {
      const result = await window.piDesktop.session.closeRuntime(runtimeId)
      if (!result) return

      // The main process broadcasts the closed marker, but remove locally too
      // so a renderer that races that event cannot leave a ghost tab behind.
      deps.forgetChats(set, get, [runtimeId])
      set((state) => {
        const { [runtimeId]: _closed, ...remaining } = state.sessionRuntimes
        return {
          sessionRuntimes: remaining,
          ...(state.activeSessionRuntimeId === runtimeId ? { activeSessionRuntimeId: null } : {}),
        }
      })

      if (wasActive) {
        const replacementPath = result.replacementSessionPath
        if (replacementPath) {
          await get().switchSession(replacementPath, get().activeWorkspace?.path)
        } else {
          get().clearMessages()
          set({
            sessionState: null,
            sessionStats: null,
            sessionLoading: false,
            activeSessionRuntimeId: null,
            piStatus: 'stopped',
            piPid: null,
            piError: null,
          })
        }
      }
      void get().refreshSessionList()
    } catch (err) {
      get().addMessage({
        id: deps.generateId(),
        role: 'system',
        content: t('store.messages.closeSessionError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  switchSession: async (path, projectPath) => {
    // Already on this session — avoid a full history reload. The explicit
    // sessionLoading check still handles a fast workspace switch that cleared
    // the view before the target runtime was bound.
    if (
      get().sessionState?.sessionFile === path &&
      !get().sessionLoading &&
      get().messages.length > 0
    ) {
      // A focus request outside chat is dropped, so open chat with it.
      set({ currentView: 'chat', composerFocusRequested: true })
      return
    }

    // Coalesce rapid clicks: only the last target starts hydration.
    sessionSwitchGate.path = path
    const gen = deps.bumpLoad()
    if (sessionSwitchGate.timer) {
      clearTimeout(sessionSwitchGate.timer)
      sessionSwitchGate.timer = null
    }
    if (sessionSwitchGate.resolve) {
      const prev = sessionSwitchGate.resolve
      sessionSwitchGate.resolve = null
      prev()
    }
    await new Promise<void>((resolve) => {
      sessionSwitchGate.resolve = resolve
      sessionSwitchGate.timer = setTimeout(() => {
        sessionSwitchGate.timer = null
        sessionSwitchGate.resolve = null
        resolve()
      }, 40)
    })
    if (gen !== deps.load() || sessionSwitchGate.path !== path) return

    const run = async (): Promise<void> => {
      if (gen !== deps.load() || sessionSwitchGate.path !== path) return
      try {
        deps.beginSessionLoad(set, get)
        const result = await window.piDesktop.session.switch(path, projectPath) as SessionRuntimeInfo | { success?: boolean; error?: string } | null
        if (gen !== deps.load()) return
        if (result && 'success' in result && result.success === false) {
          deps.failSessionLoad(set, get, result.error ?? t('store.messages.cannotActivateSession'))
          return
        }
        const runtime = result && 'runtimeId' in result ? result : null
        deps.applyActivatedRuntime(set, get, runtime, get().activeWorkspace?.id, { currentView: 'chat' })
      } catch (err) {
        deps.reportSessionSwitchError(set, get, gen, err)
      }
    }

    sessionSwitchGate.pipeline = sessionSwitchGate.pipeline.then(run, run)
    await sessionSwitchGate.pipeline
  },

  /**
   * Activate a runtime by id. A file-less session has no path for
   * switchSession, so Quick Chat's "Open in Main" comes here.
   */
  activateRuntime: async (workspaceId, runtimeId) => {
    const intent = deps.bumpActivation()
    const loadGen = deps.load()
    const superseded = (): boolean => intent !== deps.activation() || loadGen !== deps.load()
    if (!(await get().confirmDiscardEditorChanges()) || superseded()) return false
    // A workspace switch keeps the old turn running in the background; only a
    // swap inside one workspace abandons it.
    const sameWorkspace = get().activeWorkspace?.id === workspaceId
    if (sameWorkspace && !(await get().confirmSessionChange('switch'))) return false
    if (superseded()) return false
    // The catch reads gen, so it is declared outside the try.
    let gen = 0
    try {
      if (!sameWorkspace) {
        if (!(await get().activateWorkspace(workspaceId, { awaitingSession: true, skipDirtyConfirm: true }))) return false
        if (intent !== deps.activation()) return false
      }
      gen = deps.bumpLoad()
      const workspace = get().activeWorkspace
      if (!workspace || workspace.id !== workspaceId) return false
      deps.beginSessionLoad(set, get, { currentView: 'chat' })
      const runtime = await window.piDesktop.session.activateRuntime(workspaceId, runtimeId)
      if (gen !== deps.load() || !runtime) return false
      deps.applyActivatedRuntime(set, get, runtime, workspaceId)
      return true
    } catch (err) {
      deps.reportSessionSwitchError(set, get, gen, err)
      return false
    }
  },

  reloadActiveSession: async (options) => {
    const gen = deps.load()
    const refreshList = options?.refreshList ?? true

    // A runtime that has not finished starting cannot answer get_messages —
    // its 'running' event re-runs this. Ending the loading state here would
    // flash the empty new-session view between the click and startup.
    if (get().piStatus !== 'running') return

    const loadId = deps.bumpHistory()
    const runtimeId = get().activeSessionRuntimeId
    const workspaceId = get().activeWorkspace?.id
    const messagesAtStart = get().messages
    deps.setHistoryRuntime(runtimeId)
    const isCurrent = (): boolean => loadId === deps.history() && gen === deps.load() &&
      runtimeId === get().activeSessionRuntimeId && workspaceId === get().activeWorkspace?.id
    set({ sessionLoading: true })
    void get().refreshSessionState()
    void get().refreshSessionStats()

    try {
      const response = await window.piDesktop.session.getMessages()
      if (!isCurrent()) return

      if (response && typeof response === 'object') {
        const resp = response as {
          success?: boolean
          data?: {
            messages?: unknown[]
            truncatedFromStart?: boolean
            totalMessageCount?: number
          }
        }
        if (resp.success && resp.data?.messages) {
          const rawMessages = resp.data.messages as unknown[]
          const shippedCount = rawMessages.length
          const loaded = await deps.parseMessagesChunked(rawMessages, gen)
          if (loaded === null || !isCurrent()) return
          // A snapshot taken before a live commit must never replace that commit.
          // Recover missing pre-attach history at the next idle boundary instead.
          if (get().messages !== messagesAtStart || (get().isStreaming && messagesAtStart.length > 0)) {
            set({ sessionLoading: false, reattachedMidTurn: get().isStreaming })
            if (!get().isStreaming) void deps.enqueueAttachBackfill(get)
            return
          }
          const truncated = resp.data.truncatedFromStart === true
          const total = typeof resp.data.totalMessageCount === 'number' ? resp.data.totalMessageCount : shippedCount
          // Surface a one-line notice when older turns were dropped for perf.
          // Use the raw shipped count (not parse survivors) for "latest N of M".
          if (truncated && shippedCount > 0) {
            loaded.unshift({
              id: deps.generateId(),
              role: 'system',
              content: t('store.messages.truncatedHistory', { count: shippedCount, total }),
              timestamp: Date.now(),
            })
          }
          const messages = retainChatMessageIdentity(loaded, messagesAtStart)
          // Back in a turn that is still running: its unanswered tools are running.
          const reattached = get().isStreaming && get().reattachedMidTurn
          set({
            messages: deps.withPromptRefusal(
              reattached ? markUnansweredToolCallsRunning(messages) : messages,
              runtimeId ? get().sessionRuntimes[runtimeId] : undefined
            ),
            sessionLoading: false,
          })
        } else {
          set({ sessionLoading: false })
        }
      } else {
        set({ sessionLoading: false })
      }
      if (refreshList) deps.scheduleSessionListRefresh(get)
    } catch {
      if (isCurrent()) set({ sessionLoading: false })
    } finally {
      if (loadId === deps.history()) deps.setHistoryRuntime(null)
    }
  },

  openSessionItem: async (session) => {
    // Auto-switch workspace if the session is from a different project. Skip
    // the resume+history load — switchSession below loads the target session
    // once. Paths are compared the way main compares them (case-insensitive on
    // Windows): a casing mismatch here would route an existing workspace down
    // the create path, which main turns into a silent activation.
    const { activeWorkspace, workspaces } = get()
    const projectPath = session.projectPath
    if (projectPath && !(activeWorkspace && pathsEqual(activeWorkspace.path, projectPath))) {
      const matchingWs = workspaces.find((w) => pathsEqual(w.path, projectPath))
      if (matchingWs) {
        if (!(await get().activateWorkspace(matchingWs.id, { awaitingSession: true }))) return
      } else {
        await get().createWorkspace(session.projectName, projectPath)
        const newWs = get().workspaces.find((w) => pathsEqual(w.path, projectPath))
        if (newWs && !(await get().activateWorkspace(newWs.id, { awaitingSession: true }))) return
      }
    }
    // switchSession's working-workspace guard covers the live-turn cases from
    // here on: the turn's own session re-attaches instead of switching, and
    // opening a different session of a mid-turn workspace warns first.
    await get().switchSession(session.path, projectPath)
    // Bring the chat into view (may be on Settings/Notes/etc.). In-app
    // switches keep their remembered scroll position, so no force-to-bottom.
    get().setCurrentView('chat')
  },

  refreshSessionState: async () => {
    const requestId = deps.bumpStateRequest()
    const gen = deps.load()
    const runtimeId = get().activeSessionRuntimeId
    const workspaceId = get().activeWorkspace?.id
    try {
      const response = await window.piDesktop.session.getState()
      if (requestId !== deps.stateRequest() || gen !== deps.load() ||
        runtimeId !== get().activeSessionRuntimeId || workspaceId !== get().activeWorkspace?.id) return
      if (response && typeof response === 'object') {
        const resp = response as { success?: boolean; data?: SessionState }
        if (resp.success && resp.data) {
          set({ sessionState: resp.data })
          void get().refreshSubagentTasks()
        }
      }
    } catch {
      // Silent failure
    }
  },

  // Seed OMP's running subagents and learn whether OMP reports them by event.
  // Called with every session-state refresh, so a chat switch re-seeds it.
  refreshSubagentTasks: async () => {
    const gen = deps.load()
    const runtimeId = get().activeSessionRuntimeId
    if (!runtimeId) return
    try {
      const result = await window.piDesktop.subagents.list(runtimeId)
      if (gen !== deps.load() || runtimeId !== get().activeSessionRuntimeId) return
      set((state) => ({
        subagentEventsSupported: result.supported,
        subagentTasks: result.supported ? applyOmpSubagentList(state.subagentTasks, result.tasks) : state.subagentTasks,
      }))
    } catch {
      // No list: the rows the events and tools gave stay as they are.
    }
  },

  selectSubagentTask: (id) => set({ selectedSubagentTaskId: id }),

  setSubagentTaskStatus: (id, status) =>
    set((state) => ({
      subagentTasks: state.subagentTasks.map((task) =>
        task.id === id && task.status !== status ? { ...task, status, currentTool: undefined } : task
      ),
    })),

  refreshSessionStats: async () => {
    try {
      const response = await window.piDesktop.session.getStats()
      if (response && typeof response === 'object') {
        const resp = response as { success?: boolean; data?: SessionStats }
        if (resp.success && resp.data) {
          set({ sessionStats: resp.data })
        }
      }
    } catch {
      // Silent failure
    }
  },

  refreshSessionList: async () => {
    if (sessionListRefreshInFlight) {
      sessionListRefreshQueued = true
      return
    }
    sessionListRefreshInFlight = true
    try {
      const list = await window.piDesktop.session.list()
      const sessionState = get().sessionState
      const activeWorkspace = get().activeWorkspace
      // A prompt on screen counts: the engine may not have recorded it yet.
      const activeHasContent =
        (sessionState?.messageCount ?? 0) > 0 || get().messages.some((message) => message.role === 'user')
      const hasActiveSession = activeHasContent && sessionState?.sessionFile
        ? list.some((item) => item.path === sessionState.sessionFile || item.sessionId === sessionState.sessionId)
        : false

      const sessionList = hasActiveSession
        ? list
        : activeHasContent && sessionState?.sessionFile
        ? [
            {
              path: sessionState.sessionFile,
              name: sessionState.sessionName,
              // The engine may not have written the file yet, so the preview is
              // the first prompt on screen until a list refresh reads the file.
              preview: get().messages.find((message) => message.role === 'user')?.content ?? null,
              sessionId: sessionState.sessionId,
              piSessionId: sessionState.sessionId,
              lastModified: Date.now(),
              messageCount: sessionState.messageCount,
              projectPath: activeWorkspace?.path ?? '',
              projectName: activeWorkspace?.name ?? '',
            },
            ...list,
          ]
        : list

      set({ sessionList })
    } catch {
      // Silent failure
    } finally {
      sessionListRefreshInFlight = false
      if (sessionListRefreshQueued) {
        sessionListRefreshQueued = false
        void get().refreshSessionList()
      }
    }
  },

  setSessionName: async (name) => {
    const sessionFile = get().sessionState?.sessionFile ?? null
    try {
      const response = await window.piDesktop.session.setName(name) as { success?: boolean } | null
      // Pi also emits `session_info_changed` for the new name; OMP sends no
      // event, so a confirmed rename is applied here. Both carry the same name.
      if (response?.success !== true) return
      set((state) => deps.sessionNamePatch(state, sessionFile, name))
    } catch {
      // Silent failure
    }
  },

  loadForkMessages: async () => {
    try {
      const raw = await window.piDesktop.session.getForkMessages()
      set({ forkMessages: normalizeForkMessages(raw) })
    } catch {
      set({ forkMessages: [] })
    }
  },

  forkFrom: async (entryId) => {
    if (!(await get().confirmSessionChange('fork'))) return false
    const result = await deps.runSessionCommand(get, () => window.piDesktop.session.fork(entryId),
      (detail) => t('store.messages.forkError', { detail }))
    if (!result) return false
    await get().reloadActiveSession()
    // An extension can cancel the fork; the session then stays where it was.
    return result.data?.cancelled !== true
  },

  branchFromMessage: async (messageId) => {
    let point: ForkPoint
    try {
      point = await deps.forkPointOfMessage(get, messageId)
    } catch (err) {
      deps.reportChatError(get, (detail) => t('store.messages.forkError', { detail }), err)
      return false
    }
    return get().forkFrom(point.entryId)
  },

  editAndResend: async (messageId, text) => {
    // The fork replaces the message list, so take the images first.
    const prompt = resendPrompt(text, get().messages.find((message) => message.id === messageId)?.attachments)
    try {
      const point = await deps.forkPointOfMessage(get, messageId)
      const title = deps.sessionTitleForFork(get().sessionState?.sessionName, get().messages)
      if (!(await get().forkFrom(point.entryId))) return false
      // The fork starts with the same first message, so unnamed it would list
      // under the same title as the session it came from.
      if (title) {
        await get().setSessionName(t('store.messages.editedSessionName', { title: truncateTitle(title, EDITED_TITLE_MAX_CHARS) }))
      }
    } catch (err) {
      deps.reportChatError(get, (detail) => t('store.messages.editResendError', { detail }), err)
      return false
    }
    await get().sendPrompt(prompt.message, prompt.options)
    return true
  },

  cloneBranch: async () => {
    if (!(await get().confirmSessionChange('clone'))) return
    const result = await deps.runSessionCommand(get, () => window.piDesktop.session.clone(),
      (detail) => t('store.messages.cloneError', { detail }))
    if (result) await get().reloadActiveSession()
  },
  }
}
