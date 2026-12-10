import { open, readdir, readFile, readlink, stat } from 'node:fs/promises'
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

/** Direct child PIDs of `pid` read from Linux `/proc/<pid>/task/<tid>/children`. */
export async function readDirectChildren(pid: number): Promise<number[]> {
  const out: number[] = []
  try {
    for (const task of await readdir(`/proc/${pid}/task`)) {
      const children = await readFile(`/proc/${pid}/task/${task}/children`, 'utf8').catch(() => '')
      for (const child of children.split(/\s+/)) if (/^\d+$/.test(child)) out.push(Number(child))
    }
  } catch { /* gone or unreadable */ }
  return out
}

/** The pane's process and its descendants, from the Linux process tree. */
async function processTree(root: number, limit = 64): Promise<number[]> {
  const seen: number[] = []
  const queue = [root]
  while (queue.length && seen.length < limit) {
    const pid = queue.shift()!
    seen.push(pid)
    queue.push(...(await readDirectChildren(pid)))
  }
  return seen
}

/** Does the pane's `agy` have a child process (a command it started, still running)? */
export async function agyHasChild(panePid: number): Promise<boolean> {
  for (const pid of await readDirectChildren(panePid)) {
    const comm = (await readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '')).trim()
    if (comm === 'agy' && (await readDirectChildren(pid)).length > 0) return true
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

const RESETS_IN_RE = /Resets in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?/i
const PRINTABLE_ERROR_RE = /[A-Z][A-Z0-9_ ]{2,}(?:\([^)]*\))?:\s*[^\x00-\x1f]{4,200}/
const MAX_CONVERSATION_CACHE = 64
const conversationCache = new Map<string, { key: string; detail: DetailedAntigravityConversation }>()

async function readWalHeaderHex(walPath: string): Promise<string> {
  let handle
  try {
    handle = await open(walPath, 'r')
    const buf = Buffer.alloc(32)
    const { bytesRead } = await handle.read(buf, 0, 32, 0)
    return buf.subarray(0, bytesRead).toString('hex')
  } catch {
    return ''
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** Drop cached SQLite conversation reads for DB files no longer attached to any active pane. */
export function pruneAntigravityCache(activePaths: ReadonlySet<string>): void {
  for (const key of conversationCache.keys()) if (!activePaths.has(key)) conversationCache.delete(key)
}

function parseResetsAt(payload: Uint8Array, baseMs: number | null): number | undefined {
  if (baseMs === null) return undefined
  const m = RESETS_IN_RE.exec(new TextDecoder('latin1').decode(payload))
  if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) return undefined
  const secs = Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0)
  return secs > 0 ? baseMs + secs * 1000 : undefined
}

function parseErrorReason(payload: Uint8Array): string | undefined {
  const m = PRINTABLE_ERROR_RE.exec(new TextDecoder('latin1').decode(payload))
  if (!m) return undefined
  const clean = m[0].replace(/\s+/g, ' ').trim()
  return clean.length > 200 ? `${clean.slice(0, 199)}…` : clean
}

export interface DetailedAntigravityConversation
  extends Pick<AntigravityPane, 'turn' | 'turnUpdatedAt' | 'model' | 'modelLabel' | 'usedTokens' | 'windowTokens'> {
  readable: boolean
  fingerprint?: string
  turnAnchorIdx?: number
  turnStartedAt?: number
  endReason?: 'normal' | 'interrupted' | 'limit' | 'error'
  resetsAt?: number
  errorReason?: string
  backgroundShellCount: number
  lastReplyPreview?: string
}

