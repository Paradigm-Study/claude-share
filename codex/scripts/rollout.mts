// A Codex session's rollout (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`,
// one JSON line per thing Codex keeps) as the room events a Claude Code host
// sends: `turn` start and end, and `row`s of what the person typed, what
// Codex wrote, the calls it made and the first lines of their results. A
// guest's Claude Code plays them as it plays a Claude host's.
//
// Pure: lines in, events out, and a state carried from one batch of lines to
// the next, so the host (host.mts) reads the file as it grows. Only what a
// Claude host would send leaves: Codex's own instructions, its developer and
// environment messages, encrypted reasoning, token counts and settings never
// do (`injected`). Its reasoning goes as the summary Codex shows, when there
// is one.
//
// Lines look like `{"timestamp", "type", "payload"}`, the types Codex 0.178
// writes: `session_meta`, `turn_context`, `response_item` (the model's
// conversation: `message`, `reasoning`, `function_call`, `custom_tool_call`,
// their outputs, `web_search_call`, `local_shell_call`) and `event_msg`
// (`task_started`, `task_complete`, `turn_aborted`, and many more that this
// ignores). Anything else, or a field missing, is passed over: the format is
// Codex's, not a stable interface.

export type Row = {
  kind: 'user' | 'assistant' | 'tool' | 'result'
  who?: string
  text: string
  tool?: string
  detail?: string
  isError?: boolean
  id?: string
  input?: Record<string, unknown>
  /** An assistant row of Codex's reasoning summary, not its reply: traces leave it out. */
  thinking?: boolean
}
export type RoomEvent = { type: 'row'; body: Row } | { type: 'turn'; body: TurnBody } | { type: 'delta'; body: { turnId: string; thinking: string } }
type TurnBody = { state: 'start' | 'end'; turnId: string; by?: string; prompt?: string; pid?: string; aborted?: boolean; durationMs?: number; reason?: string }

export type State = {
  /** The turn Codex is in (its id), and whether the room has heard it start. */
  turn: string | null
  started: boolean
  cwd: string
  /** Calls by id: what their results are drawn under. */
  calls: Record<string, string>
}
export const freshState = (): State => ({ turn: null, started: false, cwd: '', calls: {} })

const RESULT_LINES = 40
const RESULT_CHARS = 4000
const DETAIL_LINES = 12
const INPUT_MAX = 16_000

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown) => (typeof v === 'string' ? v : '')

function clip(text: string, lines: number, chars: number): string {
  const all = text.replace(/\s+$/, '').split('\n')
  let out = all.slice(0, lines).join('\n')
  if (out.length > chars) out = `${out.slice(0, chars)}…`
  const more = all.length - lines
  return more > 0 ? `${out}\n… +${more} lines` : out
}

// What Codex puts into the conversation as a user message without anyone
// typing it: its environment, a project's AGENTS.md, a skill's body, an
// aborted turn's note, a shell command's record. A typed prompt is never one
// tag around everything.
const WRAPPED = /^\s*<([a-z][a-z0-9_-]*)\b[^>]*>[\s\S]*<\/\1>\s*$/i
const INJECTED_HEAD =
  /^\s*(# AGENTS\.md instructions\b|<environment_context>|<user_instructions>|<permissions instructions>|<turn_aborted>|<user_shell_command>|<skill>|<subagent_notification>)/i
export const injected = (text: string) => WRAPPED.test(text) || INJECTED_HEAD.test(text)

function textOf(content: unknown, kinds: string[]): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(c => isObj(c) && kinds.includes(str(c.type)) && typeof c.text === 'string')
    .map(c => (c as { text: string }).text)
    .join('\n')
}

const relative = (path: string, cwd: string) => (cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path)

