import type { LaneStatusRow } from '@shared/external-task-board'
import type { NodeStatusKind } from '@shared/node-status'

export const LANE_COLUMNS = [
  { id: 'working', title: 'Working' },
  { id: 'needs-you', title: 'Needs you' },
  { id: 'unseen-replies', title: 'Unseen replies' },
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
const EMPTY_UNREAD: ReadonlySet<string> = new Set()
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

export function laneColumn(row: LaneStatusRow): LaneColumnId {
  if (row.state === 'working') return 'working'
  if (row.state === 'waiting' && row.needs_person === true) return 'needs-you'
  if (row.unseen === true && row.needs_person !== true && row.reason !== 'handed over') {
    return 'unseen-replies'
  }
  switch (row.state) {
    case 'waiting':
      // Who counts as a person is the recorder's knowledge, never this repository's: it sends a
      // boolean. A file written before the recorder learned to has none, and every wait is then
      // an ordinary wait.
      return 'waiting'
    case 'parked':
      return 'parked'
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

function turnEndedMs(row: LaneStatusRow | undefined): number {
  if (!row?.turn_ended_at) return -Infinity
  const ms = Date.parse(row.turn_ended_at)
  return Number.isFinite(ms) ? ms : -Infinity
}

/**
 * Every card is a lane or it is not shown. A card the recorder lists goes by its row. An agent's
 * card it does not list (a provider it cannot see, a card newer than its last pass) goes by `live`.
 * A card with neither is no lane at all: a plain terminal, a note, a browser. Those are counted,
 * never given a column of their own.
 *
 * Every column autosorts unread/unseen cards to the top, then freshest `turn_ended_at` descending,
 * preserving original relative order as a tie-breaker.
 */
export function laneBoardColumns<Card extends { id: string }>(
  cards: Card[],
  rows: Map<string, LaneStatusRow>,
  live: Readonly<Record<string, LiveLane>> = {},
  unreadIds: ReadonlySet<string> = EMPTY_UNREAD
) {
  const columns = LANE_COLUMNS.map(column => ({ ...column, cards: [] as Card[] }))
  const byId = new Map<LaneColumnId, Card[]>(columns.map(column => [column.id, column.cards]))
  const indexOf = new Map<string, number>()
  let notLanes = 0
  let noReason = 0
  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i]
    if (!indexOf.has(card.id)) indexOf.set(card.id, i)
    const row = rows.get(card.id)
    let column: LaneColumnId | undefined
    if (row) {
      column = laneColumn(row)
      if (
        unreadIds.has(card.id) &&
        column !== 'working' &&
        column !== 'needs-you' &&
        column !== 'replaced' &&
        live[card.id] !== 'working' &&
        live[card.id] !== 'needs-you'
      ) {
        column = 'unseen-replies'
      }
    } else if (Object.hasOwn(live, card.id)) {
      const liveCol = live[card.id]
      column = liveCol === 'idle' && unreadIds.has(card.id) ? 'unseen-replies' : liveCol
    }
    if (column) byId.get(column)!.push(card)
    else notLanes += 1
    if (column === 'idle' && unexplained(row)) noReason += 1
  }

  const isCardUnread = (id: string): boolean => unreadIds.has(id) || rows.get(id)?.unseen === true

  for (const column of columns) {
    column.cards.sort((a, b) => {
      const unreadDiff = Number(isCardUnread(b.id)) - Number(isCardUnread(a.id))
      if (unreadDiff !== 0) return unreadDiff
      const timeA = turnEndedMs(rows.get(a.id))
      const timeB = turnEndedMs(rows.get(b.id))
      if (timeA !== timeB) return timeB > timeA ? 1 : -1
      return (indexOf.get(a.id) ?? 0) - (indexOf.get(b.id) ?? 0)
    })
  }
  return { columns, notLanes, noReason }
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function laneCardSummary(row: LaneStatusRow | undefined): string | undefined {
  if (!row) return undefined
  const column = laneColumn(row)
  if ((column === 'unseen-replies' || column === 'your-turn') && row.reply_summary) {
    return row.reply_summary
  }
  switch (row.state) {
    case 'waiting': {
      const ask = row.asks?.find(ask => ask.via !== 'earlier')
      return row.waiting_on || row.note?.waiting_on || ask?.question || ask?.owner || row.reply_summary || row.reason
    }
    case 'parked':
      return (row.reason === 'reported an outcome' && row.note?.outcome) || row.note?.state || row.reply_summary
    case 'done':
      return row.note?.outcome || row.reply_summary || (row.reason && sentence(row.reason))
    case 'idle':
      // In Unseen replies or Your turn the reply itself is the thing to read. Anywhere else the reason is.
      if (column === 'unseen-replies' || (row.reason && YOUR_TURN.has(row.reason))) {
        return row.reply_summary || row.turn?.text?.head || (row.reason ? sentence(row.reason) : undefined)
      }
      return unexplained(row) ? NO_REASON : row.reason && sentence(row.reason)
    default:
      return row.reply_summary || row.turn?.text?.head
  }
}
