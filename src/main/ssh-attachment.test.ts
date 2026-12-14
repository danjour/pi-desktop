import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readAttachment } from './attachment-reader'
import { isAuthorizedAttachmentPath } from './path-authorization'
import { approveSshAttachment, SSH_HELPER_ENV } from './ssh-attachment'
import { makeTempDir } from '../shared/temp-dir.test-helper'
import { requireSshPathPicker, SSH_PICKER_UNAVAILABLE } from '../shared/ssh'

test('a picked regular file is approved and can be read; other kinds are refused', async () => {
  const dir = makeTempDir('pi-ssh-attach-')
  const file = join(dir, 'notes.txt')
  const folder = join(dir, 'nested')
  await writeFile(file, 'hello')
  await mkdir(folder)
  const approved = new Set<string>()
  const previous = process.env[SSH_HELPER_ENV]
  process.env[SSH_HELPER_ENV] = '1'
  try {
    assert.equal(await approveSshAttachment(`${dir}/../${dir.split('/').pop()}/notes.txt`, approved), file)
    assert.equal(isAuthorizedAttachmentPath(file, { workspaceRoot: null, approvedPaths: approved }), true)
    const read = await readAttachment(file)
    assert.equal(read.kind, 'text')
    if (read.kind === 'text') assert.equal(read.content, 'hello')
    await assert.rejects(() => approveSshAttachment(folder, approved), /regular file/i)
    await assert.rejects(() => readAttachment(folder), /regular file/i)
    if (process.platform !== 'win32') {
      const link = join(dir, 'link.txt')
      await symlink(file, link)
      await assert.rejects(() => approveSshAttachment(link, approved), /regular file/i)
      assert.equal(approved.has(link), false)
    }
    assert.equal(approved.size, 1)
  } finally {
    if (previous === undefined) delete process.env[SSH_HELPER_ENV]
    else process.env[SSH_HELPER_ENV] = previous
  }
})

test('the desktop process cannot approve a typed attachment path', async () => {
  const dir = makeTempDir('pi-ssh-attach-desk-')
  const file = join(dir, 'a.txt')
  await writeFile(file, 'x')
  const previous = process.env[SSH_HELPER_ENV]
  delete process.env[SSH_HELPER_ENV]
  try {
    await assert.rejects(() => approveSshAttachment(file, new Set()), /not permitted/i)
  } finally {
    if (previous !== undefined) process.env[SSH_HELPER_ENV] = previous
  }
})

test('the SSH path picker is required before it is used', async () => {
  assert.throws(() => requireSshPathPicker(undefined), new Error(SSH_PICKER_UNAVAILABLE))
  const picker = async () => '/home/dev/a.txt'
  assert.equal(requireSshPathPicker(picker), picker)
})
