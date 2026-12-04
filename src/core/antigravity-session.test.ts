import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { agyHasChild, antigravityModelLabel, modelFromGenMetadata, readConversation, replyCallsTool, stepTimestampFromMetadata, turnFromSteps } from './antigravity-session'

// A gen_metadata row the way agy 1.5.21 writes it: field 3 is the request config and its field 28
// the model id. Field 1 (the chat) comes first, as in the real rows.
// Field 1 → 4 holds the request's token counts: 2 = uncached input (2899), 5 = cached (424503),
// as row 46 of a real 190-step conversation recorded them.
function genMetadata(model: string): Uint8Array {
  const id = new TextEncoder().encode(model)
  const config = Uint8Array.from([0x08, 0xff, 0x0b, 0xe2, 0x01, id.length, ...id])
  const usage = Uint8Array.from([0x08, 0xff, 0x0b, 0x10, 0xd3, 0x16, 0x18, 0xf7, 0x05, 0x28, 0xb7, 0xf4, 0x19])
  const request = Uint8Array.from([0x18, 0x01, 0x22, usage.length, ...usage])
  return Uint8Array.from([0x0a, request.length, ...request, 0x1a, config.length, ...config])
}

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))) })

async function conversation(steps: Array<[number, number, (string | Uint8Array)?]>, model?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nt-agy-'))
  dirs.push(dir)
  const path = join(dir, 'conversation.db')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob)')
  db.exec('CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0)')
  steps.forEach(([type, status, payload], idx) => db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
    .run(idx, type, status, payload === undefined ? null : payload instanceof Uint8Array ? payload
      : Uint8Array.from([0x0a, 0x00, ...new TextEncoder().encode(payload)])))
  if (model) db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(genMetadata(model))
  db.close()
  return path
}

it('reads a finished turn as idle and names the model from the newest generation', async () => {
  // An earlier turn left a command RUNNING; only steps since the newest user input count.
  const path = await conversation([[14, 3], [21, 2], [14, 3], [15, 3], [132, 3], [15, 3]], 'gemini-4-neon-xhigh')
  expect(await readConversation(path)).toEqual({
    turn: 'idle',
    turnUpdatedAt: expect.any(Number),
    model: 'gemini-4-neon-xhigh',
    modelLabel: 'Neon 4 xhigh',
    usedTokens: 2899 + 424503,
    windowTokens: 1_048_576
  })
})

function encodeVarint(value: number): number[] {
  const out: number[] = []
  let n = value
  while (true) {
    const byte = n & 0x7f
    n = Math.floor(n / 128)
    out.push(n > 0 ? byte | 0x80 : byte)
    if (n === 0) return out
  }
}

function encodeTimestampField(fieldNum: number, secs: number, nanos = 0): Uint8Array {
  const inner = [0x08, ...encodeVarint(secs), ...(nanos ? [0x10, ...encodeVarint(nanos)] : [])]
  return Uint8Array.from([...encodeVarint(fieldNum * 8 + 2), ...encodeVarint(inner.length), ...inner])
}

it('reads step metadata timestamps over file mtimes and ignores empty 0-byte WAL files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nt-agy-ts-'))
  dirs.push(dir)
  const path = join(dir, 'conversation.db')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob)')
  db.exec('CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0)')
  const createdSec = 1_796_350_000
  const completedSec = 1_796_350_045
  const createdField = encodeTimestampField(1, createdSec)
  const completedField = encodeTimestampField(8, completedSec, 250_000_000)
  const metaBlob = Uint8Array.from([...createdField, ...completedField])
  expect(stepTimestampFromMetadata(metaBlob)).toBe(completedSec * 1000 + 250)
  expect(stepTimestampFromMetadata(Uint8Array.from([0x08, 0x01]))).toBeNull()
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (0, 14, 3, NULL, NULL)').run()
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (1, 15, 3, ?, NULL)').run(metaBlob)
  db.close()

  // Even when .db and a non-empty .db-wal have newer mtimes, the step's own metadata timestamp wins.
  await writeFile(`${path}-wal`, Buffer.from('wal-bytes'))
  const nowSec = Math.floor(Date.now() / 1000)
  await utimes(path, nowSec, nowSec)
  await utimes(`${path}-wal`, nowSec, nowSec)
  const fromMeta = await readConversation(path)
  expect(fromMeta.turn).toBe('idle')
  expect(fromMeta.turnUpdatedAt).toBe(completedSec * 1000 + 250)

  // Fallback without metadata: a 0-byte -wal file is ignored, while a non-empty -wal file updates mtime.
  const fallback = await conversation([[14, 3], [15, 3]])
  const oldSec = 1_796_300_000
  const recentSec = 1_796_300_500
  await utimes(fallback, oldSec, oldSec)
  await writeFile(`${fallback}-wal`, Buffer.alloc(0))
  await utimes(`${fallback}-wal`, recentSec, recentSec)
  expect((await readConversation(fallback)).turnUpdatedAt).toBe(oldSec * 1000)
  await writeFile(`${fallback}-wal`, Buffer.from('wal-frame'))
  await utimes(`${fallback}-wal`, recentSec, recentSec)
  expect((await readConversation(fallback)).turnUpdatedAt).toBe(recentSec * 1000)
})

