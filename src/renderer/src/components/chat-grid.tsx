import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUp, Expand, Square, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { isRuntimeBusy, promptResultRefusal, type PiRpcEvent, type SessionRuntimeInfo } from '../../../shared/ipc-contracts'
import { pathsEqual } from '../../../shared/path-compare'
import { EMPTY_COMPOSER_DRAFT, useAppStore } from '../store'
import { useChatVisible, visibleSessionPath } from '../hooks'
import { chatEventNotice } from '../chat-session-state'
import { emptyTranscript, layoutFor, paneEvent, paneSnapshot, type PaneLayout } from '../parallel-chat'
import { groupToolMessages, prepareChatMessages } from '../message-grouping'
import { transcriptMessages } from '../quick-chat/presentation'
import { formatIpcError } from '../utils/ipc-error'
import { getSessionTitle } from '../utils/session-title'
import { ChatPanel } from './chat-panel'
import { SessionRuntimeIndicator } from './session-runtime-indicator'
import { MessageBubble, ToolGroupBubble } from './message-bubble'
import { StreamingBubble } from './streaming-bubble'
import { ReadOnlyChatContext } from './read-only-chat-context'

export interface ChatGridControls {
  ids: string[]
  toggle(id: string): void
  split(): Promise<void>
  splitting: boolean
}

const emptyLayout: PaneLayout = { primary: null, others: [] }

export function useChatGrid(): ChatGridControls {
  const workspace = useAppStore((s) => s.activeWorkspace?.id ?? '')
  const primary = useAppStore((s) => {
    const id = s.activeSessionRuntimeId
    return id && s.sessionRuntimes[id]?.workspaceId === workspace ? id : null
  })
  const runtimes = useAppStore((s) => s.sessionRuntimes)
  const [layouts, setLayouts] = useState<Record<string, PaneLayout>>({})
  const [splitting, setSplitting] = useState(false)
  const saved = layouts[workspace] ?? emptyLayout
  // Session loading briefly clears the active id. Keep the old slot until the next binding arrives.
  const layout = saved === emptyLayout ? saved : layoutFor(saved, primary ?? saved.primary, runtimes)
  if (saved !== emptyLayout && (saved.primary !== layout.primary || saved.others.length !== layout.others.length)) {
    setLayouts({ ...layouts, [workspace]: layout.others.length ? layout : emptyLayout })
  }
  return {
    ids: layout.others,
    splitting,
    async split() {
      if (!primary || splitting) return
      setSplitting(true)
      try {
        await useAppStore.getState().createNewSession()
        const current = useAppStore.getState()
        if (workspace !== current.activeWorkspace?.id || !current.activeSessionRuntimeId ||
            primary === current.activeSessionRuntimeId || !current.sessionRuntimes[primary]) return
        const newPrimary = current.activeSessionRuntimeId
        setLayouts((all) => {
          const others = all[workspace]?.others ?? []
          return { ...all, [workspace]: { primary: newPrimary, others: [primary, ...others.filter((id) => id !== primary && id !== newPrimary)] } }
        })
      } finally {
        setSplitting(false)
      }
    },
    toggle(id) {
      const others = layout.others.includes(id) ? layout.others.filter((other) => other !== id) : [...layout.others, id]
      setLayouts({ ...layouts, [workspace]: others.length ? { primary, others } : emptyLayout })
    },
  }
}