// A call's arguments: Codex keeps a function call's as a JSON string.
function argsOf(raw: unknown): Json {
  if (isObj(raw)) return raw
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return isObj(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// A command, from any of the shapes Codex has used: `cmd` (exec_command), an
// argv (`shell`, `local_shell_call`, its last word after `-lc`) or a string.
function commandOf(args: Json): string {
  if (typeof args.cmd === 'string') return args.cmd
  const command = args.command
  if (typeof command === 'string') return command
  if (Array.isArray(command)) {
    const words = command.filter((w): w is string => typeof w === 'string')
    const lc = words.findIndex(w => w === '-lc' || w === '-c')
    return lc >= 0 && words[lc + 1] !== undefined ? words.slice(lc + 1).join(' ') : words.join(' ')
  }
  return ''
}

// The files a patch touches, as Codex's apply_patch writes them.
function patchFiles(patch: string, cwd: string): string {
  const files = [...patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)].map(m => `${m[1]} ${relative(m[2]!.trim(), cwd)}`)
  return files.length ? files.join(', ') : 'a patch'
}

const SHELLS = new Set(['exec_command', 'shell', 'shell_command', 'container.exec', 'local_shell'])

// A call as a tool row: a command as Bash (as a guest's Claude Code draws
// one), a web search as WebSearch, a patch with its files and its first
// lines, anything else under its own name with its arguments' start.
export function toolRow(name: string, raw: unknown, id: string | undefined, cwd: string): Row {
  if (name === 'apply_patch') {
    const patch = typeof raw === 'string' && !raw.trim().startsWith('{') ? raw : str(argsOf(raw).input) || str(argsOf(raw).patch)
    return { kind: 'tool', tool: 'apply_patch', text: patchFiles(patch, cwd), detail: clip(patch, DETAIL_LINES, 1200), id }
  }
  const args = argsOf(raw)
  if (SHELLS.has(name)) {
    const command = commandOf(args)
    return { kind: 'tool', tool: 'Bash', text: (command.split('\n')[0] ?? '').slice(0, 200), id, input: command.length <= INPUT_MAX ? { command } : undefined }
  }
  if (name === 'write_stdin') return { kind: 'tool', tool: 'Bash', text: '(input to a running command)', id }
  if (name === 'view_image') return { kind: 'tool', tool: 'view_image', text: relative(str(args.path), cwd), id }
  if (name === 'update_plan') {
    const plan = Array.isArray(args.plan) ? args.plan : []
    return { kind: 'tool', tool: 'update_plan', text: `${plan.length} ${plan.length === 1 ? 'step' : 'steps'}`, id }
  }
  const json = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})
  return { kind: 'tool', tool: name || 'tool', text: json.length > 120 ? `${json.slice(0, 120)}…` : json, id }
}

// A call's output as a result row's text, and whether it failed. Codex
// frames a command's output ("Chunk ID…", "Process exited with code N",
// "Output:") or, in older versions, as JSON with `output` and `metadata`.
export function resultOf(output: unknown): { text: string; isError?: boolean } {
  let text = ''
  let failed = false
  if (isObj(output)) {
    text = typeof output.content === 'string' ? output.content : textOf(output.content, ['input_text', 'output_text', 'text'])
    if (output.success === false) failed = true
  } else if (Array.isArray(output)) {
    text = textOf(output, ['input_text', 'output_text', 'text'])
  } else {
    text = str(output)
  }
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    const j = argsOf(trimmed)
    if (typeof j.output === 'string') {
      text = j.output
      const meta = isObj(j.metadata) ? j.metadata : {}
      if (typeof meta.exit_code === 'number' && meta.exit_code !== 0) failed = true
    }
  }
  const framed =
    /^(?:Chunk ID:[^\n]*\n)?(?:Wall time:[^\n]*\n)?(?:Process (?:exited with code (-?\d+)|running with session ID[^\n]*)\n)?(?:Original token count:[^\n]*\n)?Output:\n?/.exec(
      text,
    )
  if (framed) {
    if (framed[1] !== undefined && framed[1] !== '0') failed = true
    text = text.slice(framed[0].length)
  }
  text = text.trim()
  return { text: text ? clip(text, RESULT_LINES, RESULT_CHARS) : '(no output)', ...(failed ? { isError: true } : {}) }
}

/**
 * The room events one batch of rollout lines makes. `host` names the person
 * whose prompts these are. `state` carries over to the next batch.
 */
