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
  { id: 'idle', title: 'Stopped' },
  { id: 'terminals', title: 'Terminals' }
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
export type LaneSortMode = 'unread' | 'newest' | 'oldest' | 'title'
/** Where an unlisted terminal card goes: agents by live status, plain shells in Terminals. */
export type LiveLane = 'working' | 'needs-you' | 'idle' | 'terminals'
export const LIVE_LANE_SUMMARY = 'Not in the lane record yet'
export const PLAIN_TERMINAL_SUMMARY = 'Plain terminal'

export interface LaneBoardOptions<Card extends { id: string }> {
  sortMode?: LaneSortMode
  /** Live per-card turn timestamps (ms epoch), e.g. from Antigravity's step log between recorder polls. */
  liveTurnAt?: Readonly<Record<string, number>>
  /** Display title lookup used by `sortMode === 'title'`. */
  titleOf?: (card: Card) => string
  /** Urgent cards lead their column in every sort order except `title`. */
  isUrgent?: (card: Card) => boolean
}

export interface LanePinEntry {
  column: LaneColumnId
  index: number
  wasUnread: boolean
  /** Whether the lane was urgent when it was placed. A change re-places the card. */
  urgent?: boolean
}

export interface StabilizedLaneBoard<Card extends { id: string }> {
  columns: Array<{ id: LaneColumnId; title: string; cards: Card[] }>
  nextPins: Map<string, LanePinEntry>
  heldReadIds: Set<string>
  /** Maps a held `READ` card id to the column title it will move to on Re-sort (when leaving `Unseen replies`). */
  heldDestinationTitleById: Map<string, string>
  needsResort: boolean
}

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

function turnEndedMs(row: LaneStatusRow | undefined, liveMs?: number): number {
  const rowMs = row?.turn_ended_at ? Date.parse(row.turn_ended_at) : NaN
  const hasRow = Number.isFinite(rowMs)
  const hasLive = typeof liveMs === 'number' && Number.isFinite(liveMs)
  if (hasRow && hasLive) return Math.max(rowMs, liveMs)
  if (hasLive) return liveMs
  if (hasRow) return rowMs
  return -Infinity
}

/**
 * Every card is a lane or a plain terminal, or it is not shown. A card the recorder lists goes by
 * its row. An unlisted terminal goes by `live` (agent cards by live status, plain non-agentic
 * shells in Terminals). A card with neither is not a terminal lane: a note or a browser. Those are
 * counted, never given a column of their own.
 *
 * Columns sort according to `options.sortMode` (default `unread`: unread/unseen first, then
 * freshest `turn_ended_at` descending, preserving original relative order as a tie-breaker).
 * Cards `options.isUrgent` names lead their column ahead of that order, except under `title`.
 */
export function laneBoardColumns<Card extends { id: string }>(
  cards: Card[],
  rows: Map<string, LaneStatusRow>,
  live: Readonly<Record<string, LiveLane>> = {},
  unreadIds: ReadonlySet<string> = EMPTY_UNREAD,
  options: LaneBoardOptions<Card> = {}
) {
  const sortMode = options.sortMode ?? 'unread'
  const liveTurnAt = options.liveTurnAt
  const titleOf = options.titleOf
  const isUrgent = options.isUrgent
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
      if (sortMode === 'title' && titleOf) {
        const cmp = titleOf(a).localeCompare(titleOf(b), undefined, { numeric: true, sensitivity: 'base' })
        if (cmp !== 0) return cmp
        return (indexOf.get(a.id) ?? 0) - (indexOf.get(b.id) ?? 0)
      }
      if (isUrgent) {
        const urgentDiff = Number(isUrgent(b)) - Number(isUrgent(a))
        if (urgentDiff !== 0) return urgentDiff
      }
      if (sortMode === 'unread') {
        const unreadDiff = Number(isCardUnread(b.id)) - Number(isCardUnread(a.id))
        if (unreadDiff !== 0) return unreadDiff
      }
      const timeA = turnEndedMs(rows.get(a.id), liveTurnAt?.[a.id])
      const timeB = turnEndedMs(rows.get(b.id), liveTurnAt?.[b.id])
      if (sortMode === 'oldest') {
        const hasA = Number.isFinite(timeA)
        const hasB = Number.isFinite(timeB)
        if (hasA !== hasB) return hasA ? -1 : 1
        if (hasA && timeA !== timeB) return timeA < timeB ? -1 : 1
      } else if (timeA !== timeB) {
        return timeB > timeA ? 1 : -1
      }
      if (sortMode === 'newest') {
        const unreadDiff = Number(isCardUnread(b.id)) - Number(isCardUnread(a.id))
        if (unreadDiff !== 0) return unreadDiff
      }
      return (indexOf.get(a.id) ?? 0) - (indexOf.get(b.id) ?? 0)
    })
  }
  return { columns, notLanes, noReason }
}

