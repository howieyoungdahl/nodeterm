import { readdir, readFile, readlink, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { AntigravityPane, AntigravityTurn } from '../shared/types'
import { geminiWindowFor } from './model-window'

// Antigravity (`agy`) posts no hooks to nodeterm, so a card running it used to know only that the
// CLI was in the foreground and said RUNNING for as long as it stayed open. The CLI does keep two
// local facts we can read without touching it:
//   * `<home>/presence/<conversation>.lock`, held open by the running CLI. It names the pane's
//     conversation.
//   * `<home>/conversations/<conversation>.db`, a SQLite file with one row per step. `step_type`
//     and `status` are the CLI's own CortexStepType / CortexStepStatus enums, read from the
//     descriptors embedded in agy 1.5.21 (USER_INPUT=14, PLANNER_RESPONSE=15, ERROR_MESSAGE=17,
//     SYSTEM_MESSAGE=101; PENDING=1, RUNNING=2, DONE=3, CANCELED=6, ERROR=7, GENERATING=8,
//     WAITING=9, QUEUED=11, INTERRUPTED=12). Each `gen_metadata` row records the model id of one
//     generation in field 3 → 28 (for example `gemini-4-neon-xhigh`) and the request's token counts in field 1 → 4:
//     2 = uncached input and 5 = cached input. Matched against `agy -p --output-format json`
//     on 2026-12-01: a one-turn conversation's row held 2=17561, 3=1453 (output), 9=1386
//     (thinking), exactly the CLI's reported input/output/thinking; the next turn's 2=19203 was
//     the first prompt plus its reply. In long conversations most of the prompt moves to 5, so
//     2 + 5 is the prompt the model last read: the context in use. agy states no window, so the
//     Gemini family rule in model-window.ts supplies it (1,048,576 for Neon).
// A usage limit stops a turn with an ERROR_MESSAGE step whose payload carries the API's own
// `RESOURCE_EXHAUSTED (code 429): Individual quota reached ... Resets in 1h8m26s.` and nothing
// after it: every step is DONE, so without reading that last step the turn looked like a finished
// tool call and read as working for good. Of 34 error steps across this host's conversations on
// 2026-12-01, 32 were quota errors, and 15 of 55 conversations ended on one. A later
// SYSTEM_MESSAGE (a background command finishing) can wake the CLI to try again; it either fails
// with another ERROR_MESSAGE or answers, so only a trailing error says the turn has stopped.
// Anything unreadable yields no turn and no model, and the card falls back to the plain
// foreground fact. Nothing here writes to Antigravity's files.

const USER_INPUT = 14
const PLANNER_RESPONSE = 15
const ERROR_MESSAGE = 17
const SYSTEM_MESSAGE = 101
const TOOL = 132
// A background command's step names its task by the step's own index; agy wakes the CLI with a
// system message when it is done or canceled. (agy 1.5.21; on this host 2,870 "finished" and 126
// "was canceled with reason" messages.)
const TASK_DONE = /Task id "[0-9a-fA-F-]{36}\/task-(\d+)" (?:finished|was canceled)/g
const ACTIVE = new Set([1, 2, 8, 11])
const WAITING = 9
const ENDED = new Set([6, 7, 12])
const PRESENCE = /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/

export interface StepRow {
  type: number
  status: number
  /** An ERROR_MESSAGE step whose payload is the API's RESOURCE_EXHAUSTED usage-limit refusal. */
  quota?: boolean
  /** An ERROR_MESSAGE step that is one numbered call of a retry run (`API error (attempt N)`): the
   *  CLI waits out its backoff and calls again. Its give-up is a different, un-numbered error. */
  retrying?: boolean
  /** A PLANNER_RESPONSE whose response holds tool calls: written done before the tool's own step,
   *  so it is no closing reply. */
  callsTool?: boolean
}

/**
 * The current turn from the steps since the newest user input, oldest first. A background command
 * the agent left running keeps the turn `working`, as agy's own footer does. A turn whose
 * last step is a finished tool call, not the closing planner response, is still `working`: the
 * model is writing its next step. A turn whose last step is a usage-limit error is `limit`, and one
 * ending on any other error is over.
 *
 * `earlierCommandRunning`: a background command started BEFORE the newest user input is still
 * running. neonmegasesh, 2026-12-02: a merge script started at step 1242, the user typed twice
 * (1252), the agent answered "waiting for task-1242" (1260), and the card read IDLE while agy's
 * footer said `1 task(s)` and the command ran for half an hour. Older RUNNING rows alone do not
 * prove it: a CLI that exits mid-command leaves its row RUNNING for good (two such rows on this
 * host, from 11-23 and 11-29), so the caller also requires a live process under agy.
 */
export function turnFromSteps(
  steps: readonly StepRow[],
  earlierCommandRunning = false,
  waitsOnWork = false
): AntigravityTurn | null {
  if (steps.length === 0) return null
  const last = steps[steps.length - 1]
  // The model cannot take another step until the limit resets and something wakes it, whatever a
  // background command left behind is still doing.
  if (last.type === ERROR_MESSAGE && last.quota) return 'limit'
  if (last.type === ERROR_MESSAGE && last.retrying) return 'working'
  if (steps.some(s => s.status === WAITING)) return 'waiting'
  if (earlierCommandRunning || steps.some(s => ACTIVE.has(s.status))) return 'working'
  if (last.type === PLANNER_RESPONSE && !ENDED.has(last.status)) {
    // A reply that calls a tool is mid-turn. A closing reply still has work under way while a
    // command it sent to the background runs: its finish wakes the CLI, and agy's own footer counts
    // the task. Two cards read IDLE there on
    // 2026-12-03 while their agents' work ran on.
    return last.callsTool || waitsOnWork ? 'working' : 'idle'
  }
  if (last.type === ERROR_MESSAGE || ENDED.has(last.status)) return 'idle'
  return 'working'
}

function varint(b: Uint8Array, at: number): [number, number] {
  let value = 0
  let scale = 1
  for (let i = at; i < b.length && i < at + 10; i++) {
    value += (b[i] & 0x7f) * scale
    if (b[i] < 0x80) return [value, i + 1]
    scale *= 128
  }
  throw new Error('truncated varint')
}

/** The value of the first varint `field` in one protobuf message, or null. */
function intField(b: Uint8Array, field: number): number | null {
  let i = 0
  while (i < b.length) {
    const [key, next] = varint(b, i)
    i = next
    const wire = key % 8
    if (wire === 0) {
      const [value, after] = varint(b, i)
      if (Math.floor(key / 8) === field) return value
      i = after
    } else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else if (wire === 2) {
      const [len, start] = varint(b, i)
      i = start + len
    } else return null
  }
  return null
}

/** The bytes of the first length-delimited `field` in one protobuf message, or null. */
function lengthField(b: Uint8Array, field: number): Uint8Array | null {
  let i = 0
  while (i < b.length) {
    const [key, next] = varint(b, i)
    i = next
    const wire = key % 8
    if (wire === 0) i = varint(b, i)[1]
    else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else if (wire === 2) {
      const [len, start] = varint(b, i)
      if (start + len > b.length) return null
      if (Math.floor(key / 8) === field) return b.subarray(start, start + len)
      i = start + len
    } else return null
  }
  return null
}

/** Whether a PLANNER_RESPONSE payload goes on to call a tool: its response (field 20) holds tool
 *  calls (field 7). Of 6,659 replies across this host's agy logs on 2026-12-02, 6,036 were
 *  followed by a tool step and carried calls; none of the 623 that ended a turn did. */
export function replyCallsTool(payload: Uint8Array): boolean {
  try {
    const response = lengthField(payload, 20)
    return response !== null && lengthField(response, 7) !== null
  } catch {
    return false
  }
}

/** User-visible reply text from a closing Antigravity planner response (field 20 -> field 1, else 8).
 *  Field 3 holds internal reasoning/thinking and is never returned. */
export function replyPreviewText(payload: Uint8Array, max = 240): string | undefined {
  try {
    const response = lengthField(payload, 20)
    if (!response) return undefined
    const decoder = new TextDecoder('utf-8', { fatal: true })
    for (const target of [1, 8]) {
      const raw = lengthField(response, target)
      if (!raw || raw.length === 0) continue
      try {
        const text = decoder.decode(raw).replace(/\s+/g, ' ').trim()
        if (text) return text.length > max ? `${text.slice(0, max - 1)}…` : text
      } catch {
        continue
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Count of background shell commands launched inside this conversation without a matching finish event. */
function backgroundRunningCount(db: InstanceType<SqliteModule['DatabaseSync']>, conversation: string, commandProcess: boolean): number {
  if (!commandProcess) return 0
  const text = (b: unknown): string => (b instanceof Uint8Array ? new TextDecoder('latin1').decode(b) : '')
  const started = new Set(db.prepare(
    `SELECT idx FROM steps WHERE step_type = ${TOOL} AND instr(step_payload, CAST(? || idx AS BLOB)) > 0`
  ).all(`${conversation}/task-`).map(r => Number(r.idx)))
  for (const r of db.prepare(
    `SELECT step_payload AS p FROM steps WHERE step_type = ${SYSTEM_MESSAGE} AND instr(step_payload, CAST('Task id "' AS BLOB)) > 0`
  ).all()) for (const m of text(r.p).matchAll(TASK_DONE)) started.delete(Number(m[1]))
  return started.size
}

/** Whether a turn that closed with a reply still has a command it sent to the background running:
 *  a task with no finished message while agy has a process under it. A chat it messaged is not
 *  counted: nothing bounds a wait on a peer that never replies, and WORKING must not outlive the
 *  work (the lane directory reports that wait separately). */
function backgroundRunning(db: InstanceType<SqliteModule['DatabaseSync']>, conversation: string, commandProcess: boolean): boolean {
  return backgroundRunningCount(db, conversation, commandProcess) > 0
}

const META_TIME_FIELDS = new Set([1, 6, 7, 8, 32])

/**
 * Latest `google.protobuf.Timestamp` (ms epoch) carried by one `steps.metadata` protobuf blob,
 * checking fields 1 (created), 6 (viewable), 7 (generated), 8 (completed), and 32 (updated).
 * Returns null when the blob holds no valid timestamp.
 */
export function stepTimestampFromMetadata(blob: Uint8Array): number | null {
  try {
    let best: number | null = null
    let i = 0
    while (i < blob.length) {
      const [key, next] = varint(blob, i)
      i = next
      const wire = key % 8
      const field = Math.floor(key / 8)
      if (wire === 0) i = varint(blob, i)[1]
      else if (wire === 1) i += 8
      else if (wire === 5) i += 4
      else if (wire === 2) {
        const [len, start] = varint(blob, i)
        if (start + len > blob.length) return best
        if (META_TIME_FIELDS.has(field)) {
          const sub = blob.subarray(start, start + len)
          const secs = intField(sub, 1)
          const nanos = intField(sub, 2) ?? 0
          if (secs !== null && secs >= 1_500_000_000 && secs <= 4_000_000_000 && nanos >= 0 && nanos < 1_000_000_000) {
            const ms = Math.round(secs * 1000 + nanos / 1e6)
            if (best === null || ms > best) best = ms
          }
        }
        i = start + len
      } else return best
    }
    return best
  } catch {
    return null
  }
}

/** The model id of one `gen_metadata` row (field 3 → 28), when it is a plain model id. */
export function modelFromGenMetadata(blob: Uint8Array): string | null {
  try {
    const config = lengthField(blob, 3)
    const model = config && lengthField(config, 28)
    const id = model ? new TextDecoder('utf-8', { fatal: true }).decode(model) : ''
    return /^[a-z0-9][a-z0-9.-]{0,79}$/.test(id) ? id : null
  } catch {
    return null
  }
}

/** The prompt the newest generation read (field 1 → 4: uncached 2 + cached 5), or null. */
export function contextFromGenMetadata(blob: Uint8Array): number | null {
  try {
    const request = lengthField(blob, 1)
    const usage = request && lengthField(request, 4)
    if (!usage) return null
    const input = intField(usage, 2)
    if (input === null) return null
    return input + (intField(usage, 5) ?? 0)
  } catch {
    return null
  }
}

const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** `gemini-4-neon-xhigh` → `Neon 4 xhigh`: family and version as the other model chips write them. */
export function antigravityModelLabel(id: string): string {
  const parts = id.split('-')
  const effort = EFFORTS.includes(parts[parts.length - 1]) ? parts.pop() : undefined
  if (parts[0] === 'gemini' && parts.length > 1) parts.shift()
  const version = parts.filter(p => /^\d+(\.\d+)?$/.test(p)).join('.')
  const family = parts.filter(p => !/^\d+(\.\d+)?$/.test(p))
    .map(p => p[0].toUpperCase() + p.slice(1)).join(' ')
  return [family || 'Gemini', version, effort].filter(Boolean).join(' ')
}

/** The pane's process and its descendants, from the Linux process tree. */
async function processTree(root: number, limit = 64): Promise<number[]> {
  const seen: number[] = []
  const queue = [root]
  while (queue.length && seen.length < limit) {
    const pid = queue.shift()!
    seen.push(pid)
    try {
      for (const task of await readdir(`/proc/${pid}/task`)) {
        const children = await readFile(`/proc/${pid}/task/${task}/children`, 'utf8').catch(() => '')
        for (const child of children.split(/\s+/)) if (/^\d+$/.test(child)) queue.push(Number(child))
      }
    } catch { /* gone or unreadable */ }
  }
  return seen
}

/** Does the pane's `agy` have a child process (a command it started, still running)? */
export async function agyHasChild(panePid: number): Promise<boolean> {
  const children = async (pid: number): Promise<number[]> => {
    const out: number[] = []
    try {
      for (const task of await readdir(`/proc/${pid}/task`)) {
        const list = await readFile(`/proc/${pid}/task/${task}/children`, 'utf8').catch(() => '')
        for (const child of list.split(/\s+/)) if (/^\d+$/.test(child)) out.push(Number(child))
      }
    } catch { /* gone or unreadable */ }
    return out
  }
  for (const pid of await children(panePid)) {
    const comm = (await readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '')).trim()
    if (comm === 'agy' && (await children(pid)).length > 0) return true
  }
  return false
}

/** The conversation file the pane's agy holds a presence lock for. Exactly one, or null. */
export async function conversationForPane(panePid: number): Promise<string | null> {
  const found = new Set<string>()
  for (const pid of await processTree(panePid)) {
    let fds: string[]
    try { fds = await readdir(`/proc/${pid}/fd`) } catch { continue }
    for (const fd of fds) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')
      const match = PRESENCE.exec(target)
      if (match) found.add(join(dirname(dirname(target)), 'conversations', `${match[1]}.db`))
    }
  }
  return found.size === 1 ? [...found][0] : null
}

type SqliteModule = typeof import('node:sqlite')
let sqlite: Promise<SqliteModule | null> | undefined
function loadSqlite(): Promise<SqliteModule | null> {
  sqlite ??= import('node:sqlite').catch(() => null)
  return sqlite
}

/** Read one conversation file without writing to it. `commandProcess`: agy has a child process. */
export async function readConversation(path: string, commandProcess = false): Promise<Pick<AntigravityPane, 'turn' | 'turnUpdatedAt' | 'model' | 'modelLabel' | 'usedTokens' | 'windowTokens'>> {
  const mod = await loadSqlite()
  if (!mod) return {}
  let fileChangedMs: number | undefined
  try {
    fileChangedMs = Math.round((await stat(path)).mtimeMs)
    try {
      // Only a non-empty WAL holds uncheckpointed writes; a 0-byte -wal file is a SQLite read/checkpoint artifact.
      const wal = await stat(`${path}-wal`)
      if (wal.size > 0) fileChangedMs = Math.max(fileChangedMs, Math.round(wal.mtimeMs))
    } catch { /* no WAL */ }
  } catch {
    return {}
  }
  let db: InstanceType<SqliteModule['DatabaseSync']> | undefined
  try {
    db = new mod.DatabaseSync(path, { readOnly: true })
    const rows = db.prepare(
      `SELECT idx, step_type AS type, status,
         step_type = ${ERROR_MESSAGE} AND instr(step_payload, CAST('RESOURCE_EXHAUSTED' AS BLOB)) > 0 AS quota,
         step_type = ${ERROR_MESSAGE} AND instr(step_payload, CAST('API error (attempt ' AS BLOB)) > 0 AS retrying
       FROM steps
       WHERE idx >= COALESCE((SELECT MAX(idx) FROM steps WHERE step_type = ${USER_INPUT}), 0)
       ORDER BY idx`
    ).all()
    const steps: StepRow[] = rows.map(r => ({
      type: Number(r.type), status: Number(r.status), quota: Number(r.quota) === 1, retrying: Number(r.retrying) === 1
    }))
    // Only a trailing reply's payload is read: whether it calls a tool, and what it still waits on.
    const last = steps[steps.length - 1]
    const lastIdx = rows.length > 0 ? (rows[rows.length - 1].idx as number) : undefined
    let waits = false
    if (last && last.type === PLANNER_RESPONSE && !ENDED.has(last.status) && lastIdx !== undefined) {
      const payload = (db.prepare('SELECT step_payload AS p FROM steps WHERE idx = ?').get(lastIdx) as
        { p?: unknown } | undefined)?.p
      last.callsTool = payload instanceof Uint8Array && replyCallsTool(payload)
      if (!last.callsTool) waits = backgroundRunning(db, basename(path, '.db'), commandProcess)
    }
    let stepAtMs: number | null = null
    if (lastIdx !== undefined) {
      try {
        const meta = (db.prepare('SELECT metadata AS m FROM steps WHERE idx = ?').get(lastIdx) as
          { m?: unknown } | undefined)?.m
        if (meta instanceof Uint8Array) stepAtMs = stepTimestampFromMetadata(meta)
      } catch {
        // Older or minimal test tables without a `metadata` column fall back to file mtime.
      }
    }
    const earlier = db.prepare(
      `SELECT COUNT(*) AS n FROM steps
       WHERE idx < COALESCE((SELECT MAX(idx) FROM steps WHERE step_type = ${USER_INPUT}), 0)
         AND status IN (${[...ACTIVE].join(', ')})`
    ).get() as { n?: number | bigint } | undefined
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get() as
      { data?: Uint8Array } | undefined
    const data = row?.data instanceof Uint8Array ? row.data : null
    const model = data ? modelFromGenMetadata(data) : null
    const used = data ? contextFromGenMetadata(data) : null
    const window = geminiWindowFor(model)
    const turn = turnFromSteps(steps, commandProcess && Number(earlier?.n ?? 0) > 0, waits)
    const turnUpdatedAt = turn ? (stepAtMs ?? fileChangedMs) : undefined
    return {
      ...(turn ? { turn } : {}),
      ...(turnUpdatedAt !== undefined ? { turnUpdatedAt } : {}),
      ...(model ? { model, modelLabel: antigravityModelLabel(model) } : {}),
      ...(used !== null && window ? { usedTokens: used, windowTokens: window } : {})
    }
  } catch {
    return {}
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
}

export interface DetailedAntigravityConversation
  extends Pick<AntigravityPane, 'turn' | 'turnUpdatedAt' | 'model' | 'modelLabel' | 'usedTokens' | 'windowTokens'> {
  readable: boolean
  fingerprint?: string
  turnAnchorIdx?: number
  turnStartedAt?: number
  endReason?: 'normal' | 'interrupted' | 'limit' | 'error'
  backgroundShellCount: number
  lastReplyPreview?: string
}

/** Read one Antigravity SQLite conversation cleanly without writing to it, returning turn anchors,
 *  end classification, background shell count, and closing reply preview for canonical `NodeState`. */
export async function readConversationDetailed(
  path: string,
  commandProcess = false
): Promise<DetailedAntigravityConversation> {
  const mod = await loadSqlite()
  if (!mod) return { readable: false, backgroundShellCount: 0 }
  let fileChangedMs: number | undefined
  let fingerprint: string
  try {
    const base = await stat(path)
    fileChangedMs = Math.round(base.mtimeMs)
    let walSig = '0:0'
    try {
      const wal = await stat(`${path}-wal`)
      if (wal.size > 0) {
        fileChangedMs = Math.max(fileChangedMs, Math.round(wal.mtimeMs))
        walSig = `${wal.size}:${Math.round(wal.mtimeMs)}`
      }
    } catch { /* no WAL */ }
    fingerprint = `${base.ino}:${base.size}:${Math.round(base.mtimeMs)}:${walSig}`
  } catch {
    return { readable: false, backgroundShellCount: 0 }
  }
  let db: InstanceType<SqliteModule['DatabaseSync']> | undefined
  try {
    db = new mod.DatabaseSync(path, { readOnly: true })
    const rows = db.prepare(
      `SELECT idx, step_type AS type, status,
         step_type = ${ERROR_MESSAGE} AND instr(step_payload, CAST('RESOURCE_EXHAUSTED' AS BLOB)) > 0 AS quota,
         step_type = ${ERROR_MESSAGE} AND instr(step_payload, CAST('API error (attempt ' AS BLOB)) > 0 AS retrying
       FROM steps
       WHERE idx >= COALESCE((SELECT MAX(idx) FROM steps WHERE step_type = ${USER_INPUT}), 0)
       ORDER BY idx`
    ).all()
    const steps: StepRow[] = rows.map(r => ({
      type: Number(r.type), status: Number(r.status), quota: Number(r.quota) === 1, retrying: Number(r.retrying) === 1
    }))
    const first = rows.length > 0 ? rows[0] : undefined
    const turnAnchorIdx = first && Number(first.type) === USER_INPUT ? Number(first.idx) : undefined
    const last = steps[steps.length - 1]
    const lastIdx = rows.length > 0 ? Number(rows[rows.length - 1].idx) : undefined
    let bgCount = 0
    let lastReplyPreview: string | undefined
    if (last && last.type === PLANNER_RESPONSE && !ENDED.has(last.status) && lastIdx !== undefined) {
      const payload = (db.prepare('SELECT step_payload AS p FROM steps WHERE idx = ?').get(lastIdx) as
        { p?: unknown } | undefined)?.p
      last.callsTool = payload instanceof Uint8Array && replyCallsTool(payload)
      if (!last.callsTool) {
        bgCount = backgroundRunningCount(db, basename(path, '.db'), commandProcess)
        if (payload instanceof Uint8Array) lastReplyPreview = replyPreviewText(payload)
      }
    }
    const readStepMs = (idx: number | undefined): number | null => {
      if (idx === undefined) return null
      try {
        const meta = (db!.prepare('SELECT metadata AS m FROM steps WHERE idx = ?').get(idx) as
          { m?: unknown } | undefined)?.m
        return meta instanceof Uint8Array ? stepTimestampFromMetadata(meta) : null
      } catch {
        return null
      }
    }
    const turnStartedAt = readStepMs(turnAnchorIdx) ?? undefined
    const stepAtMs = readStepMs(lastIdx)
    const earlier = db.prepare(
      `SELECT COUNT(*) AS n FROM steps
       WHERE idx < COALESCE((SELECT MAX(idx) FROM steps WHERE step_type = ${USER_INPUT}), 0)
         AND status IN (${[...ACTIVE].join(', ')})`
    ).get() as { n?: number | bigint } | undefined
    const earlierCount = commandProcess ? Number(earlier?.n ?? 0) : 0
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get() as
      { data?: Uint8Array } | undefined
    const data = row?.data instanceof Uint8Array ? row.data : null
    const model = data ? modelFromGenMetadata(data) : null
    const used = data ? contextFromGenMetadata(data) : null
    const window = geminiWindowFor(model)
    const rawTurn = turnFromSteps(steps, earlierCount > 0, false)
    const turnUpdatedAt = rawTurn ? (stepAtMs ?? fileChangedMs) : undefined
    let endReason: DetailedAntigravityConversation['endReason']
    if (rawTurn === 'limit') endReason = 'limit'
    else if (rawTurn === 'idle' && last) {
      if (last.type === ERROR_MESSAGE || last.status === 7) endReason = 'error'
      else if (last.status === 6 || last.status === 12) endReason = 'interrupted'
      else endReason = 'normal'
    }
    return {
      readable: true,
      fingerprint,
      ...(turnAnchorIdx !== undefined ? { turnAnchorIdx } : {}),
      ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
      ...(rawTurn ? { turn: rawTurn } : {}),
      ...(endReason ? { endReason } : {}),
      ...(turnUpdatedAt !== undefined ? { turnUpdatedAt } : {}),
      ...(model ? { model, modelLabel: antigravityModelLabel(model) } : {}),
      ...(used !== null && window ? { usedTokens: used, windowTokens: window } : {}),
      backgroundShellCount: bgCount,
      ...(lastReplyPreview ? { lastReplyPreview } : {})
    }
  } catch {
    return { readable: false, backgroundShellCount: 0 }
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
}

/** Whether a specific `agy` PID directly owns at least one running child process. */
export async function pidHasChild(pid: number): Promise<boolean> {
  try {
    for (const task of await readdir(`/proc/${pid}/task`)) {
      const list = await readFile(`/proc/${pid}/task/${task}/children`, 'utf8').catch(() => '')
      if (list.trim().length > 0) return true
    }
  } catch { /* gone or unreadable */ }
  return false
}

/** Everything a card can prove about one foreground agy pane. */
export async function describeAntigravityPane(nodeId: string, panePid: number): Promise<AntigravityPane> {
  const path = Number.isSafeInteger(panePid) && panePid > 1 ? await conversationForPane(panePid) : null
  if (!path) return { nodeId }
  return { nodeId, conversationId: basename(path, '.db'), ...(await readConversation(path, await agyHasChild(panePid))) }
}
