import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PiMessageUpdateEvent, SessionRuntimeInfo } from '../../shared/ipc-contracts'
import { emptyTranscript, layoutFor, paneEvent, paneSnapshot } from './parallel-chat'
import { useAppStore } from './store'

function runtime(id: string, workspaceId = 'project'): SessionRuntimeInfo {
  return { runtimeId: id, sessionId: id, sessionPath: `/${id}.jsonl`, workspaceId, status: 'running', activity: null, active: id === 'a', error: null, pid: 10 }
}

const runtimes = { a: runtime('a'), b: runtime('b'), c: runtime('c') }

test('promoting a pane swaps the main conversation into its slot and leaves other panes alone', () => {
  const layout = { primary: 'a', others: ['b', 'c'] }
  const promoted = layoutFor(layout, 'c', runtimes)
  assert.deepEqual(promoted, { primary: 'c', others: ['b', 'a'] })
  assert.deepEqual(layoutFor(promoted, 'a', runtimes), layout)
  assert.deepEqual(layoutFor(layout, 'c', { b: runtimes.b, c: runtimes.c }).others, ['b'])
  assert.deepEqual(layoutFor(layout, 'a', { ...runtimes, b: runtime('b', 'other') }).others, ['c'])
})

test('two drafts in the same project survive edits and clearing one never clears the other', () => {
  useAppStore.setState({ sessionRuntimes: runtimes, workspaces: [{ id: 'project', name: 'Project', path: '/project', createdAt: 0, lastActiveAt: 0, color: '' }] })
  const save = useAppStore.getState().saveComposerDraft
  save('a', { text: 'apple', attachments: [] })
  save('b', { text: 'banana', attachments: [] })
  save('a', { text: '', attachments: [] })
  assert.equal(useAppStore.getState().composerDrafts.b.text, 'banana')
  assert.equal(useAppStore.getState().composerDrafts.a, undefined)
})

function delta(text: string, offset: number): PiMessageUpdateEvent {
  return { type: 'message_update', message: {}, assistantMessageEvent: { type: 'text_delta', delta: text, offset } }
}

test('a mid-answer snapshot replays overlapping deltas once without mixing simultaneous answers', () => {
  const a = paneEvent(emptyTranscript(), delta('first', 0))
  const b = paneSnapshot(emptyTranscript(), [], { content: 'second', thinking: '' }, [delta('ond', 3), delta(' answer', 6)])
  assert.equal(a.content, 'first')
  assert.equal(b.content, 'second answer')
  const message = { role: 'assistant', content: [{ type: 'text', text: 'second answer' }], id: 'reply', timestamp: 1730000000000 }
  const end = paneEvent(b, { type: 'message_end', message })
  const settled = paneEvent(end, { type: 'agent_end', messages: [message] })
  assert.deepEqual(settled.messages.map((m) => m.content), ['second answer'])
  assert.equal(settled.content, '')
  assert.equal(a.content, 'first')
})
