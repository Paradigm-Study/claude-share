#!/usr/bin/env node
// The Codex plugin's hooks (hooks/hooks.json): one entry for every event, its
// payload on stdin as Codex sends it (`hook_event_name`, `session_id`,
// `transcript_path`, `cwd`, and the event's own fields).
//
// - UserPromptSubmit: the plugin's commands, typed as a prompt, answered here
//   and never sent to the model (`decision: block`, its `reason` the answer):
//   $share-session [all|new], $stop-sharing, $share-room, $share-signin. Anything
//   else goes on untouched.
// - SessionStart: a session resumed that was sharing takes its room up again.
// - SessionEnd: the host stops reading; the room and its checkpoint stay.
//
// Sharing sends the session to everyone with the link, so nothing goes before
// the person says what: a session with earlier prompts is asked (`all` or
// `new`) instead of shared, and the room is watch-only before anything else.
//
//   node hook.mts --poll-signin <server>   (detached, the secret on stdin) collects a sign-in

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  ApiError,
  alive,
  api,
  checkpointOf,
  dropHosting,
  readHosting,
  saveHosting,
  saveSignIn,
  secureServer,
  serverOf,
  signInFor,
  signInStart,
  whoami,
} from './common.mts'
import type { Hosting, SignIn } from './common.mts'
import { eventsFrom, firstPrompt, freshState, hasPrompts, splitLines } from './rollout.mts'

type Payload = {
  hook_event_name?: string
  session_id?: string
  transcript_path?: string | null
  cwd?: string
  prompt?: string
  source?: string
}

const HOST = fileURLToPath(new URL('./host.mts', import.meta.url))
const SELF = fileURLToPath(import.meta.url)

// What Codex reads back: a command's answer blocks the prompt and shows it.
const answer = (text: string) => process.stdout.write(`${JSON.stringify({ decision: 'block', reason: text })}\n`)

// The commands: each is one of this plugin's skills, so Codex's `$` menu
// offers it and puts it in the prompt as `$shared-session:<name>`; typed
// as `$<name>`, or `/<name>` as in Claude Code (`codex exec` passes those on;
// the TUI refuses a slash command it doesn't know), they count too.
export const COMMAND = /^\s*[/$](?:shared-session:)?(share-session|stop-sharing|share-room|share-signin)(?![\w:-])[ \t]*(.*)$/s

