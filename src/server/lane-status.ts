import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { LaneStatus, LaneStatusRow } from '../shared/external-task-board'
import { isSafeNodeId } from '../shared/safe-id'

const MAX_BYTES = 2 * 1024 * 1024
const MAX_ROWS = 500
const MAX_TEXT = 300
const MAX_ASKS = 5

/** Cut to the limit without leaving half of a surrogate pair behind. */
function clip(text: string): string {
  const cut = text.slice(0, MAX_TEXT)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

function pickText<K extends string>(value: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, string>> {
  const result: Partial<Record<K, string>> = {}
  for (const key of keys) {
    const field = value[key]
    if (typeof field === 'string') result[key] = clip(field)
  }
  return result
}

// Only what the board draws leaves the host's file: the browser never receives the rest.
function laneRow(row: Record<string, unknown>, node: string): LaneStatusRow {
  const state = row.state
  const result: LaneStatusRow = {
    node,
    state: state === 'working' || state === 'waiting' || state === 'parked' || state === 'done' ? state : 'idle',
    ...pickText(row, ['reason', 'waiting_on', 'model', 'area', 'next', 'seen_at', 'reply_summary', 'reply_quote', 'turn_ended_at'])
  }
  if (typeof row.needs_person === 'boolean') result.needs_person = row.needs_person
  if (row.urgent === true) result.urgent = true
  if (typeof row.person_prompt === 'boolean') result.person_prompt = row.person_prompt
  if (
    (typeof row.parent === 'string' && row.parent.trim().length > 0) ||
    (typeof row.opened_by === 'string' && row.opened_by.trim().length > 0)
  ) {
    result.agent_opened = true
  }
  if (typeof row.unseen === 'boolean') result.unseen = row.unseen
  if (typeof row.unseen_pinned === 'boolean') result.unseen_pinned = row.unseen_pinned
  if (Array.isArray(row.asks)) {
    const asks: NonNullable<LaneStatusRow['asks']> = []
    for (const value of row.asks) {
      const ask = record(value)
      const fields = ask ? pickText(ask, ['key', 'owner', 'question', 'via']) : {}
      // An ask an earlier session filed is not this lane's wait, and the board never shows it.
      if (fields.via === 'earlier') continue
      if (Object.keys(fields).length) asks.push(fields)
      if (asks.length === MAX_ASKS) break
    }
    result.asks = asks
  }
  const note = record(row.note)
  if (note) result.note = pickText(note, ['state', 'waiting_on', 'outcome'])
  else if (row.note === null) result.note = null
  const turn = record(row.turn)
  if (turn) {
    const text = record(turn.text)
    result.turn = text ? { text: pickText(text, ['head']) } : {}
    if (!result.turn_ended_at && typeof turn.ended_at === 'string') {
      result.turn_ended_at = clip(turn.ended_at)
    }
  } else if (row.turn === null) result.turn = null
  return result
}

export async function readLaneStatus(path: unknown, nodes: Set<string>): Promise<LaneStatus | undefined> {
  if (typeof path !== 'string' || !isAbsolute(path)) return undefined
  try {
    // The recorder publishes by rename. Read one open file and bound the actual bytes as well as
    // the stat, so a non-atomic writer cannot grow the read past the limit.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > MAX_BYTES) return undefined
      const chunks: Buffer[] = []
      for await (const chunk of file.createReadStream({ end: MAX_BYTES, autoClose: false })) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      if (bytes.length > MAX_BYTES) return undefined
      const data = record(JSON.parse(bytes.toString('utf8')))
      if (data?.schema !== 1 || typeof data.collected_at !== 'string' ||
          data.collected_at.length > MAX_TEXT || !/^\d{4}-\d{2}-\d{2}T/.test(data.collected_at) ||
          !Number.isFinite(Date.parse(data.collected_at)) ||
          !Array.isArray(data.rows)) return undefined
      const rows: LaneStatusRow[] = []
      const seen = new Set<string>()
      const laneNodes = new Map<string, string | null>()
      const parents = new Map<string, string>()
      for (const value of data.rows) {
        const row = record(value)
        const node = row?.node
        if (!row || !Object.hasOwn(row, 'state') || typeof node !== 'string' ||
            !isSafeNodeId(node) || !nodes.has(node) || seen.has(node)) continue
        rows.push(laneRow(row, node))
        seen.add(node)
        if (typeof row.lane === 'string' && row.lane.length > 0 && row.lane.length <= MAX_TEXT) {
          laneNodes.set(row.lane, laneNodes.has(row.lane) ? null : node)
          if (typeof row.parent === 'string' && row.parent.length <= MAX_TEXT) parents.set(node, row.parent)
        }
        if (rows.length === MAX_ROWS) break
      }
      // Publish only relationships that resolve to an unambiguous node in this same project.
      for (const row of rows) {
        const parent = parents.get(row.node)
        const parentNodeId = parent ? laneNodes.get(parent) : undefined
        if (parentNodeId && parentNodeId !== row.node) row.parentNodeId = parentNodeId
      }
      return { collected_at: data.collected_at, rows }
    } finally {
      await file.close()
    }
  } catch {
    return undefined
  }
}