/** Read one conversation file without writing to it. `commandProcess`: agy has a child process. */
export async function readConversation(
  path: string,
  commandProcess = false
): Promise<Pick<AntigravityPane, 'turn' | 'turnUpdatedAt' | 'model' | 'modelLabel' | 'usedTokens' | 'windowTokens'>> {
  const d = await readConversationDetailed(path, commandProcess)
  if (!d.readable) return {}
  const turn = d.turn === 'idle' && d.backgroundShellCount > 0 ? 'working' : d.turn
  return {
    ...(turn ? { turn } : {}),
    ...(d.turnUpdatedAt !== undefined ? { turnUpdatedAt: d.turnUpdatedAt } : {}),
    ...(d.model ? { model: d.model, modelLabel: d.modelLabel } : {}),
    ...(d.usedTokens !== undefined && d.windowTokens !== undefined ? { usedTokens: d.usedTokens, windowTokens: d.windowTokens } : {})
  }
}

/** Stat-cached read-only SQLite reader returning turn anchors, end classification, reset clock,
 *  background shell count, and closing reply preview for canonical `NodeState`. */
export async function readConversationDetailed(
  path: string,
  commandProcess = false
): Promise<DetailedAntigravityConversation> {
  const mod = await loadSqlite()
  if (!mod) return { readable: false, backgroundShellCount: 0 }
  let fileChangedMs: number
  let fingerprint: string
  try {
    const base = await stat(path, { bigint: true })
    fileChangedMs = Number(base.mtimeNs / 1_000_000n)
    let walSig = '0:0:0:'
    try {
      // Only a non-empty WAL holds uncheckpointed writes; a 0-byte -wal file is a read/checkpoint artifact.
      const walPath = `${path}-wal`
      const wal = await stat(walPath, { bigint: true })
      if (wal.size > 0n) {
        fileChangedMs = Math.max(fileChangedMs, Number(wal.mtimeNs / 1_000_000n))
        walSig = `${wal.ino}:${wal.size}:${wal.mtimeNs}:${await readWalHeaderHex(walPath)}`
      }
    } catch { /* no WAL */ }
    fingerprint = `${base.ino}:${base.size}:${base.mtimeNs}:${walSig}`
  } catch {
    conversationCache.delete(path)
    return { readable: false, backgroundShellCount: 0 }
  }
  const cacheKey = `${fingerprint}:${commandProcess ? 1 : 0}`
  const cached = conversationCache.get(path)
  if (cached && cached.key === cacheKey) return cached.detail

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
    const first = rows[0]
    const turnAnchorIdx = first && Number(first.type) === USER_INPUT ? Number(first.idx) : undefined
    const last = steps[steps.length - 1]
    const lastIdx = rows.length > 0 ? Number(rows[rows.length - 1].idx) : undefined
    const readPayload = (idx: number | undefined): Uint8Array | undefined => {
      if (idx === undefined) return undefined
      const p = (db!.prepare('SELECT step_payload AS p FROM steps WHERE idx = ?').get(idx) as { p?: unknown } | undefined)?.p
      return p instanceof Uint8Array ? p : undefined
    }
    const readStepMs = (idx: number | undefined): number | null => {
      if (idx === undefined) return null
      try {
        const m = (db!.prepare('SELECT metadata AS m FROM steps WHERE idx = ?').get(idx) as { m?: unknown } | undefined)?.m
        return m instanceof Uint8Array ? stepTimestampFromMetadata(m) : null
      } catch {
        return null
      }
    }
    let bgCount = 0
    let lastReplyPreview: string | undefined
    let closedReply = false
    const hasWaiting = steps.some(s => s.status === WAITING)
    if (last && last.type === PLANNER_RESPONSE && !ENDED.has(last.status) && lastIdx !== undefined) {
      const payload = readPayload(lastIdx)
      last.callsTool = payload !== undefined && replyCallsTool(payload)
      if (!last.callsTool && last.status === 3 && !hasWaiting) {
        closedReply = true
        bgCount = backgroundRunningCount(db, basename(path, '.db'), commandProcess)
        if (payload) lastReplyPreview = replyPreviewText(payload)
      }
    }
    const earlier = db.prepare(
      `SELECT COUNT(*) AS n FROM steps
       WHERE idx < COALESCE((SELECT MAX(idx) FROM steps WHERE step_type = ${USER_INPUT}), 0)
         AND step_type = ${TOOL}
         AND status IN (${[...ACTIVE].join(', ')})`
    ).get() as { n?: number | bigint } | undefined
    const earlierActive = commandProcess ? Number(earlier?.n ?? 0) : 0
    // A finished non-tool closing reply ends the turn when an earlier backgrounded command tool
    // row (WaitMsBeforeAsync) stays ACTIVE with a live child under agy; expose it via backgroundShellCount.
    const inTurnActive =
      closedReply && commandProcess
        ? steps.slice(0, -1).filter(s => s.type === TOOL && ACTIVE.has(s.status)).length
        : 0
    if (closedReply && commandProcess) {
      bgCount = Math.max(bgCount, earlierActive + inTurnActive)
    }
    const turnSteps = closedReply
      ? steps.map((s, idx) => (idx < steps.length - 1 && s.type === TOOL && ACTIVE.has(s.status) ? { ...s, status: 3 } : s))
      : steps
    const rawTurn = turnFromSteps(turnSteps, !closedReply && earlierActive > 0, false)
    const turnStartedAt = readStepMs(turnAnchorIdx) ?? undefined
    const stepAtMs = readStepMs(lastIdx)
    const turnUpdatedAt = rawTurn ? (stepAtMs ?? fileChangedMs) : undefined
    let endReason: DetailedAntigravityConversation['endReason']
    let resetsAt: number | undefined
    let errorReason: string | undefined
    if (rawTurn === 'limit') {
      endReason = 'limit'
      const payload = readPayload(lastIdx)
      if (payload) {
        resetsAt = parseResetsAt(payload, stepAtMs)
        errorReason = parseErrorReason(payload)
      }
    } else if (rawTurn === 'idle' && last) {
      if (last.type === ERROR_MESSAGE || last.status === 7) {
        endReason = 'error'
        const payload = readPayload(lastIdx)
        if (payload) errorReason = parseErrorReason(payload)
      } else if (last.status === 6 || last.status === 12) {
        endReason = 'interrupted'
      } else {
        endReason = 'normal'
      }
    }
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get() as { data?: Uint8Array } | undefined
    const data = row?.data instanceof Uint8Array ? row.data : null
    const model = data ? modelFromGenMetadata(data) : null
    const used = data ? contextFromGenMetadata(data) : null
    const window = geminiWindowFor(model)
    const detail: DetailedAntigravityConversation = {
      readable: true,
      fingerprint,
      ...(turnAnchorIdx !== undefined ? { turnAnchorIdx } : {}),
      ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
      ...(rawTurn ? { turn: rawTurn } : {}),
      ...(endReason ? { endReason } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(errorReason ? { errorReason } : {}),
      ...(turnUpdatedAt !== undefined ? { turnUpdatedAt } : {}),
      ...(model ? { model, modelLabel: antigravityModelLabel(model) } : {}),
      ...(used !== null && window ? { usedTokens: used, windowTokens: window } : {}),
      backgroundShellCount: bgCount,
      ...(lastReplyPreview ? { lastReplyPreview } : {})
    }
    conversationCache.set(path, { key: cacheKey, detail })
    if (conversationCache.size > MAX_CONVERSATION_CACHE) {
      const oldest = conversationCache.keys().next().value
      if (oldest !== undefined) conversationCache.delete(oldest)
    }
    return detail
  } catch {
    return { readable: false, backgroundShellCount: 0 }
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
}

/** Everything a card can prove about one foreground agy pane. */
export async function describeAntigravityPane(nodeId: string, panePid: number): Promise<AntigravityPane> {
  const path = Number.isSafeInteger(panePid) && panePid > 1 ? await conversationForPane(panePid) : null
  if (!path) return { nodeId }
  return { nodeId, conversationId: basename(path, '.db'), ...(await readConversation(path, await agyHasChild(panePid))) }
}
