import type { LaneStatusRow } from '@shared/external-task-board'
import type { NodeStatusKind } from '@shared/node-status'

export const LANE_COLUMNS = [
  { id: 'working', title: 'Working' },
  { id: 'needs-you', title: 'Needs you' },
  { id: 'your-turn', title: 'Your turn' },
  { id: 'waiting', title: 'Waiting' },
  { id: 'parked', title: 'Parked' },
  { id: 'replaced', title: 'Replaced' },
  { id: 'idle', title: 'Stopped' }
] as const

/**
 * The recorder's reasons for a stopped card are a fixed vocabulary. A card that answered the person
 * typing into it, or that someone interrupted, waits for that person's next move. A supervising
 * card between its scheduled wakes is waiting by design. Any other stop, named or not, is Stopped.
 */
const YOUR_TURN = new Set(['replied to a person', 'interrupted'])
const STOPPED_AS: Readonly<Record<string, LaneColumnId>> = { 'between wakes': 'waiting' }
/** What a stopped card shows when the recorder knows no reason for it. The column counts these. */
export const NO_REASON = 'No reason known'

export type LaneColumnId = typeof LANE_COLUMNS[number]['id']
/** Where an agent's card goes when the recorder has no row for it: by what this app itself sees. */
export type LiveLane = 'working' | 'needs-you' | 'idle'
export const LIVE_LANE_SUMMARY = 'Not in the lane record yet'

/**
 * The card's own status, as its badge shows it, reduced to a lane. A finished turn is only a
 * stopped agent here: whether the work is done is the recorder's to say, so it reads as idle.
 */
export function liveLane(kind: NodeStatusKind): LiveLane {
  if (kind === 'working' || kind === 'running') return 'working'
  if (kind === 'waiting' || kind === 'blocked') return 'needs-you'
  return 'idle'
}

function laneColumn(row: LaneStatusRow): LaneColumnId {
  switch (row.state) {
    case 'waiting':
      // Who counts as a person is the recorder's knowledge, never this repository's: it sends a
      // boolean. A file written before the recorder learned to has none, and every wait is then
      // an ordinary wait.
      return row.needs_person === true ? 'needs-you' : 'waiting'
    case 'working':
    case 'parked':
      return row.state
    case 'done':
      // A card that finished its work rests in Parked: finished is parked. Only a card whose lane went
      // on in a newer card is replaced.
      return row.reason === 'handed over' ? 'replaced' : 'parked'
    case 'idle':
      if (row.reason && YOUR_TURN.has(row.reason)) return 'your-turn'
      return (row.reason && Object.hasOwn(STOPPED_AS, row.reason) && STOPPED_AS[row.reason]) || 'idle'
    default:
      return 'idle'
  }
}

/** A row in Stopped for which the recorder names no reason: the count the board shows beside it. */
export function unexplained(row: LaneStatusRow | undefined): boolean {
  return !!row && laneColumn(row) === 'idle' && (row.state !== 'idle' || !row.reason || row.reason === 'unknown')
}

/**
 * Every card is a lane or it is not shown. A card the recorder lists goes by its row. An agent's
 * card it does not list (a provider it cannot see, a card newer than its last pass) goes by `live`.
 * A card with neither is no lane at all: a plain terminal, a note, a browser. Those are counted,
 * never given a column of their own.
 */
export function laneBoardColumns<Card extends { id: string }>(
  cards: Card[], rows: Map<string, LaneStatusRow>, live: Readonly<Record<string, LiveLane>> = {}
) {
  const columns = LANE_COLUMNS.map(column => ({ ...column, cards: [] as Card[] }))
  const byId = new Map<LaneColumnId, Card[]>(columns.map(column => [column.id, column.cards]))
  let notLanes = 0
  let noReason = 0
  for (const card of cards) {
    const row = rows.get(card.id)
    const column = row ? laneColumn(row) : Object.hasOwn(live, card.id) ? live[card.id] : undefined
    if (column) byId.get(column)!.push(card)
    else notLanes += 1
    if (unexplained(row)) noReason += 1
  }
  return { columns, notLanes, noReason }
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function laneCardSummary(row: LaneStatusRow | undefined): string | undefined {
  switch (row?.state) {
    case 'waiting': {
      const ask = row.asks?.find(ask => ask.via !== 'earlier')
      return row.waiting_on || row.note?.waiting_on || ask?.question || ask?.owner || row.reason
    }
    case 'parked':
      return (row.reason === 'reported an outcome' && row.note?.outcome) || row.note?.state
    case 'done':
      return row.note?.outcome || (row.reason && sentence(row.reason))
    case 'idle':
      // In Your turn the reply itself is the thing to read. Anywhere else the reason is.
      if (row.reason && YOUR_TURN.has(row.reason)) return row.turn?.text?.head || sentence(row.reason)
      return unexplained(row) ? NO_REASON : row.reason && sentence(row.reason)
    default:
      return row?.turn?.text?.head
  }
}
