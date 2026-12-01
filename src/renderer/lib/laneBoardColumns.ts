import type { LaneStatusRow } from '@shared/external-task-board'

const LANE_COLUMNS = [
  { id: 'working', title: 'Working' },
  { id: 'needs-you', title: 'Needs you' },
  { id: 'waiting', title: 'Waiting' },
  { id: 'parked', title: 'Parked' },
  { id: 'done', title: 'Done' },
  { id: 'idle', title: 'Idle, no reason known' },
  { id: 'unlisted', title: 'Not in the lane directory' }
] as const

type LaneColumnId = typeof LANE_COLUMNS[number]['id']

function laneColumn(row: LaneStatusRow | undefined): LaneColumnId {
  switch (row?.state) {
    case undefined:
      return 'unlisted'
    case 'waiting':
      // Who counts as a person is the recorder's knowledge, never this repository's: it sends a
      // boolean. A file written before the recorder learned to has none, and every wait is then
      // an ordinary wait.
      return row.needs_person === true ? 'needs-you' : 'waiting'
    case 'working':
    case 'parked':
    case 'done':
      return row.state
    default:
      return 'idle'
  }
}

export function laneBoardColumns<Card extends { id: string }>(cards: Card[], rows: Map<string, LaneStatusRow>) {
  const columns = LANE_COLUMNS.map(column => ({ ...column, cards: [] as Card[] }))
  const byId = new Map(columns.map(column => [column.id, column.cards]))
  for (const card of cards) byId.get(laneColumn(rows.get(card.id)))!.push(card)
  return columns.filter(column => column.id !== 'unlisted' || column.cards.length)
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
      return row.note?.outcome || row.reason
    default:
      return row?.turn?.text?.head
  }
}
