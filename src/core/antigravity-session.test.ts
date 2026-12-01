import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { antigravityModelLabel, modelFromGenMetadata, readConversation, turnFromSteps } from './antigravity-session'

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

async function conversation(steps: Array<[number, number]>, model?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nt-agy-'))
  dirs.push(dir)
  const path = join(dir, 'conversation.db')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob)')
  db.exec('CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0)')
  steps.forEach(([type, status], idx) => db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(idx, type, status))
  if (model) db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(genMetadata(model))
  db.close()
  return path
}

it('reads a finished turn as idle and names the model from the newest generation', async () => {
  // An earlier turn left a command RUNNING; only steps since the newest user input count.
  const path = await conversation([[14, 3], [21, 2], [14, 3], [15, 3], [132, 3], [15, 3]], 'gemini-4-neon-xhigh')
  expect(await readConversation(path)).toEqual({ turn: 'idle', model: 'gemini-4-neon-xhigh', modelLabel: 'Neon 4 xhigh',
    usedTokens: 2899 + 424503, windowTokens: 1_048_576 })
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

it('reports nothing it cannot read', async () => {
  expect(await readConversation(join(tmpdir(), 'nt-agy-missing', 'none.db'))).toEqual({})
  expect(modelFromGenMetadata(Uint8Array.from([0x1a, 0x05, 0x01]))).toBeNull()
  expect(antigravityModelLabel('gemini-3.5-flash')).toBe('Flash 3.5')
})