export function ChatGrid({ grid }: { grid: ChatGridControls }): React.JSX.Element {
  const { t } = useTranslation()
  const runtimes = useAppStore((s) => s.sessionRuntimes)
  const visible = useChatVisible()
  const [watchError, setWatchError] = useState('')
  const [watchAttempt, setWatchAttempt] = useState(0)
  const ids = grid.ids
  const shown = useAppStore(useShallow((s) => {
    if (!visible) return []
    const paths = [visibleSessionPath(s), ...ids.map((id) => s.sessionRuntimes[id]?.sessionPath)]
    return paths.filter((path): path is string => Boolean(path))
  }))
  useEffect(() => {
    void window.piDesktop.session.setVisible(shown).catch(() => {})
  }, [shown])
  useEffect(() => () => {
    void window.piDesktop.session.setVisible([]).catch(() => {})
  }, [])
  const watching = useRef(false)
  useLayoutEffect(() => {
    if (!ids.length && !watching.current) return
    watching.current = ids.length > 0
    let disposed = false
    setWatchError('')
    void window.piDesktop.session.watchPanes(ids).catch((err) => {
      if (!disposed) setWatchError(formatIpcError(err))
    })
    return () => { disposed = true }
  }, [ids, watchAttempt])
  useEffect(() => () => {
    if (watching.current) void window.piDesktop.session.watchPanes([])
  }, [])
  const split = grid.ids.length > 0
  return (
    <div className="grid min-h-0 min-w-0 flex-1 gap-px overflow-auto bg-border" style={{
      gridTemplateColumns: split ? 'repeat(auto-fit, minmax(min(100%, 390px), 1fr))' : 'minmax(0, 1fr)',
      gridAutoRows: split ? 'minmax(min(100%, 320px), 1fr)' : 'minmax(0, 1fr)',
    }}>
      <div className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-app">
        {watchError && <p role="alert" className="text-xs text-error">
          {t('store.messages.error', { detail: watchError })}{' '}
          <button type="button" className="underline" onClick={() => setWatchAttempt((n) => n + 1)}>{t('quickChat.retry')}</button>
        </p>}
        <ChatPanel />
      </div>
      {grid.ids.map((id) => <ConversationPane key={`${id}:${watchAttempt}`} runtime={runtimes[id]} visible={visible} close={() => grid.toggle(id)} />)}
    </div>
  )
}

function useTranscript(runtime: SessionRuntimeInfo) {
  const { runtimeId, status, sessionId, sessionPath } = runtime
  const [state, setState] = useState(emptyTranscript)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    // The process becomes running before its first get_state binds the session.
    if (status === 'starting' || (status === 'running' && !sessionId && !sessionPath)) return
    const api = window.piDesktop.session
    let current = emptyTranscript()
    let generation = 0
    let pending: PiRpcEvent[] | null = null
    let frame = 0
    const render = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; setState(current) })
    }
    const load = async () => {
      const token = ++generation
      const before = current
      pending = []
      try {
        const response = await api.paneMessages(runtimeId)
        if (token !== generation) return
        const { messages, streaming } = response.data
        current = paneSnapshot(before, messages, streaming, pending)
        render()
      } catch (err) {
        if (token === generation) setError(formatIpcError(err))
      } finally {
        if (token === generation) {
          pending = null
          setLoading(false)
        }
      }
    }
    setLoading(true)
    setError('')
    const unsubscribe = api.onPaneEvent((id, event) => {
      if (id !== runtimeId) return
      pending?.push(event)
      const next = paneEvent(current, event)
      if (next !== current) {
        current = next
        render()
      }
      if (event.type === 'agent_start') setError('')
      const notice = event.type === 'prompt_result' ? promptResultRefusal(event)?.reason : chatEventNotice(event)
      if (notice) setError(notice)
      if (event.type === 'agent_end' || event.type === 'compaction_end' || (event.type === 'message_update' && !pending && 'missingPrefix' in next && next.missingPrefix)) void load()
    })
    void load()
    return () => { generation++; cancelAnimationFrame(frame); unsubscribe() }
  }, [runtimeId, status, retry, sessionId, sessionPath, runtime.pid])
  return { state, loading, error, reload: () => setRetry((n) => n + 1) }
}

interface PaneProps {
  runtime: SessionRuntimeInfo
  close(): void
  visible: boolean
}

