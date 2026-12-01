import { readdir, readFile, readlink } from 'node:fs/promises'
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
//     descriptors embedded in agy 1.5.21 (USER_INPUT=14, PLANNER_RESPONSE=15; PENDING=1,
//     RUNNING=2, DONE=3, CANCELED=6, ERROR=7, GENERATING=8, WAITING=9, QUEUED=11,
//     INTERRUPTED=12). Each `gen_metadata` row records the model id of one generation in field
//     3 → 28 (for example `gemini-4-neon-xhigh`) and the request's token counts in field 1 → 4:
//     2 = uncached input and 5 = cached input. Matched against `agy -p --output-format json`
//     on 2026-12-01: a one-turn conversation's row held 2=17561, 3=1453 (output), 9=1386
//     (thinking), exactly the CLI's reported input/output/thinking; the next turn's 2=19203 was
//     the first prompt plus its reply. In long conversations most of the prompt moves to 5, so
//     2 + 5 is the prompt the model last read: the context in use. agy states no window, so the
//     Gemini family rule in model-window.ts supplies it (1,048,576 for Neon).
// Anything unreadable yields no turn and no model, and the card falls back to the plain
// foreground fact. Nothing here writes to Antigravity's files.

const USER_INPUT = 14
const PLANNER_RESPONSE = 15
const ACTIVE = new Set([1, 2, 8, 11])
const WAITING = 9
const ENDED = new Set([6, 7, 12])
const PRESENCE = /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/

export interface StepRow { type: number; status: number }

/**
 * The current turn from the steps since the newest user input, oldest first. A background command
 * the agent left running keeps the turn `working`, as agy's own footer does. A turn whose
 * last step is a finished tool call, not the closing planner response, is still `working`: the
 * model is writing its next step.
 */
export function turnFromSteps(steps: readonly StepRow[]): AntigravityTurn | null {
  if (steps.length === 0) return null
  if (steps.some(s => s.status === WAITING)) return 'waiting'
  if (steps.some(s => ACTIVE.has(s.status))) return 'working'
  const last = steps[steps.length - 1]
  if (last.type === PLANNER_RESPONSE || ENDED.has(last.status)) return 'idle'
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

/** Read one conversation file without writing to it. */
export async function readConversation(path: string): Promise<Pick<AntigravityPane, 'turn' | 'model' | 'modelLabel' | 'usedTokens' | 'windowTokens'>> {
  const mod = await loadSqlite()
  if (!mod) return {}
  let db: InstanceType<SqliteModule['DatabaseSync']> | undefined
  try {
    db = new mod.DatabaseSync(path, { readOnly: true })
    const steps = db.prepare(
      `SELECT step_type AS type, status FROM steps
       WHERE idx >= COALESCE((SELECT MAX(idx) FROM steps WHERE step_type = ${USER_INPUT}), 0)
       ORDER BY idx`
    ).all() as unknown as StepRow[]
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get() as
      { data?: Uint8Array } | undefined
    const data = row?.data instanceof Uint8Array ? row.data : null
    const model = data ? modelFromGenMetadata(data) : null
    const used = data ? contextFromGenMetadata(data) : null
    const window = geminiWindowFor(model)
    const turn = turnFromSteps(steps)
    return {
      ...(turn ? { turn } : {}),
      ...(model ? { model, modelLabel: antigravityModelLabel(model) } : {}),
      ...(used !== null && window ? { usedTokens: used, windowTokens: window } : {})
    }
  } catch {
    return {}
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
}

/** Everything a card can prove about one foreground agy pane. */
export async function describeAntigravityPane(nodeId: string, panePid: number): Promise<AntigravityPane> {
  const path = Number.isSafeInteger(panePid) && panePid > 1 ? await conversationForPane(panePid) : null
  if (!path) return { nodeId }
  return { nodeId, conversationId: basename(path, '.db'), ...(await readConversation(path)) }
}
