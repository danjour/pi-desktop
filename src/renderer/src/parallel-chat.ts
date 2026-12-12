import type { PiRpcEvent, SessionRuntimeInfo, StreamingTextSnapshot } from '../../shared/ipc-contracts'
import { applyChatStreamUpdate, applyChatToolExecution, mergeChatMessages, parseChatMessages, retainChatMessageIdentity, type ChatMessage, type ChatStreamState } from './chat-session-state'

export interface PaneLayout {
  primary: string | null
  others: string[]
}

/** Selecting a visible secondary conversation swaps slots, not sessions. */
export function layoutFor(layout: PaneLayout, primary: string | null, runtimes: Record<string, SessionRuntimeInfo>): PaneLayout {
  const others = layout.others.flatMap((id) => {
    const candidate = id === primary ? layout.primary : id
    const runtime = candidate ? runtimes[candidate] : null
    return runtime && !runtime.closed && runtime.runtimeId !== primary && (!primary || !runtimes[primary] || runtime.workspaceId === runtimes[primary].workspaceId)
      ? [runtime.runtimeId] : []
  })
  return primary === layout.primary && others.length === layout.others.length ? layout : { primary, others }
}

export interface PaneTranscript extends ChatStreamState {
  messages: ChatMessage[]
}

export function emptyTranscript(): PaneTranscript {
  return { messages: [], content: '', thinking: '', tools: new Map() }
}

export function paneSnapshot(previous: PaneTranscript, messages: unknown[], streaming: StreamingTextSnapshot | null, pending: PiRpcEvent[]): PaneTranscript {
  // A snapshot may already include any prefix of the events delivered since the request.
  // Stamped deltas and message IDs make replay of that prefix idempotent.
  const initial = {
    ...previous,
    messages: retainChatMessageIdentity(parseChatMessages(messages), previous.messages),
    content: streaming?.content ?? '', thinking: streaming?.thinking ?? '',
  }
  return pending.reduce(paneEvent, initial)
}

export function paneEvent(state: PaneTranscript, event: PiRpcEvent): PaneTranscript {
  switch (event.type) {
    case 'agent_start':
      return { ...emptyTranscript(), messages: state.messages }
    case 'message_update':
      return { ...state, ...applyChatStreamUpdate(state, event.assistantMessageEvent) }
    case 'message_start':
      if (event.message.role !== 'user') return state
      return { ...state, messages: mergeChatMessages(state.messages, parseChatMessages([event.message])) }
    case 'message_end':
      return {
        ...state,
        ...(event.message.role === 'assistant' ? { content: '', thinking: '' } : {}),
        messages: mergeChatMessages(state.messages, parseChatMessages([event.message])),
      }
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end':
      return { ...state, tools: applyChatToolExecution(state.tools, event) }
    case 'agent_end':
      return { ...emptyTranscript(), messages: mergeChatMessages(state.messages, parseChatMessages(event.messages)) }
    default:
      return state
  }
}