export function eventsFrom(lines: unknown[], state: State, host: string): RoomEvent[] {
  const out: RoomEvent[] = []
  // A turn's start goes once, with its prompt when it has one: before its
  // first row, whatever that is.
  const startTurn = (prompt: string) => {
    if (state.started) return
    state.turn ??= `codex-${Date.now().toString(36)}`
    state.started = true
    out.push({ type: 'turn', body: { state: 'start', turnId: state.turn, by: host, prompt, pid: '' } })
  }
  const row = (r: Row) => {
    startTurn('')
    out.push({ type: 'row', body: r })
  }
  for (const line of lines) {
    if (!isObj(line) || !isObj(line.payload)) continue
    const p = line.payload
    const kind = str(line.type)
    if (kind === 'session_meta' || kind === 'turn_context') {
      if (typeof p.cwd === 'string') state.cwd = p.cwd
      continue
    }
    if (kind === 'event_msg') {
      const what = str(p.type)
      if (what === 'task_started') {
        state.turn = str(p.turn_id) || state.turn || null
        state.started = false
      } else if (what === 'task_complete' || what === 'turn_aborted') {
        if (state.started && state.turn) {
          out.push({
            type: 'turn',
            body: {
              state: 'end',
              turnId: state.turn,
              ...(what === 'turn_aborted' ? { aborted: true, reason: str(p.reason) || 'interrupted' } : {}),
              ...(typeof p.duration_ms === 'number' ? { durationMs: p.duration_ms } : {}),
            },
          })
        }
        state.turn = null
        state.started = false
      }
      continue
    }
    if (kind !== 'response_item') continue
    const item = str(p.type)
    if (item === 'message') {
      const role = str(p.role)
      if (role === 'user') {
        const text = textOf(p.content, ['input_text', 'text']).trim()
        if (!text || injected(text)) continue
        startTurn(text)
        out.push({ type: 'row', body: { kind: 'user', who: host, text } })
      } else if (role === 'assistant') {
        const text = textOf(p.content, ['output_text', 'text']).trim()
        if (text) row({ kind: 'assistant', text })
      }
      // developer and system messages are Codex's instructions: never sent.
    } else if (item === 'reasoning') {
      const summary = Array.isArray(p.summary)
        ? p.summary
            .map(s => (isObj(s) ? str(s.text) : ''))
            .filter(Boolean)
            .join('\n\n')
            .trim()
        : ''
      if (!summary) continue
      startTurn('')
      if (state.turn) out.push({ type: 'delta', body: { turnId: state.turn, thinking: summary } })
      out.push({ type: 'row', body: { kind: 'assistant', text: `> 💭 ${summary.replace(/\n/g, '\n> ')}`, thinking: true } })
    } else if (item === 'function_call' || item === 'custom_tool_call') {
      const id = str(p.call_id) || undefined
      const r = toolRow(str(p.name), item === 'custom_tool_call' ? p.input : p.arguments, id, state.cwd)
      if (id) state.calls[id] = r.tool ?? ''
      row(r)
    } else if (item === 'local_shell_call') {
      const id = str(p.call_id) || str(p.id) || undefined
      const action = isObj(p.action) ? p.action : {}
      const r = toolRow('local_shell', { command: action.command }, id, state.cwd)
      if (id) state.calls[id] = r.tool ?? ''
      row(r)
    } else if (item === 'web_search_call') {
      const action = isObj(p.action) ? p.action : {}
      const query = str(action.query) || (Array.isArray(action.queries) ? action.queries.filter(q => typeof q === 'string').join(' · ') : '') || str(action.url)
      row({ kind: 'tool', tool: 'WebSearch', text: query.slice(0, 200), input: query ? { query } : undefined })
    } else if (item === 'function_call_output' || item === 'custom_tool_call_output') {
      const id = str(p.call_id) || undefined
      if (id && !(id in state.calls)) continue // a call from before the share: its result alone says nothing
      if (id) delete state.calls[id]
      row({ kind: 'result', id, ...resultOf(p.output) })
    }
  }
  return out
}

/** The first prompt anyone typed in these lines: the room's title is made from it. */
export function firstPrompt(lines: unknown[]): string {
  for (const line of lines) {
    if (!isObj(line) || line.type !== 'response_item' || !isObj(line.payload)) continue
    const p = line.payload
    if (p.type !== 'message' || p.role !== 'user') continue
    const text = textOf(p.content, ['input_text', 'text']).trim()
    if (text && !injected(text)) return text
  }
  return ''
}

/** Whether these lines hold a prompt someone typed: whether there's anything earlier to share. */
export const hasPrompts = (lines: unknown[]) => firstPrompt(lines) !== ''

/** Splits text read from a file into its whole JSON lines, and the bytes they take; a line still being written waits. */
export function splitLines(text: string): { lines: unknown[]; used: number } {
  const lines: unknown[] = []
  const end = text.lastIndexOf('\n')
  if (end < 0) return { lines, used: 0 }
  for (const raw of text.slice(0, end).split('\n')) {
    if (!raw.trim()) continue
    try {
      lines.push(JSON.parse(raw))
    } catch {}
  }
  return { lines, used: Buffer.byteLength(text.slice(0, end + 1)) }
}
