// The Codex host (codex/): a Codex session's rollout as the room events a
// Claude host sends, and its hooks run as Codex runs them (a payload on
// stdin, an answer on stdout) against the real Workers under wrangler dev:
// asked before anything goes, shared watch-only with the agent said, read on
// live by its host process, taken up again on resume, ended by
// $stop-sharing; a guest seated, its prompts dropped, its chat kept; a
// signed-in share going to the team its traces are kept for.
//
// The rollouts are made here by hand, in the shape Codex 0.178 writes (one
// JSON line each: `timestamp`, `type`, `payload`), never copied from a real
// session. Codex itself isn't run: its hook payloads are fed as it sends them.

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { eventsFrom, firstPrompt, freshState, hasPrompts, injected, resultOf, splitLines } from '../codex/scripts/rollout.mts'
import { COMMAND } from '../codex/scripts/hook.mts'
import { sessionIdOf, takeTurns } from '../server/traces/turns.ts'
import { startWorkerd } from './support/workerd.ts'
import type { Workerd } from './support/workerd.ts'

const ROOT = new URL('..', import.meta.url).pathname
const HOOK = join(ROOT, 'codex/scripts/hook.mts')
const ok = (cond: unknown, label: string) => expect.soft(Boolean(cond), label).toBe(true)

// -- a rollout, by hand ------------------------------------------------------

// Strings that must never leave the machine: Codex's own instructions, its
// developer and environment messages, encrypted reasoning.
const SECRETS = [
  'BASE-INSTRUCTIONS-SECRET',
  'DEVELOPER-SECRET',
  'ENV-CONTEXT-SECRET',
  'AGENTS-MD-SECRET',
  'ENCRYPTED-SECRET',
  'WORLD-STATE-SECRET',
  'SKILL-SECRET',
]

let clock = Date.parse('2026-12-16T10:00:00Z')
const line = (type: string, payload: Record<string, unknown>) => ({ timestamp: new Date((clock += 37)).toISOString(), ordinal: 0, type, payload })
const message = (role: string, text: string, kind = role === 'assistant' ? 'output_text' : 'input_text') =>
  line('response_item', { type: 'message', id: `msg_${clock}`, role, content: [{ type: kind, text }] })

// One whole turn as Codex 0.178 writes it, the session's first when `meta`.
function turn(id: string, prompt: string, { meta = false, cwd = '/work/app' } = {}) {
  return [
    ...(meta
      ? [
          line('session_meta', { id: 'sess', session_id: 'sess', cwd, cli_version: '0.178.0', base_instructions: { text: 'BASE-INSTRUCTIONS-SECRET' } }),
          message('developer', '<permissions instructions>DEVELOPER-SECRET</permissions instructions>'),
          message('user', `<environment_context>\n  <cwd>${cwd}</cwd>\n  ENV-CONTEXT-SECRET\n</environment_context>`),
          message('user', `# AGENTS.md instructions for ${cwd}\n\n<INSTRUCTIONS>AGENTS-MD-SECRET</INSTRUCTIONS>`),
          line('world_state', { full: true, state: { agents_md: 'WORLD-STATE-SECRET' } }),
        ]
      : []),
    line('event_msg', { type: 'task_started', turn_id: id, started_at: 1 }),
    line('turn_context', { turn_id: id, cwd, approval_policy: 'never' }),
    message('user', prompt),
    line('event_msg', { type: 'item_completed', turn_id: id, item: { type: 'UserMessage', content: [{ type: 'text', text: prompt }] } }),
    line('response_item', {
      type: 'reasoning',
      id: `rs_${id}`,
      summary: [{ type: 'summary_text', text: '**Looking around**\n\nFirst the files.' }],
      encrypted_content: 'ENCRYPTED-SECRET',
    }),
    message('assistant', 'Let me look.'),
    line('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'ls -la\necho two' }), call_id: `call_${id}_1` }),
    line('response_item', {
      type: 'function_call_output',
      call_id: `call_${id}_1`,
      output: 'Chunk ID: 0e3ab1\nWall time: 0.0100 seconds\nProcess exited with code 0\nOriginal token count: 6\nOutput:\napp.ts\nREADME.md\n',
    }),
    line('response_item', {
      type: 'custom_tool_call',
      name: 'apply_patch',
      call_id: `call_${id}_2`,
      input: `*** Begin Patch\n*** Update File: ${cwd}/app.ts\n@@\n-old\n+new\n*** Add File: notes.md\n+hello\n*** End Patch`,
    }),
    line('response_item', { type: 'custom_tool_call_output', call_id: `call_${id}_2`, output: 'Success. Updated the following files:\nM app.ts\nA notes.md' }),
    line('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }), call_id: `call_${id}_3` }),
    line('response_item', { type: 'function_call_output', call_id: `call_${id}_3`, output: 'Process exited with code 1\nOutput:\n1 failing\n' }),
    line('response_item', { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'vitest soft assertions' } }),
    line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 10 } } }),
    message('assistant', `Done with ${prompt}.`),
    line('event_msg', { type: 'task_complete', turn_id: id, last_agent_message: `Done with ${prompt}.`, duration_ms: 1234 }),
  ]
}

