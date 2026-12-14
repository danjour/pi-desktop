/// <reference lib="es2024.promise" />
export const SSH_CONNECT = 'ssh:connect'
export const SSH_ALIASES = 'ssh:aliases'
export const SSH_INSPECT = 'ssh:inspect'
export const SSH_INSTALL = 'ssh:install'

export type SshProblem = 'auth' | 'trust' | 'network' | 'runtime' | 'setup' | 'compiler' | 'busy' | 'folder' | 'failed'

/**
 * English text for a path picker that is not registered yet. The preload cannot
 * follow the interface language, so the composer maps this exact message to
 * `ssh.pickerUnavailable`.
 */
export const SSH_PICKER_UNAVAILABLE = 'The SSH path picker is not ready yet. Try again.'

/** English text when a local file is dropped on an SSH window. The composer maps it to `chat.attach.sshLocalFile`. */
export const SSH_LOCAL_FILE_DROP = 'A file from this computer cannot be dropped into an SSH window. Choose a file on the server.'

/** Rejects when the SSH window has not registered its path picker. */
export function requireSshPathPicker<T>(picker: T | undefined): T {
  if (picker === undefined) throw new Error(SSH_PICKER_UNAVAILABLE)
  return picker
}
/** `outdated`: the server's helper is from another build than this client's, so its channels may not match. */
export type SshHelperState = 'missing' | 'outdated' | 'current'
export type SshInspection =
  | { ok: false; problem: SshProblem }
  | { ok: true; home: string; folders: string[]; helper: SshHelperState }

export function normalizeSshHost(input: string): string {
  return input.trim().replace(/^ssh(?:\.exe)?\s+/i, '').trim()
}

// OpenSSH and Linux limits: a host name, and a path
const MAX_SSH_HOST_LENGTH = 255
const MAX_SSH_FOLDER_LENGTH = 4096

export function isSshHost(host: unknown): host is string {
  return typeof host === 'string' && host.length <= MAX_SSH_HOST_LENGTH &&
    /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(host)
}
export const SSH_DISCONNECTED = 'ssh:disconnected'
/**
 * 2: `init` takes the folder or null; null keeps the server's own projects as they were.
 * 3: the client sends heartbeat frames, and the server stops when they do not arrive.
 */
export const SSH_PROTOCOL = 3
export const SSH_ARGUMENT = '--pi-ssh='

/** Without a folder, the server reopens the projects it had open last time. */
export interface SshTarget {
  host: string
  folder?: string
}

/** Hosts compared without case, as OpenSSH does; the first spelling stays. */
export function uniqueSshHosts(hosts: readonly unknown[]): string[] {
  const seen = new Set<string>()
  return hosts.filter((host): host is string => {
    if (!isSshHost(host) || seen.has(host.toLowerCase())) return false
    seen.add(host.toLowerCase())
    return true
  })
}

/**
 * The servers Home and the sidebar offer: the ones the user chose to show, or,
 * until they choose some, the ones connected before, newest first.
 */
export function shownSshHosts(chosen: readonly string[], recent: readonly SshTarget[]): string[] {
  return uniqueSshHosts(chosen.length > 0 ? chosen : recent.map((target) => target.host))
}

/** Port, identity and jump hosts belong in OpenSSH config, never in the command line field. */
export function isSshTarget(value: unknown): value is SshTarget {
  if (!value || typeof value !== 'object') return false
  const { host, folder } = value as Partial<SshTarget>
  return isSshHost(host) && (folder === undefined || (typeof folder === 'string' && folder.startsWith('/') &&
    folder.length <= MAX_SSH_FOLDER_LENGTH && !/[\0\r\n]/.test(folder)))
}