it('keeps a turn working while a step runs, including a background command after the reply', () => {
  expect(turnFromSteps([{ type: 14, status: 3 }, { type: 132, status: 2 }, { type: 15, status: 3 }])).toBe('working')
  expect(turnFromSteps([{ type: 14, status: 3 }, { type: 15, status: 8 }])).toBe('working')
  // A finished tool call with no closing reply yet: the model is writing its next step.
  expect(turnFromSteps([{ type: 14, status: 3 }, { type: 132, status: 3 }])).toBe('working')
  expect(turnFromSteps([{ type: 14, status: 3 }])).toBe('working')
  expect(turnFromSteps([{ type: 14, status: 3 }, { type: 132, status: 9 }])).toBe('waiting')
  expect(turnFromSteps([{ type: 14, status: 3 }, { type: 132, status: 6 }])).toBe('idle')
  expect(turnFromSteps([])).toBeNull()
})

// neonmegasesh on 2026-12-02 (steps 1242-1260 of its conversation, types and statuses as stored): the
// agent started a merge script in the background, the user typed twice, and the agent answered that it
// was waiting on that task. agy's footer said `1 task(s)`; the card said IDLE.
const WAITING_ON_TASK: Array<[number, number]> = [[14, 3], [132, 2], [15, 3], [14, 3], [15, 3], [132, 3], [15, 3], [101, 3], [15, 3]]

it('keeps a turn working while a command started before the newest message still runs under agy', async () => {
  const path = await conversation(WAITING_ON_TASK, 'gemini-4-neon-xhigh')
  expect((await readConversation(path, true)).turn).toBe('working')
  // The same RUNNING row with nothing under agy: a CLI that exited mid-command left it behind.
  expect((await readConversation(path, false)).turn).toBe('idle')
})

it.skipIf(!existsSync('/proc/self/task'))('sees a command process under the pane’s agy, and none when agy runs nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nt-agy-proc-'))
  dirs.push(dir)
  await symlink('/bin/sh', join(dir, 'agy'))
  const pane = (script: string) => spawn('/bin/sh', ['-c', `"${join(dir, 'agy')}" -c '${script}'; :`], { stdio: ['pipe', 'ignore', 'ignore'], detached: true })
  const settle = () => new Promise(r => setTimeout(r, 300))
  const busy = pane('sleep 30; :')
  const quiet = pane('read x')
  try {
    await settle()
    expect(await agyHasChild(busy.pid!)).toBe(true)
    expect(await agyHasChild(quiet.pid!)).toBe(false)
  } finally {
    // Each pane is its own process group: end the shell, agy and the sleep together.
    for (const p of [busy, quiet]) { try { process.kill(-p.pid!, 'SIGKILL') } catch { /* already gone */ } }
  }
})

// How neongrindapproval's conversation ended on 2026-12-01: the usage limit refused the next step,
// a background command then finished (SYSTEM_MESSAGE 101), the CLI tried again and was refused
// again. Every step is DONE, so this read as a finished tool call: WORKING for hours.
const QUOTA = 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h8m20s.'

it('reads a turn the usage limit stopped as limit, and any other trailing error as over', async () => {
  const stopped = await conversation([[14, 3], [15, 3], [132, 3], [17, 3, QUOTA], [101, 3, 'Task finished'], [17, 3, QUOTA]])
  expect((await readConversation(stopped)).turn).toBe('limit')
  // The limit outranks a command a background task left running: the model cannot take its next step.
  expect(turnFromSteps([{ type: 14, status: 3 }, { type: 21, status: 2 }, { type: 17, status: 3, quota: true }])).toBe('limit')
  const failed = await conversation([[14, 3], [132, 3], [17, 3, 'INTERNAL (code 500): stream reset']])
  expect((await readConversation(failed)).turn).toBe('idle')
})