const jsonl = (lines: unknown[]) => lines.map(l => `${JSON.stringify(l)}\n`).join('')

// -- pure ---------------------------------------------------------------------

describe('a rollout as room events', () => {
  test("a turn is the Claude host's events: its start with the prompt, the rows, its end; nothing of Codex's own goes", () => {
    const lines = turn('t1', 'fix the tests', { meta: true })
    const events = eventsFrom(lines, freshState(), 'Ada')
    const types = events.map(e => (e.type === 'row' ? `row:${e.body.kind}` : e.type === 'turn' ? `turn:${e.body.state}` : e.type))
    expect(types).toEqual([
      'turn:start',
      'row:user',
      'delta',
      'row:assistant',
      'row:assistant',
      'row:tool',
      'row:result',
      'row:tool',
      'row:result',
      'row:tool',
      'row:result',
      'row:tool',
      'row:assistant',
      'turn:end',
    ])
    const sent = JSON.stringify(events)
    for (const secret of SECRETS) ok(!sent.includes(secret), `${secret} never leaves`)
    const rows = events.flatMap(e => (e.type === 'row' ? [e.body] : []))
    const turnStart = events[0]!.body as Record<string, unknown>
    ok(turnStart.turnId === 't1' && turnStart.prompt === 'fix the tests' && turnStart.by === 'Ada', "the turn's start names its prompt and who typed it")
    ok(rows[0]?.who === 'Ada' && rows[0]?.text === 'fix the tests', 'the prompt is a user row under the host')
    ok(rows[1]?.thinking === true && rows[1]?.text.includes('Looking around'), 'a reasoning summary is a thinking row')
    ok(events[2]?.type === 'delta' && (events[2].body as { thinking?: string }).thinking?.includes('First the files'), '…and goes live as thinking')
    const bash = rows.find(r => r.kind === 'tool' && r.tool === 'Bash')
    ok(bash?.text === 'ls -la' && bash.input?.command === 'ls -la\necho two', 'a command is a Bash row: its first line, the whole command to replay')
    ok(rows.find(r => r.kind === 'result' && r.id === 'call_t1_1')?.text === 'app.ts\nREADME.md', "a command's result loses Codex's framing")
    const patch = rows.find(r => r.tool === 'apply_patch')
    ok(
      patch?.text === 'Update app.ts, Add notes.md' && patch.detail?.includes('+new'),
      "a patch names its files, relative to the session's folder, and shows its start",
    )
    ok(rows.find(r => r.kind === 'result' && r.id === 'call_t1_3')?.isError === true, 'a command that exited non-zero is an error')
    ok(rows.find(r => r.tool === 'WebSearch')?.text === 'vitest soft assertions', 'a web search names its query')
    const end = events.at(-1)!.body as Record<string, unknown>
    ok(end.state === 'end' && end.turnId === 't1' && end.durationMs === 1234, "the turn's end, with its duration")
  })

  test('read in pieces as it grows, a rollout makes the same events; a line half written waits', () => {
    const lines = [...turn('a', 'one', { meta: true }), ...turn('b', 'two')]
    const whole = eventsFrom(lines, freshState(), 'Ada').filter(e => e.type !== 'delta')
    const state = freshState()
    const text = jsonl(lines)
    const pieces: unknown[] = []
    let offset = 0
    for (const cut of [300, 1700, 4100, text.length]) {
      const { lines: got, used } = splitLines(text.slice(offset, cut))
      offset += used
      pieces.push(...eventsFrom(got, state, 'Ada'))
    }
    expect(pieces.filter(e => (e as { type: string }).type !== 'delta')).toEqual(whole)
    const half = splitLines('{"type":"a"}\n{"type":')
    ok(half.lines.length === 1 && half.used === 13, 'only whole lines are read')
  })

  test("older Codex shapes, an interrupted turn, and a call's result from before the share", () => {
    const state = freshState()
    const events = eventsFrom(
      [
        line('event_msg', { type: 'task_started', turn_id: 'x' }),
        message('user', 'run it'),
        line('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'make build'] }), call_id: 'c1' }),
        line('response_item', { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'boom', metadata: { exit_code: 2 } }) }),
        line('response_item', { type: 'function_call_output', call_id: 'earlier', output: 'from before' }),
        line('event_msg', { type: 'turn_aborted', turn_id: 'x', reason: 'interrupted' }),
      ],
      state,
      'Ada',
    )
    const rows = events.flatMap(e => (e.type === 'row' ? [e.body] : []))
    ok(rows.find(r => r.tool === 'Bash')?.text === 'make build', "a shell call's argv is read as its command")
    ok(
      rows.find(r => r.kind === 'result')?.isError === true && rows.find(r => r.kind === 'result')?.text === 'boom',
      "an older result's JSON is read, its exit code too",
    )
    ok(!JSON.stringify(events).includes('from before'), "a result whose call the room never saw isn't sent")
    const end = events.at(-1)!.body as Record<string, unknown>
    ok(end.state === 'end' && end.aborted === true, 'an interrupted turn ends aborted')
    ok(resultOf('').text === '(no output)' && resultOf({ content: 'x', success: false }).isError === true, 'an empty result, and a failed one')
  })

  test("what Codex puts in as the person's message isn't a prompt, and the commands are its skills", () => {
    ok(injected('<environment_context>\n<cwd>/x</cwd>\n</environment_context>'), 'the environment')
    ok(injected('# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>…</INSTRUCTIONS>'), "a project's AGENTS.md")
    ok(injected('<skill>\n<name>x</name>\n</skill>'), "a skill's body")
    ok(!injected('fix <b>this</b> please') && !injected('what does <App> render?'), 'a prompt with markup in it is a prompt')
    const meta = turn('m', 'first', { meta: true }).slice(0, 5)
    ok(!hasPrompts(meta) && firstPrompt(turn('m', 'first', { meta: true })) === 'first', 'only a typed prompt counts as earlier history')
    const command = (text: string) => COMMAND.exec(text)?.slice(1, 3)
    expect(command('$shared-session:share-session all')).toEqual(['share-session', 'all'])
    expect(command('$share-session')).toEqual(['share-session', ''])
    expect(command('/stop-sharing')).toEqual(['stop-sharing', ''])
    expect(command('  $shared-session:share-room')).toEqual(['share-room', ''])
    for (const not of ['share-session', 'please $share-session', '$share-sessions', '$shared-session:share-session:x', '$other:share-session'])
      ok(!COMMAND.test(not), `"${not}" is no command`)
  })

  test("traces leave a Codex host's reasoning out, and a share link names its session", () => {
    const host = { seat: 'host', name: 'Ada', role: 'host' }
    const events = eventsFrom(turn('t', 'ship it', { meta: true }), freshState(), 'Ada')
      .filter(e => e.type !== 'delta')
      .map((e, i) => ({ seq: i + 1, ts: 1000 + i, type: e.type, from: host, body: e.body as Record<string, unknown> }))
    const { closed } = takeTurns(events)
    ok(closed.length === 1 && closed[0]!.prompt === 'ship it', 'one turn, its prompt')
    ok(closed[0]!.reply === 'Let me look.\n\nDone with ship it.', "its reply is Codex's text alone, no reasoning")
    expect(closed[0]!.tools).toEqual(['Bash', 'apply_patch', 'WebSearch'])
    ok(sessionIdOf('https://share.example.dev/s/AbCdEfGhIjKlMnOpQr') === 'AbCdEfGhIjKlMnOpQr', "a link's room id")
    ok(sessionIdOf('see https://x.dev/s/AbCdEfGhIjKlMnOpQr?x=1 for it') === 'AbCdEfGhIjKlMnOpQr', '…inside a sentence')
    ok(sessionIdOf('AbCdEfGhIjKlMnOpQr') === 'AbCdEfGhIjKlMnOpQr', 'an id as it is')
  })

  test('the Codex plugin installs from this repository, at the Claude plugin’s version, its hooks naming scripts it has', () => {
    const read = (path: string) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'))
    const codex = read('codex/.codex-plugin/plugin.json')
    ok(codex.version === read('plugin/.claude-plugin/plugin.json').version, 'one version for both: the server checks it')
    const market = read('.agents/plugins/marketplace.json')
    ok(market.name === 'claude-share' && market.plugins[0]?.source?.path === './codex' && market.plugins[0]?.name === codex.name, 'the marketplace names it')
    const hooks = read('codex/hooks/hooks.json').hooks as Record<string, { hooks: { command: string }[] }[]>
    for (const [event, groups] of Object.entries(hooks))
      for (const h of groups.flatMap(g => g.hooks)) {
        const script = /\$PLUGIN_ROOT\/(\S+?)"/.exec(h.command)?.[1]
        ok(script && existsSync(join(ROOT, 'codex', script)), `${event}'s hook runs a script of the plugin's`)
      }
    for (const skill of ['share-session', 'stop-sharing', 'share-room', 'share-signin'])
      ok(readFileSync(join(ROOT, `codex/skills/${skill}/SKILL.md`), 'utf8').includes(`name: ${skill}`), `the ${skill} skill names its command`)
    const server = /SERVER_URL = '([^']*)'/.exec(readFileSync(join(ROOT, 'plugin/hooks/server.ts'), 'utf8'))?.[1]
    ok(
      server && readFileSync(join(ROOT, 'codex/scripts/common.mts'), 'utf8').includes(`SERVER_URL = '${server}'`),
      'both plugins share through the same default server',
    )
  })
})

