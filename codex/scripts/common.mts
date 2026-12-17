// What the Codex hooks (hook.mts) and the host (host.mts) share: which share
// server, who's sharing, the room's checkpoint, and requests to the server.
//
// The server and the sign-in are the Claude Code plugin's, so one setup and
// one sign-in serve both: the server is `SHARED_SESSION_SERVER`, else the
// installed Claude plugin's `server` option (what `setup.ts host` saves),
// else the public one (`SERVER_URL`, which scripts/set-server.ts rewrites in
// both plugins), as the Claude plugin reads them: its option first. The sign-in is `shared-session/account.json` in Claude
// Code's config folder, which `/team` there and `$share-signin` here write.
//
// Room tokens and a sign-in's go to that server alone, over https or plain
// http to this computer, in headers, never in argv or an address. What is
// saved is private: folders 0700, files 0600, written whole and renamed.

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { State } from './rollout.mts'

// The public server (plugin/hooks/server.ts says the same; set-server.ts writes both).
export const SERVER_URL = 'https://claude-share.proud-limit-da0a.workers.dev'
const INSTALLED_ID = 'shared-session@claude-share'

const env = (name: string) => process.env[name]?.trim() ?? ''
const home = () => env('HOME') || homedir()
export const codexHome = () => (env('CODEX_HOME') || join(home(), '.codex')).replace(/\/+$/, '')
export const claudeConfig = () => (env('CLAUDE_CONFIG_DIR') || join(home(), '.claude')).replace(/\/+$/, '')

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// This plugin's version: the Claude plugin's, which the server checks.
export function ownVersion(): string {
  const manifest = readJson(new URL('../.codex-plugin/plugin.json', import.meta.url).pathname)
  return isObj(manifest) && typeof manifest.version === 'string' ? manifest.version : ''
}

export function secureServer(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || (u.protocol === 'http:' && /^(?:(?:[a-z0-9-]+\.)*localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(u.hostname))
  } catch {
    return false
  }
}

export function serverOf(): string {
  let saved = ''
  const settings = readJson(join(claudeConfig(), 'settings.json'))
  const option = isObj(settings) && isObj(settings.pluginConfigs) ? settings.pluginConfigs[INSTALLED_ID] : null
  if (isObj(option) && isObj(option.options) && typeof option.options.server === 'string') saved = option.options.server.trim()
  return (saved || env('SHARED_SESSION_SERVER') || SERVER_URL).replace(/\/+$/, '')
}

// Who's sharing: git's user.name, else the login name.
export function whoami(name: string | null): string {
  return name?.trim() || env('USER') || 'teammate'
}

export type SignIn = { token: string; account: { id: string; name: string }; current?: string | null }
const accountFile = () => join(claudeConfig(), 'shared-session', 'account.json')

export function signInFor(server: string): SignIn | null {
  const all = readJson(accountFile())
  const saved = isObj(all) && isObj(all.servers) ? all.servers[server] : null
  return isObj(saved) && typeof saved.token === 'string' && isObj(saved.account) ? (saved as SignIn) : null
}

export function saveSignIn(server: string, value: SignIn) {
  const all = readJson(accountFile())
  const servers = isObj(all) && isObj(all.servers) ? all.servers : {}
  writePrivate(accountFile(), JSON.stringify({ servers: { ...servers, [server]: value } }, null, 2))
}

// A file only this user reads, in a folder only this user reads, never half written.
export function writePrivate(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  chmodSync(dirname(path), 0o700)
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, path)
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export async function api<T>(
  server: string,
  path: string,
  init: { method?: string; token?: string; body?: unknown; account?: string; timeoutMs?: number } = {},
): Promise<T> {
  if (!secureServer(server)) throw new ApiError(`${server} is plain http: a share server must be https, or on this computer.`, 0)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (init.token) headers.authorization = `Bearer ${init.token}`
  if (init.account) headers['x-shared-session-account'] = init.account
  const version = ownVersion()
  if (version) headers['x-shared-session-version'] = version
  const res = await fetch(`${server}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
  })
  const text = await res.text()
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(text)
  } catch {}
  if (!res.ok) throw new ApiError(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`, res.status)
  return data as T
}

// -- the room's checkpoint ------------------------------------------------------
//
// One a Codex session, by its id, under $CODEX_HOME/shared-session/rooms: the
// room, its token, the rollout and how far into it the room has heard, and
// the host process that reads it on. A session that ends keeps it, and its
// resume takes the room up again; $stop-sharing deletes it.

export type Hosting = {
  server: string
  id: string
  url: string
  token: string
  title: string
  host: string
  session: string
  rollout: string
  /** Bytes of the rollout the room has had. */
  offset: number
  /** The room's cursor: events after it are news. */
  seq: number
  state: State
  pid?: number
  team?: { id: string; name: string } | null
  signedIn?: boolean
  /** What teammates said in the room's chat, the newest 20, for $share-room. */
  chat?: { who: string; text: string }[]
}

export const roomsDir = () => join(codexHome(), 'shared-session', 'rooms')
const SESSION = /^[A-Za-z0-9_-]{1,128}$/
export const checkpointOf = (session: string) => (SESSION.test(session) ? join(roomsDir(), `${session}.json`) : null)

export function readHosting(session: string): Hosting | null {
  const path = checkpointOf(session)
  const saved = path ? readJson(path) : null
  return isObj(saved) && typeof saved.id === 'string' && typeof saved.token === 'string' ? (saved as Hosting) : null
}

export function saveHosting(h: Hosting) {
  const path = checkpointOf(h.session)
  if (path) writePrivate(path, JSON.stringify(h))
}

// The checkpoint, and the host's log beside it.
export function dropHosting(session: string) {
  const path = checkpointOf(session)
  if (!path) return
  rmSync(path, { force: true })
  rmSync(path.replace(/\.json$/, '.log'), { force: true })
}

export const alive = (pid: number | undefined) => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// -- signing in ------------------------------------------------------------------
//
// As the Claude plugin's /team: the browser opens the server's start page
// with the hash of a secret kept here, the page shows a code this side shows
// too, and only its Continue signs in; the token is collected by POSTing the
// secret, never seen in an address.

export function signInStart(server: string, provider: string) {
  const verifier = randomBytes(32).toString('hex')
  const login = createHash('sha256').update(verifier).digest('hex')
  const code = `${login.slice(0, 4)}-${login.slice(4, 8)}`.toUpperCase()
  return { verifier, code, url: `${server}/auth/${encodeURIComponent(provider)}/start?login=${login}` }
}
