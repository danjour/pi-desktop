import { lstat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { assertAttachmentSize } from '../shared/attachment-rules'
import { t } from '../shared/i18n'

/** Set by the SSH helper process. The desktop app never approves a typed path. */
export const SSH_HELPER_ENV = 'PI_DESKTOP_SSH_HELPER'

export function isSshHelperProcess(): boolean {
  return process.env[SSH_HELPER_ENV] === '1'
}

/**
 * Record a path the remote text picker confirmed. Only a regular file is
 * approved, and only inside the helper: a desktop renderer cannot grant
 * itself a path this way.
 */
export async function approveSshAttachment(filePath: string, approved: Set<string>): Promise<string> {
  if (!isSshHelperProcess()) throw new Error(t('errors.attachments.pathNotPermitted'))
  if (!isAbsolute(filePath) || filePath.includes('\0')) throw new Error(t('errors.attachments.pathNotPermitted'))
  const info = await lstat(filePath)
  if (!info.isFile()) throw new Error(t('errors.attachments.notAFile'))
  assertAttachmentSize(info.size)
  const resolved = resolve(filePath)
  approved.add(resolved)
  return resolved
}
