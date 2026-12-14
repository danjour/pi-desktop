import assert from 'node:assert/strict'
import { test } from 'node:test'
import { IPC_CHANNELS } from '../shared/ipc-contracts'
import { sshChannelClassificationGaps, remoteCalls, SSH_LOCAL_CHANNELS } from './ssh-channels'

test('every IPC and split-pane channel is classified exactly once for SSH', () => {
  assert.deepEqual(sshChannelClassificationGaps(), [])
})

test('a channel that is not on the allowlist is not a remote call', () => {
  assert.equal(remoteCalls.has(IPC_CHANNELS.SETTINGS_OPEN_QUICK_CHAT), false)
  assert.equal(remoteCalls.has(IPC_CHANNELS.SYSTEM_OPEN_DIALOG), false)
  assert.equal(remoteCalls.has(IPC_CHANNELS.UI_EDITOR_DIRTY_SET), false)
  assert.equal(remoteCalls.has(IPC_CHANNELS.FILE_APPROVE_ATTACHMENT), true)
  assert.equal(SSH_LOCAL_CHANNELS.includes(IPC_CHANNELS.SYSTEM_OPEN_EXTERNAL), true)
  assert.equal(remoteCalls.has('event:not-a-channel'), false)
  assert.equal(remoteCalls.has('brand-new:channel'), false)
  assert.deepEqual(sshChannelClassificationGaps(['brand-new:channel']), ['brand-new:channel'])
})