/**
 * Holds already-placed cards in their exact column and slot while the user clicks/reads through
 * the Lanes board so marking an unread card read never makes it vanish from `Unseen replies` or
 * jump to the bottom of a column. Real state transitions (`working`, `needs-you`, `replaced`, or a
 * newly unread reply arriving) still move normally, and a lane that becomes urgent moves to the top
 * of its column by itself; clicking Re-sort or changing the sort order passes an empty `prevPins`
 * map to re-sort cleanly.
 */
export function stabilizeLaneColumns<Card extends { id: string }>(
  freshColumns: Array<{ id: LaneColumnId; title: string; cards: Card[] }>,
  prevPins: ReadonlyMap<string, LanePinEntry>,
  unreadIds: ReadonlySet<string>,
  isUrgent: (card: Card) => boolean = () => false
): StabilizedLaneBoard<Card> {
  if (prevPins.size === 0) {
    const nextPins = new Map<string, LanePinEntry>()
    for (const column of freshColumns) {
      column.cards.forEach((card, index) => {
        nextPins.set(card.id, { column: column.id, index, wasUnread: unreadIds.has(card.id), urgent: isUrgent(card) })
      })
    }
    return {
      columns: freshColumns,
      nextPins,
      heldReadIds: new Set(),
      heldDestinationTitleById: new Map(),
      needsResort: false
    }
  }

  const pinnedByCol = new Map<LaneColumnId, Array<{ card: Card; pinIndex: number; wasUnread: boolean }>>()
  const enteredByCol = new Map<LaneColumnId, Array<{ card: Card; naturalIndex: number; urgent: boolean }>>()
  for (const column of freshColumns) {
    pinnedByCol.set(column.id, [])
    enteredByCol.set(column.id, [])
  }

  const heldReadIds = new Set<string>()
  const heldDestinationTitleById = new Map<string, string>()
  for (const column of freshColumns) {
    column.cards.forEach((card, naturalIndex) => {
      const pin = prevPins.get(card.id)
      const isUnreadNow = unreadIds.has(card.id)
      const urgent = isUrgent(card)
      if (
        pin &&
        pin.column === 'unseen-replies' &&
        column.id !== 'unseen-replies' &&
        column.id !== 'working' &&
        column.id !== 'needs-you' &&
        column.id !== 'replaced'
      ) {
        // Left Unseen replies only because it was marked seen/read: keep it right where it was clicked
        // and label its natural destination so the user always knows where Re-sort will move it.
        pinnedByCol.get('unseen-replies')!.push({ card, pinIndex: pin.index, wasUnread: true })
        heldReadIds.add(card.id)
        heldDestinationTitleById.set(card.id, column.title)
      } else if (pin && pin.column === column.id && Boolean(pin.urgent) === urgent) {
        pinnedByCol.get(column.id)!.push({ card, pinIndex: pin.index, wasUnread: pin.wasUnread || isUnreadNow })
        if (pin.wasUnread && !isUnreadNow) heldReadIds.add(card.id)
      } else {
        // New to this column, or its urgency changed where it sat: it is placed afresh.
        enteredByCol.get(column.id)!.push({ card, naturalIndex, urgent })
      }
    })
  }

  const nextPins = new Map<string, LanePinEntry>()
  let needsResort = heldReadIds.size > 0
  const columns = freshColumns.map((freshCol) => {
    const pinned = pinnedByCol.get(freshCol.id)!.sort((a, b) => a.pinIndex - b.pinIndex)
    const entered = enteredByCol.get(freshCol.id)!.sort((a, b) => a.naturalIndex - b.naturalIndex)
    // A card placed afresh joins below the ones held in place, unless its lane is urgent: an
    // urgent card goes above everything held. Only that card moves; nothing held is released.
    const merged: Card[] = [
      ...entered.filter((e) => e.urgent).map((e) => e.card),
      ...pinned.map((p) => p.card),
      ...entered.filter((e) => !e.urgent).map((e) => e.card)
    ]
    const wasUnreadById = new Map(pinned.map((p) => [p.card.id, p.wasUnread]))
    merged.forEach((card, index) => {
      nextPins.set(card.id, {
        column: freshCol.id,
        index,
        wasUnread: wasUnreadById.get(card.id) ?? unreadIds.has(card.id),
        urgent: isUrgent(card)
      })
    })
    if (!needsResort) {
      if (merged.length !== freshCol.cards.length) {
        needsResort = true
      } else {
        for (let i = 0; i < merged.length; i += 1) {
          if (merged[i].id !== freshCol.cards[i].id) {
            needsResort = true
            break
          }
        }
      }
    }
    return { ...freshCol, cards: merged }
  })

  return { columns, nextPins, heldReadIds, heldDestinationTitleById, needsResort }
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