function ConversationPane({ runtime, close, visible }: PaneProps): React.JSX.Element {
  const { t } = useTranslation()
  const id = runtime.runtimeId
  const session = useAppStore((s) => s.sessionList.find((item) => runtime.sessionPath && pathsEqual(item.path, runtime.sessionPath)))
  const title = session
    ? getSessionTitle(runtime.sessionName || session.name, session.sessionId, session.preview)
    : runtime.sessionName || `${t('workspaceTabs.newSessionFallback')} · ${id.slice(-4)}`
  const activate = useAppStore((s) => s.activateRuntime)
  const open = () => void activate(runtime.workspaceId, id)
  const view = useAppStore(useShallow((s) => ({
    showThinking: s.settingsDraft.showThinking ?? s.settings?.showThinking ?? true,
    singleDollarMath: s.settingsDraft.singleDollarMath ?? s.settings?.singleDollarMath ?? false,
  })))
  const { state, loading, error, reload } = useTranscript(runtime)
  const draft = useAppStore((s) => s.composerDrafts[id] ?? EMPTY_COMPOSER_DRAFT)
  const { text, attachments } = draft
  const save = useAppStore((s) => s.saveComposerDraft)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const busy = isRuntimeBusy(runtime.activity)
  const ready = runtime.status === 'running' && Boolean(runtime.sessionId || runtime.sessionPath)
  const transcript = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const items = useMemo(() => groupToolMessages(prepareChatMessages(transcriptMessages(state.messages, state.tools)), t, busy), [state.messages, state.tools, busy, t])
  useLayoutEffect(() => {
    const list = transcript.current
    if (visible && list && follow.current) list.scrollTop = list.scrollHeight
  }, [state, visible, busy])
  const submit = async (stop: boolean) => {
    if (pending || !ready || (!stop && (busy || !text.trim() || attachments.length))) return
    setPending(true)
    setFailure('')
    try {
      if (stop) await window.piDesktop.session.paneAbort(id)
      else {
        await window.piDesktop.session.panePrompt(id, text.trim())
        if (useAppStore.getState().composerDrafts[id] === draft) save(id, EMPTY_COMPOSER_DRAFT)
        follow.current = true
      }
    } catch (err) {
      setFailure(formatIpcError(err))
    } finally {
      setPending(false)
    }
  }
  return (
    <section aria-label={title} className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-app focus-within:ring-1 focus-within:ring-inset focus-within:ring-accent">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-2 text-xs">
        <SessionRuntimeIndicator runtime={runtime} />
        <button type="button" className="flex h-full min-w-0 flex-1 items-center gap-2 text-secondary hover:text-primary" onClick={open} title={t('quickChat.openInMain')}>
          <span className="truncate">{title}</span><Expand size={13} className="shrink-0" />
        </button>
        <button type="button" className="rounded p-1.5 text-muted hover:bg-highlight hover:text-primary" onClick={close} aria-label={t('parallelChat.remove')} title={t('parallelChat.remove')}><X size={14} /></button>
      </div>
      <ReadOnlyChatContext.Provider value={view}>
        <div ref={transcript} className="min-h-0 flex-1 overflow-y-auto px-4 py-3" onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}>
          {loading && <p className="text-xs text-muted">{t('chat.loadingSession')}</p>}
          {!loading && !items.length && !busy && <p className="py-6 text-center text-xs text-muted">{t('quickChat.startConversation')}</p>}
          {items.map((item) => item.kind === 'toolGroup' ? <ToolGroupBubble key={item.id} title={item.title} messages={item.messages} /> : <MessageBubble key={item.message.id} message={item.message} readOnly />)}
          {(busy || state.content || state.thinking || state.tools.size > 0) && <StreamingBubble content={state.content} thinking={state.thinking} toolCalls={state.tools} />}
        </div>
      </ReadOnlyChatContext.Provider>
      <div className="shrink-0 p-3">
        {(failure || error || runtime.promptRefusal) && <div role="alert" className="mb-2 max-h-24 overflow-auto break-words text-xs text-error">{failure || error || runtime.promptRefusal} {error && <button type="button" className="underline" onClick={reload}>{t('quickChat.retry')}</button>}</div>}
        {(!ready || runtime.activity === 'needs-approval') && <button type="button" className="mb-2 text-xs text-accent-fg hover:underline" onClick={open}>{runtime.activity === 'needs-approval' ? t('quickChat.needsApproval') : t('quickChat.openInMain')}</button>}
        {attachments.length > 0 && <button type="button" className="mb-2 text-xs text-accent-fg hover:underline" onClick={open}>{t('parallelChat.attachments')}</button>}
        <div className="flex items-end gap-2 rounded-xl border border-border-strong bg-card p-2 focus-within:border-accent">
          <textarea rows={2} className="min-w-0 flex-1 resize-none bg-transparent text-sm text-primary outline-none" aria-label={t('parallelChat.message', { title })} placeholder={t('parallelChat.message', { title })} disabled={!ready} value={text}
            onChange={(event) => save(id, { text: event.target.value, attachments })}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void submit(false) }
              if (event.key === 'Escape') { event.stopPropagation(); if (busy) void submit(true) }
            }} />
          <button type="button" disabled={pending || !ready || (!busy && (!text.trim() || attachments.length > 0))} className="rounded-lg bg-accent p-2 text-white disabled:opacity-40" aria-label={busy ? t('chat.stopButton.ariaLabel') : t('chat.sendButton.ariaLabel')} onClick={() => void submit(busy)}>
            {busy ? <Square size={14} /> : <ArrowUp size={14} />}
          </button>
        </div>
      </div>
    </section>
  )
}
