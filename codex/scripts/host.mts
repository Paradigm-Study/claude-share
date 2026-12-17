#!/usr/bin/env node
// The host of a Codex session's room: started detached by the share command
// (hook.mts), one a session, it reads the session's rollout as Codex writes
// it and posts what each new line makes (rollout.mts) to the room, and holds
// a long poll on the room so its host shows as here and its end is heard.
//
//   node host.mts <checkpoint>      the checkpoint hook.mts wrote: room, token, rollout
//
// It goes on until the room ends (the host's $stop-sharing, the server's end
// or expiry: the checkpoint goes too), the session ends (SIGTERM from the
// SessionEnd hook: the checkpoint stays, and a resume starts this again), or
// a day passes. It logs no token, prompt or output.

import { existsSync, openSync, readSync, closeSync, statSync, watch, appendFileSync } from 'node:fs'
import { basename } from 'node:path'
import { ApiError, api, readHosting, saveHosting, dropHosting } from './common.mts'
import type { Hosting } from './common.mts'
import { eventsFrom, splitLines } from './rollout.mts'
import type { RoomEvent } from './rollout.mts'

const checkpoint = process.argv[2] ?? ''
const session = basename(checkpoint).replace(/\.json$/, '')
const LOG = checkpoint.replace(/\.json$/, '.log')
const READ_MS = 700
const DAY_MS = 24 * 60 * 60 * 1000
const HISTORY_EVENTS = 4000 // the newest a share's history sends; a room keeps 5000
const POST_EVENTS = 200
const POST_BYTES = 400_000

// Only beside a checkpoint: once the room is over, nothing is written again.
const log = (line: string) => {
  if (!existsSync(checkpoint)) return
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {}
}

let hosting: Hosting | null = readHosting(session)
if (!hosting) process.exit(0)
hosting.pid = process.pid
saveHosting(hosting)
const startedAt = Date.now()
let stopping = false
let gone = false
let first = true

// What waits to go, in order; and the room's refusal of one too large.
const outbox: RoomEvent[] = []

// The room is over: nothing more goes, and nothing is left to take up (the
// checkpoint goes, and this log with it).
function ended() {
  if (gone) return
  gone = true
  dropHosting(session)
  process.exit(0)
}

async function post(events: RoomEvent[]): Promise<boolean> {
  const h = hosting!
  try {
    await api(h.server, `/api/rooms/${h.id}/events`, { method: 'POST', token: h.token, body: { events } })
    return true
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 0
    if (status === 404 || status === 410 || status === 401) ended()
    // Too large: one at a time, and the one too large is dropped (a host's
    // events are cut to fit by the room; this is a last resort).
    if (status === 413 && events.length > 1) {
      for (const e of events) if (!(await post([e]))) return false
      return true
    }
    if (status === 413) {
      log('an event too large was dropped')
      return true
    }
    log(`post failed: ${status || (error as Error).message}`)
    return false
  }
}

async function flush(): Promise<boolean> {
  while (outbox.length) {
    let take = 0
    let bytes = 0
    while (take < Math.min(POST_EVENTS, outbox.length)) {
      bytes += JSON.stringify(outbox[take]).length
      if (take > 0 && bytes > POST_BYTES) break
      take += 1
    }
    if (!(await post(outbox.slice(0, take)))) return false
    outbox.splice(0, take)
  }
  return true
}

// What the rollout gained since the last look, as events in the outbox. The
// offset and the conversion's state are saved only once the room has them.
async function readOn() {
  const h = hosting!
  if (!existsSync(h.rollout)) return
  const size = statSync(h.rollout).size
  if (size < h.offset) {
    // Rewritten from the start (not something Codex does): go on from its end.
    h.offset = size
    return
  }
  if (size === h.offset && !outbox.length) return
  if (size > h.offset) {
    const fd = openSync(h.rollout, 'r')
    const buf = Buffer.alloc(Math.min(size - h.offset, 16 * 1024 * 1024))
    const n = readSync(fd, buf, 0, buf.length, h.offset)
    closeSync(fd)
    // Whole lines only: one Codex is still writing is read again next time.
    const { lines, used } = splitLines(buf.subarray(0, n).toString('utf8'))
    h.offset += used
    let events = eventsFrom(lines, h.state, h.host)
    // A share's history: what's past isn't live, and the room keeps the newest.
    if (first) events = events.filter(e => e.type !== 'delta').slice(-HISTORY_EVENTS)
    outbox.push(...events)
  }
  first = false
  if (await flush()) saveHosting(h)
}

// The room, held open: the host shows as here, and its end is heard. What
// teammates say in its chat is kept for $share-room (the newest 20).
async function listen() {
  while (!stopping && !gone) {
    const h = hosting!
    try {
      const page = await api<{ seq: number; ended?: boolean; events?: { type: string; from?: { name?: string }; body?: { text?: unknown } }[] }>(
        h.server,
        `/api/rooms/${h.id}/events?after=${h.seq}&wait=25000`,
        { token: h.token, timeoutMs: 40_000 },
      )
      if (page.ended) return ended()
      const said = (page.events ?? [])
        .filter(e => e.type === 'chat' && typeof e.body?.text === 'string')
        .map(e => ({ who: e.from?.name ?? '', text: String(e.body!.text).slice(0, 500) }))
      if (said.length) h.chat = [...(h.chat ?? []), ...said].slice(-20)
      if (typeof page.seq === 'number') h.seq = page.seq
      saveHosting(h)
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0
      if (status === 404 || status === 410 || status === 401) return ended()
      await new Promise(done => setTimeout(done, 5_000))
    }
  }
}

let reading = false
let again = false
async function tick() {
  if (reading) {
    again = true
    return
  }
  reading = true
  try {
    // A checkpoint gone is $stop-sharing: the room is ended there.
    const now = readHosting(session)
    if (!now || now.id !== hosting!.id) return stop('checkpoint gone')
    await readOn()
  } catch (error) {
    log(`read failed: ${(error as Error).message}`)
  } finally {
    reading = false
    if (again) {
      again = false
      void tick()
    }
  }
  if (Date.now() - startedAt > DAY_MS) stop('a day passed')
}

function stop(why: string) {
  if (stopping) return
  stopping = true
  log(`stopping: ${why}`)
  process.exit(0)
}

// The session ended: what Codex wrote last goes, then this stops; the room
// and its checkpoint stay for a resume.
async function finish() {
  if (stopping) return
  try {
    await readOn()
  } catch {}
  stop('the session ended')
}
process.on('SIGTERM', () => void finish())
process.on('SIGINT', () => void finish())

log(`hosting ${hosting.id}`)
try {
  watch(hosting.rollout, () => void tick())
} catch {}
setInterval(() => void tick(), READ_MS)
void tick()
void listen()