it('reads the CLI waking after a limit as working again', async () => {
  // A background command finished after the refusal: the CLI is asking the model again.
  expect((await readConversation(await conversation([[14, 3], [17, 3, QUOTA], [101, 3, 'Task finished']]))).turn).toBe('working')
  // It answered: the turn is over, not limited.
  expect((await readConversation(await conversation([[14, 3], [17, 3, QUOTA], [101, 3, 'Task finished'], [15, 3]]))).turn).toBe('idle')
})

it('reports nothing it cannot read', async () => {
  expect(await readConversation(join(tmpdir(), 'nt-agy-missing', 'none.db'))).toEqual({})
  expect(modelFromGenMetadata(Uint8Array.from([0x1a, 0x05, 0x01]))).toBeNull()
  expect(antigravityModelLabel('gemini-3.5-flash')).toBe('Flash 3.5')
})

// 2026-12-03: an Antigravity card read IDLE while its agent's work ran on. The turn had closed with a reply ("Waiting for both to finish.") after sending commands
// to the background; agy's footer said `2 task(s)`. In the two cards reported, 5 turns closed that way
// and were woken by a "Task id … finished" message, not by anyone typing.
it('keeps a closed turn working while a command it sent to the background has not finished', async () => {
  // Step 1 sent its command to the background as task 1; the reply closed the turn.
  const steps: Array<[number, number, string?]> = [[14, 3], [132, 3, 'run_command conversation/task-1 sent to background'], [15, 3, 'Waiting for it to finish.']]
  const sent = await conversation(steps)
  expect((await readConversation(sent, true)).turn).toBe('working')
  // Nothing runs under agy: a command row it left behind proves nothing.
  expect((await readConversation(sent, false)).turn).toBe('idle')
  // The task's finished message arrived, and the reply after it closed the turn.
  const done = await conversation([...steps, [101, 3, 'Task id "00000000-0000-0000-0000-000000000000/task-1" finished'], [15, 3, 'It passed.']])
  expect((await readConversation(done, true)).turn).toBe('idle')
  // A canceled task is over too.
  const canceled = await conversation([...steps, [101, 3, 'Task id "00000000-0000-0000-0000-000000000000/task-1" was canceled with reason: user'], [15, 3, 'Stopped it.']])
  expect((await readConversation(canceled, true)).turn).toBe('idle')
})

it('does not keep a closed turn working on a chat it messaged: nothing bounds that wait', async () => {
  const peer = '11111111-2222-3333-4444-555555555555'
  const asked: Array<[number, number, string?]> = [[14, 3], [132, 3, `send_message {"Recipient":"${peer}"}`], [15, 3, 'Asked the worker.']]
  expect((await readConversation(await conversation(asked), true)).turn).toBe('idle')
})

it('reads a reply that calls a tool as mid-turn', async () => {
  // field 20 (the response) holding field 7 (a tool call), as agy writes a reply that is followed by its tool step
  const call = Uint8Array.from([0x0a, 0x03, 0x72, 0x75, 0x6e])
  const response = Uint8Array.from([0x3a, call.length, ...call])
  const reply = Uint8Array.from([0xa2, 0x01, response.length, ...response])
  expect(replyCallsTool(reply)).toBe(true)
  expect(replyCallsTool(Uint8Array.from([0x0a, 0x00]))).toBe(false)
  expect((await readConversation(await conversation([[14, 3], [15, 3, reply]]))).turn).toBe('working')
})

// F-0260: agy retries a failed model call with numbered errors, then writes the provider's own error.
it('reads a numbered retry as working and the give-up after it as over', async () => {
  const attempt = 'API error (attempt 2): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-xhigh'
  expect((await readConversation(await conversation([[14, 3], [132, 3], [17, 3, attempt]]))).turn).toBe('working')
  const gaveUp = 'UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-xhigh on the server HTTP 503 Service Unavailable'
  expect((await readConversation(await conversation([[14, 3], [17, 3, attempt], [17, 3, gaveUp]]))).turn).toBe('idle')
})