function gitName(cwd: string): string | null {
  try {
    return execFileSync('git', ['config', 'user.name'], { cwd, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    return null
  }
}

function rolloutLines(path: string): unknown[] {
  try {
    return splitLines(readFileSync(path, 'utf8')).lines
  } catch {
    return []
  }
}

// The host process for a checkpoint, started unless one runs already.
function startHost(h: Hosting) {
  if (alive(h.pid)) return
  const path = checkpointOf(h.session)
  if (!path) return
  const child = spawn(process.execPath, [HOST, path], { detached: true, stdio: 'ignore', env: process.env })
  child.unref()
}

const WHAT_GOES =
  'Everyone with the link sees, through the share server: your prompts, Codex’s replies and reasoning summaries, the commands and calls it makes, and the first lines of what they return.'

async function share(p: Payload, arg: string): Promise<string> {
  const session = p.session_id ?? ''
  const rollout = p.transcript_path ?? ''
  const existing = readHosting(session)
  if (existing) {
    startHost(existing)
    return `Sharing already: ${existing.url}\nTeammates open it in Claude Code to follow along. $stop-sharing ends it.`
  }
  if (!checkpointOf(session)) return "Couldn't share: Codex didn't say which session this is."
  if (!rollout || !existsSync(rollout)) return "Couldn't share: this Codex session keeps no transcript file (an ephemeral session can't be shared)."
  const lines = rolloutLines(rollout)
  const choice = arg.trim().toLowerCase()
  if (choice && choice !== 'all' && choice !== 'new') return 'Say $share-session all (everything so far), or $share-session new (only from now on).'
  if (!choice && hasPrompts(lines)) {
    return [
      'Share this Codex session? It is watch-only: teammates follow every turn live from their Claude Code and chat in its Room; only you prompt Codex.',
      WHAT_GOES,
      'Type $share-session all to share everything so far, or $share-session new for only what happens from now on.',
    ].join('\n\n')
  }
  const fromNow = choice === 'new'
  const server = serverOf()
  if (!secureServer(server)) return `Couldn't share: ${server} is plain http. A share server must be https, or on this computer.`
  const name = whoami(gitName(p.cwd ?? process.cwd()))
  const cwd = p.cwd ?? ''
  const folder = cwd.split('/').filter(Boolean).at(-1) ?? 'session'
  const said = fromNow ? '' : firstPrompt(lines).replace(/\s+/g, ' ').trim()
  const title = said ? `${folder}: ${said.slice(0, 80)}` : folder

  // Signed in (the Claude plugin's /team, or $share-signin here): the room is
  // the account's, and goes to the team it shares with, so its turns are kept
  // for the team as traces where the server keeps them.
  let signIn: SignIn | null = signInFor(server)
  let team: { id: string; name: string } | null = null
  let note = ''
  if (signIn && signIn.current !== null) {
    try {
      const me = await api<{ teams?: { id: string; name: string }[] }>(server, '/api/me', { token: signIn.token })
      const teams = me.teams ?? []
      const found = teams.find(t => t.id === signIn!.current) ?? (signIn.current === undefined ? teams[0] : undefined)
      team = found ? { id: found.id, name: found.name } : null
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        signIn = null
        note = 'Your sign-in to this server has ended: $share-signin to sign in again.'
      }
    }
  }
  const created = await api<{ id: string; url: string; token: string; seq: number; title: string; team?: { id: string; name: string } }>(server, '/api/rooms', {
    method: 'POST',
    body: { name, title, fromNow: fromNow || undefined, team: team?.id, agent: 'codex' },
    account: signIn?.token,
  })
  // Watch-only before anything else: a guest joining takes it up first.
  await api(server, `/api/rooms/${created.id}/events`, {
    method: 'POST',
    token: created.token,
    body: { events: [{ type: 'policy', body: { prompts: 'watch', files: 'off' } }] },
  })
  // Only from now on: the room hears nothing before this, but the conversion
  // knows where the session is (its folder, a turn under way).
  const state = freshState()
  let offset = 0
  if (fromNow) {
    offset = statSync(rollout).size
    eventsFrom(rolloutLines(rollout), state, name)
    state.started = false
    state.calls = {}
  }
  const hosting: Hosting = {
    server,
    id: created.id,
    url: created.url,
    token: created.token,
    title: created.title,
    host: name,
    session,
    rollout,
    offset,
    seq: created.seq,
    state,
    team: created.team ?? null,
    signedIn: Boolean(signIn),
  }
  saveHosting(hosting)
  startHost(hosting)
  const kept = created.team
    ? `Its turns are kept for ${created.team.name} where this server keeps traces.`
    : signIn
      ? 'Its turns are kept for you where this server keeps traces.'
      : 'You are not signed in, so its turns are not kept after the room ends: $share-signin to sign in for the next share.'
  return [
    `Sharing this Codex session${fromNow ? ' from now on' : ''}${created.team ? ` with ${created.team.name}` : ''}, watch-only: ${created.url}`,
    'Teammates open the link in Claude Code (with the Shared Sessions plugin) to follow every turn live and chat; only you prompt Codex.',
    WHAT_GOES,
    kept,
    note,
    '$share-room shows who is here and the chat; $stop-sharing ends it for everyone.',
  ]
    .filter(Boolean)
    .join('\n\n')
}

async function stopSharing(p: Payload): Promise<string> {
  const session = p.session_id ?? ''
  const h = readHosting(session)
  if (!h) return 'This session is not being shared.'
  // The checkpoint first: the host process sees it gone and stops.
  dropHosting(session)
  if (alive(h.pid)) {
    try {
      process.kill(h.pid!, 'SIGTERM')
    } catch {}
  }
  try {
    await api(h.server, `/api/rooms/${h.id}/end`, { method: 'POST', token: h.token })
  } catch (error) {
    if (!(error instanceof ApiError && [404, 410].includes(error.status)))
      return `Stopped sharing here, but the server didn't hear it (${(error as Error).message}); the room ends by itself within a day.`
  }
  return 'Sharing ended. The link no longer opens this session.'
}

async function room(p: Payload): Promise<string> {
  const h = readHosting(p.session_id ?? '')
  if (!h) return 'This session is not being shared. $share-session shares it.'
  startHost(h)
  let people = ''
  try {
    const info = await api<{ people?: { name: string; role: string; online: boolean }[]; ended?: boolean }>(h.server, `/api/rooms/${h.id}`)
    if (info.ended) {
      dropHosting(h.session)
      return 'This session is no longer shared: the room ended.'
    }
    const here = (info.people ?? []).filter(x => x.online && x.role !== 'host').map(x => x.name)
    people = here.length ? `Here: ${here.join(', ')}.` : 'Nobody else is here yet.'
  } catch (error) {
    people = `Couldn't reach the server (${(error as Error).message}).`
  }
  const chat = (h.chat ?? []).slice(-10).map(c => `  ${c.who}: ${c.text}`)
  return [
    `Sharing${h.team ? ` with ${h.team.name}` : ''}, watch-only: ${h.url}`,
    people,
    chat.length ? `The Room's chat, newest last:\n${chat.join('\n')}` : '',
    'Teammates chat in the Room panel of their Claude Code; Codex never reads it.',
  ]
    .filter(Boolean)
    .join('\n\n')
}

async function signIn(arg: string): Promise<string> {
  const server = serverOf()
  if (!secureServer(server)) return `${server} is plain http. A share server must be https, or on this computer.`
  const providers = (await api<{ providers?: { id: string; label: string }[] }>(server, '/api/auth/providers')).providers ?? []
  if (!providers.length) return `${server} has no sign-in.`
  const want = arg.trim().toLowerCase()
  const provider = providers.find(x => x.id === want) ?? (providers.length === 1 ? providers[0] : undefined)
  if (!provider) return `Sign in with: ${providers.map(x => `$share-signin ${x.id}`).join(' or ')}.`
  const start = signInStart(server, provider.id)
  // The poller collects the sign-in in the background, the secret on its stdin.
  const child = spawn(process.execPath, [SELF, '--poll-signin', server], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
  child.stdin.end(start.verifier)
  child.unref()
  let opened = false
  if (process.env.SHARED_SESSION_NO_BROWSER !== '1') {
    try {
      const open = process.platform === 'darwin' ? 'open' : 'xdg-open'
      spawn(open, [start.url], { detached: true, stdio: 'ignore' }).unref()
      opened = true
    } catch {}
  }
  return `Sign in with ${provider.label} in your browser${opened ? '' : ` (open ${start.url})`}. It shows the code ${start.code}: continue there only if it matches. The next $share-session goes with your account (and your team).`
}

async function pollSignIn(server: string) {
  let verifier = ''
  for await (const chunk of process.stdin) verifier += chunk
  verifier = verifier.trim()
  const until = Date.now() + 10 * 60_000
  while (Date.now() < until) {
    await new Promise(done => setTimeout(done, 2_000))
    try {
      const r = await api<{ status?: string; token?: string; account?: { id: string; name: string }; joined?: string | null }>(server, '/api/auth/poll', {
        method: 'POST',
        body: { verifier },
      })
      if (r.status === 'done' && r.token && r.account) {
        saveSignIn(server, { token: r.token, account: r.account, ...(r.joined ? { current: r.joined } : {}) })
        return
      }
    } catch {}
  }
}

// A resumed session that was sharing: its room again, read on from where it
// was; a rollout of its own (a fork) from its end.
function resume(p: Payload) {
  const h = readHosting(p.session_id ?? '')
  if (!h) return
  if (p.transcript_path && p.transcript_path !== h.rollout && existsSync(p.transcript_path)) {
    h.rollout = p.transcript_path
    h.offset = statSync(p.transcript_path).size
    h.state = { ...freshState(), cwd: h.state.cwd }
    saveHosting(h)
  }
  startHost(h)
}

// The session ended: its host reads what's left and stops; the room stays.
function sessionEnd(p: Payload) {
  const h = readHosting(p.session_id ?? '')
  if (h && alive(h.pid)) {
    try {
      process.kill(h.pid!, 'SIGTERM')
    } catch {}
  }
}

async function main() {
  if (process.argv[2] === '--poll-signin') return pollSignIn(process.argv[3] ?? '')
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let p: Payload = {}
  try {
    p = JSON.parse(raw)
  } catch {
    return
  }
  const event = p.hook_event_name
  if (event === 'SessionStart') return resume(p)
  if (event === 'SessionEnd') return sessionEnd(p)
  if (event !== 'UserPromptSubmit') return
  const m = COMMAND.exec(p.prompt ?? '')
  if (!m) return
  const [, command, arg = ''] = m
  try {
    if (command === 'share-session') answer(await share(p, arg))
    else if (command === 'stop-sharing') answer(await stopSharing(p))
    else if (command === 'share-room') answer(await room(p))
    else if (command === 'share-signin') answer(await signIn(arg))
  } catch (error) {
    answer(`Couldn't ${command === 'share-session' ? 'share' : 'do that'}: ${(error as Error).message}`)
  }
}

// Run by Codex (or the poller), not imported by a test.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main().catch(() => {})