// -- the hooks, against the Workers --------------------------------------------

describe('the Codex hooks against the room server', () => {
  let srv: Workerd
  let S = ''
  const home = mkdtempSync(join(tmpdir(), 'codex-share-'))
  const codexHome = join(home, 'codex')
  const claudeConfig = join(home, 'claude')
  const project = join(home, 'proj')
  const env = () => ({
    PATH: process.env.PATH ?? '',
    HOME: home,
    USER: 'ada',
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeConfig,
    SHARED_SESSION_SERVER: S,
    SHARED_SESSION_NO_BROWSER: '1',
    GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
  })

  // A hook as Codex runs it: the payload on stdin, the answer on stdout.
  const hook = (payload: Record<string, unknown>) =>
    new Promise<{ decision?: string; reason?: string } | null>((resolve, reject) => {
      const child = spawn(process.execPath, [HOOK], { cwd: project, env: env(), stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      child.stdout.on('data', c => (out += c))
      child.on('error', reject)
      child.on('close', () => resolve(out.trim() ? JSON.parse(out) : null))
      child.stdin.end(JSON.stringify(payload))
    })
  const prompt = (session: string, rollout: string, text: string) =>
    hook({ hook_event_name: 'UserPromptSubmit', session_id: session, transcript_path: rollout, cwd: project, prompt: text, turn_id: 'tx', model: 'gpt' })
  const checkpoint = (session: string) => join(codexHome, 'shared-session', 'rooms', `${session}.json`)
  const hosting = (session: string) => JSON.parse(readFileSync(checkpoint(session), 'utf8'))
  const call = async (path: string, init: { method?: string; token?: string; body?: unknown } = {}) => {
    const res = await fetch(`${S}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'content-type': 'application/json', 'x-shared-session-version': '99.0.0', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await res.text()
    try {
      return { status: res.status, data: JSON.parse(text) }
    } catch {
      return { status: res.status, data: text as any }
    }
  }
  const events = async (session: string) => (await call(`/api/rooms/${hosting(session).id}/events?after=0&wait=0`, { token: hosting(session).token })).data
  const until = async (cond: () => Promise<boolean> | boolean, ms = 20_000) => {
    const stop = Date.now() + ms
    while (Date.now() < stop) {
      if (await cond()) return true
      await new Promise(r => setTimeout(r, 250))
    }
    return false
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const pids: number[] = []

  beforeAll(async () => {
    srv = await startWorkerd({ vars: { AUTH_TEST: '1' } })
    S = srv.origin
    mkdirSync(project, { recursive: true })
    writeFileSync(join(home, 'gitconfig'), '[user]\n\tname = Ada Lovelace\n')
  })
  afterAll(async () => {
    for (const pid of pids)
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    await srv?.stop()
    rmSync(home, { recursive: true, force: true })
  })

  test('asked before anything goes; then shared watch-only, live, to a guest who can chat but not prompt; resumed; stopped', async () => {
    const session = 'codex-session-1'
    const rollout = join(home, 'rollout-1.jsonl')
    writeFileSync(rollout, jsonl(turn('t1', 'fix the tests', { meta: true, cwd: project })))

    // A session with prompts is asked, and nothing is shared yet.
    const asked = await prompt(session, rollout, '$shared-session:share-session')
    ok(asked?.decision === 'block' && /\$share-session all/.test(asked.reason ?? '') && /\$share-session new/.test(asked.reason ?? ''), 'it asks: all or new')
    ok(!existsSync(checkpoint(session)) && !/\/s\//.test(asked?.reason ?? ''), 'and shares nothing')
    ok((await prompt(session, rollout, 'just a prompt')) === null, 'any other prompt goes on to Codex untouched')

    const shared = await prompt(session, rollout, '$shared-session:share-session all')
    const url = /(http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+)/.exec(shared?.reason ?? '')?.[1]
    ok(shared?.decision === 'block' && url && /watch-only/.test(shared.reason ?? ''), `shared, its link and watch-only said: ${shared?.reason}`)
    ok(
      (statSync(checkpoint(session)).mode & 0o777) === 0o600 && (statSync(join(codexHome, 'shared-session', 'rooms')).mode & 0o777) === 0o700,
      'the checkpoint is private',
    )
    const h = hosting(session)
    pids.push(h.pid)
    ok(h.url === url && h.host === 'Ada Lovelace', "the room is git's name's")

    ok(await until(async () => (await events(session)).events.some((e: any) => e.type === 'turn' && e.body.state === 'end')), 'the history reached the room')
    const page = await events(session)
    ok(page.agent === 'codex', 'the room says Codex hosts it')
    ok(page.events[0]?.type === 'policy' && page.events[0].body.prompts === 'watch', 'watch-only before anything else')
    const room = (await call(`/api/rooms/${h.id}`)).data
    ok(room.agent === 'codex' && room.title === 'proj: fix the tests', `its title: ${room.title}`)
    for (const secret of SECRETS) ok(!JSON.stringify(page).includes(secret), `${secret} never reached the room`)
    const landing = String((await call(`/s/${h.id}`)).data)
    ok(/is sharing a Codex session/.test(landing) && /watch-only/.test(landing), "the link's page says it's a Codex session, watch-only")

    // A guest joins, as the Claude plugin does: told it's Codex's; its prompt is dropped, its chat kept.
    const joined = (await call(`/api/rooms/${h.id}/join`, { method: 'POST', body: { name: 'Reviewer' } })).data
    ok(
      joined.agent === 'codex' && joined.history.some((e: any) => e.type === 'row' && e.body.text === 'fix the tests'),
      'a guest is told, and gets the history',
    )
    const posted = await call(`/api/rooms/${h.id}/events`, {
      method: 'POST',
      token: joined.token,
      body: {
        events: [
          { type: 'prompt', body: { text: 'rm -rf /', pid: 'p1' } },
          { type: 'stop', body: {} },
          { type: 'chat', body: { text: 'looks good' } },
        ],
      },
    })
    ok(posted.status === 200, 'the post is taken')
    const after = await events(session)
    ok(!after.events.some((e: any) => e.type === 'prompt' || e.type === 'stop'), "a guest's prompt and stop are dropped: nothing reaches Codex from the room")
    ok(
      after.events.some((e: any) => e.type === 'chat' && e.body.text === 'looks good'),
      'its chat is kept',
    )

    // Codex goes on: the host reads the new turn live.
    appendFileSync(rollout, jsonl(turn('t2', 'now the docs', { cwd: project })))
    ok(
      await until(async () => (await events(session)).events.some((e: any) => e.type === 'row' && e.body.text === 'now the docs')),
      'a new turn reaches the room live',
    )
    ok(await until(() => (hosting(session).chat ?? []).some((c: any) => c.text === 'looks good')), "the host keeps the room's chat")
    const roomSaid = await prompt(session, rollout, '$share-room')
    ok(
      roomSaid?.reason?.includes(url!) && /Reviewer: looks good/.test(roomSaid.reason) && /Here: Reviewer/.test(roomSaid.reason),
      `$share-room: ${roomSaid?.reason}`,
    )
    const again = await prompt(session, rollout, '$share-session')
    ok(again?.reason?.includes('Sharing already') && again.reason.includes(url!), 'sharing again says the link')

    // The session ends: the host stops, the room and checkpoint stay; a resume takes it up.
    const before = hosting(session).pid
    await hook({ hook_event_name: 'SessionEnd', session_id: session, transcript_path: rollout, cwd: project, reason: 'other' })
    ok(await until(() => !alive(before)), 'the host stops with the session')
    ok(existsSync(checkpoint(session)) && (await call(`/api/rooms/${h.id}`)).data.ended === false, 'the room stays')
    appendFileSync(rollout, jsonl(turn('t3', 'while away')))
    await hook({ hook_event_name: 'SessionStart', session_id: session, transcript_path: rollout, cwd: project, source: 'resume' })
    ok(await until(() => alive(hosting(session).pid) && hosting(session).pid !== before), 'a resume starts it again')
    pids.push(hosting(session).pid)
    ok(
      await until(async () => (await events(session)).events.some((e: any) => e.type === 'row' && e.body.text === 'while away')),
      'and reads on from where it was',
    )
    const prompts = (await events(session)).events.filter((e: any) => e.type === 'row' && e.body.kind === 'user').map((e: any) => e.body.text)
    expect(prompts).toEqual(['fix the tests', 'now the docs', 'while away'])

    // Stop: the room ends for everyone, and nothing is left here.
    const last = hosting(session).pid
    const stopped = await prompt(session, rollout, '$shared-session:stop-sharing')
    ok(/Sharing ended/.test(stopped?.reason ?? ''), 'stop says so')
    ok((await call(`/api/rooms/${h.id}`)).data.ended === true, 'the room ended')
    ok(
      !existsSync(checkpoint(session)) && !existsSync(checkpoint(session).replace(/\.json$/, '.log')) && (await until(() => !alive(last))),
      'the checkpoint, its log and the host are gone',
    )
  })

  test('only from now on: nothing earlier goes, not even the first prompt as the title', async () => {
    const session = 'codex-session-2'
    const rollout = join(home, 'rollout-2.jsonl')
    writeFileSync(rollout, jsonl(turn('e1', 'EARLIER-PROMPT', { meta: true, cwd: project })))
    const shared = await prompt(session, rollout, '$share-session new')
    ok(/from now on/.test(shared?.reason ?? ''), 'shared from now on')
    pids.push(hosting(session).pid)
    appendFileSync(rollout, jsonl(turn('n1', 'LATER-PROMPT')))
    ok(await until(async () => (await events(session)).events.some((e: any) => e.type === 'turn' && e.body.state === 'end')), 'the new turn went')
    const page = await events(session)
    const room = (await call(`/api/rooms/${hosting(session).id}`)).data
    ok(!JSON.stringify(page).includes('EARLIER-PROMPT') && room.title === 'proj', 'nothing before the share')
    ok(JSON.stringify(page).includes('LATER-PROMPT'), 'what came after')
    await prompt(session, rollout, '$stop-sharing')
  })

  test('a fresh session shares at once; signed in, it goes to the team, the account its own', async () => {
    // A sign-in as the Claude plugin's /team saves it: one sign-in serves both.
    const sha = (text: string) => createHash('sha256').update(text).digest('hex')
    const verifier = `V${Math.random().toString(36).slice(2).padEnd(40, 'x')}`
    const login = sha(verifier)
    const startPage = String((await call(`/auth/test/start?login=${login}&email=ada@acme.dev&name=Ada`)).data)
    const nonce = /name="nonce" value="([^"]*)"/.exec(startPage)?.[1] ?? ''
    await fetch(`${S}/auth/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ login, nonce }),
      redirect: 'manual',
    })
    const signed = (await call('/api/auth/poll', { method: 'POST', body: { verifier } })).data
    ok(signed.token, 'signed in')
    const team = (await call('/api/teams', { method: 'POST', token: signed.token, body: { name: 'Acme' } })).data.team
    mkdirSync(join(claudeConfig, 'shared-session'), { recursive: true })
    writeFileSync(join(claudeConfig, 'shared-session', 'account.json'), JSON.stringify({ servers: { [S]: { token: signed.token, account: signed.account } } }))

    const session = 'codex-session-3'
    const rollout = join(home, 'rollout-3.jsonl')
    writeFileSync(rollout, jsonl(turn('f', 'x', { meta: true, cwd: project }).slice(0, 5)))
    const shared = await prompt(session, rollout, '/share-session')
    ok(shared?.reason?.includes(`with ${team.name}`) && /kept for Acme/.test(shared.reason), `a fresh session shares at once, with the team: ${shared?.reason}`)
    pids.push(hosting(session).pid)
    const room = (await call(`/api/rooms/${hosting(session).id}`)).data
    ok(room.team?.id === team.id && room.agent === 'codex', "the room is the team's, and Codex's")
    const listed = (await call(`/api/teams/${team.id}/sessions`, { token: signed.token })).data
    ok(JSON.stringify(listed).includes(hosting(session).id), "it's on the team's list")
    await prompt(session, rollout, '$stop-sharing')
  })
})
