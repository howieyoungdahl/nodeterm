import { expect, it } from 'vitest'
import type { LaneStatusRow } from '@shared/external-task-board'
import { LIVE_LANE_SUMMARY, NO_REASON, laneBoardColumns, laneCardSummary, liveLane } from './laneBoardColumns'

it('puts every lane in one of eight fixed columns and gives no column to a card that is not a lane', () => {
  const rows: LaneStatusRow[] = [
    { node: 'working', state: 'working' },
    { node: 'flagged', state: 'waiting', needs_person: true, waiting_on: 'a queue' },
    // Only the recorder's boolean decides. Nothing in a row's text or its asks does.
    { node: 'prompt', state: 'waiting', reason: 'agent prompt' },
    { node: 'ask', state: 'waiting', asks: [{ owner: 'person-1', via: 'own' }] },
    { node: 'prefix', state: 'waiting', waiting_on: 'Person-1: an answer' },
    { node: 'denied', state: 'waiting', needs_person: false, waiting_on: 'Person-1: an answer' },
    { node: 'truthy', state: 'waiting', needs_person: 'true' as unknown as boolean },
    { node: 'background', state: 'waiting', reason: 'background command' },
    { node: 'stopped', state: 'parked', needs_person: true },
    { node: 'parked', state: 'parked' },
    // A card that finished its work is parked, whatever told the recorder it finished.
    { node: 'done', state: 'done' },
    { node: 'review', state: 'done', reason: 'Board task is in Review' },
    { node: 'claimed', state: 'done', reason: 'claimed done on the Board' },
    { node: 'handed', state: 'done', reason: 'handed over' },
    { node: 'between', state: 'idle', reason: 'between wakes' },
    { node: 'replied', state: 'idle', reason: 'replied to a person' },
    { node: 'interrupted', state: 'idle', reason: 'interrupted' },
    { node: 'error', state: 'idle', reason: 'turn ended in an error' },
    { node: 'idle', state: 'idle' },
    { node: 'said-unknown', state: 'idle', reason: 'unknown' },
    { node: 'method', state: 'idle', reason: 'toString' },
    { node: 'unknown', state: 'future' as LaneStatusRow['state'] },
    { node: 'unseen-done', state: 'done', unseen: true, reply_summary: 'Finished review' },
    { node: 'unseen-idle', state: 'idle', reason: 'replied to a person', unseen: true },
    { node: 'unseen-working', state: 'working', unseen: true },
    { node: 'unseen-needs-you', state: 'waiting', needs_person: true, unseen: true },
    { node: 'unseen-handed', state: 'done', reason: 'handed over', unseen: true }
  ]
  const byNode = new Map(rows.map(row => [row.node, row]))
  const cards = rows.map(row => ({ id: row.node }))
  // The recorder lists none of these five. Three are agents this app can see for itself; two are not lanes.
  const unlisted = [
    { id: 'agent-busy' },
    { id: 'agent-asking' },
    { id: 'agent-unread-idle' },
    { id: 'plain-terminal' },
    { id: 'note' }
  ]
  const { columns, notLanes, noReason } = laneBoardColumns(
    [...cards, ...unlisted],
    byNode,
    { 'agent-busy': 'working', 'agent-asking': 'needs-you', 'agent-unread-idle': 'idle' },
    new Set(['agent-unread-idle'])
  )
  expect(notLanes).toBe(2)
  expect(columns.map(({ title, cards }) => [title, cards.map(card => card.id)])).toEqual([
    ['Working', ['unseen-working', 'working', 'agent-busy']],
    ['Needs you', ['unseen-needs-you', 'flagged', 'agent-asking']],
    ['Unseen replies', ['unseen-done', 'unseen-idle', 'agent-unread-idle']],
    ['Your turn', ['replied', 'interrupted']],
    ['Waiting', ['prompt', 'ask', 'prefix', 'denied', 'truthy', 'background', 'between']],
    ['Parked', ['stopped', 'parked', 'done', 'review', 'claimed']],
    ['Replaced', ['unseen-handed', 'handed']],
    ['Stopped', ['error', 'idle', 'said-unknown', 'method', 'unknown']]
  ])
  // Stopped says how many of its cards have no reason. A reason it does not know is still a reason.
  expect(noReason).toBe(3)
  // A row beats what this app sees, and a name that is also an object method is not a lane.
  expect(laneBoardColumns([{ id: 'idle' }, { id: 'toString' }], byNode, { idle: 'working' })).toMatchObject({ notLanes: 1 })
  expect(laneBoardColumns([{ id: 'idle' }], byNode, { idle: 'working' }).columns[7].cards).toEqual([{ id: 'idle' }])
  expect(laneBoardColumns([], byNode)).toMatchObject({ notLanes: 0, noReason: 0 })
  expect(laneBoardColumns([], byNode).columns).toHaveLength(8)
})

it('autosorts every column with unread/unseen first and freshest turn_ended_at descending', () => {
  const rows: LaneStatusRow[] = [
    { node: 'old-read', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T10:00:00Z' },
    { node: 'new-read', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T12:00:00Z' },
    { node: 'old-unread', state: 'waiting', needs_person: true, unseen: true, turn_ended_at: '2026-12-03T09:00:00Z' },
    { node: 'new-unread', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T11:00:00Z' },
    { node: 'reply-old', state: 'idle', unseen: true, turn_ended_at: '2026-12-03T08:00:00Z' },
    { node: 'reply-new', state: 'done', unseen: true, turn_ended_at: '2026-12-03T13:00:00Z' },
    { node: 'reply-mid', state: 'idle', reason: 'replied to a person', turn_ended_at: '2026-12-03T10:30:00Z' }
  ]
  const byNode = new Map(rows.map(r => [r.node, r]))
  const cards = rows.map(r => ({ id: r.node }))
  const { columns } = laneBoardColumns(cards, byNode, {}, new Set(['new-unread', 'reply-mid']))
  const byCol = new Map(columns.map(c => [c.id, c.cards.map(card => card.id)]))
  expect(byCol.get('needs-you')).toEqual(['new-unread', 'old-unread', 'new-read', 'old-read'])
  expect(byCol.get('unseen-replies')).toEqual(['reply-new', 'reply-mid', 'reply-old'])
})

it('reads the card badge as a lane only as far as the badge can know', () => {
  expect((['working', 'running'] as const).map(liveLane)).toEqual(['working', 'working'])
  expect((['waiting', 'blocked'] as const).map(liveLane)).toEqual(['needs-you', 'needs-you'])
  // A finished turn is a stopped agent. Whether the work is done is the recorder's to say.
  expect((['completed', 'idle', 'exited', 'failed', 'unknown'] as const).map(liveLane)).toEqual(['idle', 'idle', 'idle', 'idle', 'idle'])
  expect(LIVE_LANE_SUMMARY).toBe('Not in the lane record yet')
})

it('chooses the detail appropriate to the lane state and prefers reply_summary in unseen/your-turn', () => {
  const row = { node: 'term-one', turn: { text: { head: 'First line', tail: 'Tail' } } }
  expect(laneCardSummary({ ...row, state: 'working' })).toBe('First line')
  expect(laneCardSummary({ ...row, state: 'idle' })).toBe(NO_REASON)
  expect(laneCardSummary({ ...row, state: 'waiting', waiting_on: 'a reply' })).toBe('a reply')
  expect(laneCardSummary({ ...row, state: 'parked', reason: 'reported an outcome', note: { state: 'Tests red', outcome: 'FAILED' } })).toBe('FAILED')
  expect(laneCardSummary({ ...row, state: 'waiting', asks: [{ via: 'earlier', question: 'Old ask' }, { question: 'Current ask' }] })).toBe('Current ask')
  expect(laneCardSummary({ ...row, state: 'parked', note: { state: 'Pause here' } })).toBe('Pause here')
  expect(laneCardSummary({ ...row, state: 'done', note: { outcome: 'Delivered' }, reason: 'Reported' })).toBe('Delivered')
  expect(laneCardSummary({ ...row, state: 'done', reason: 'Reported' })).toBe('Reported')
  expect(laneCardSummary({ ...row, state: 'done', reason: 'claimed done on the Board' })).toBe('Claimed done on the Board')
  // A stopped card says why. In Your turn / Unseen replies, reply_summary wins over raw head.
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'replied to a person' })).toBe('First line')
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'replied to a person', reply_summary: 'Clean 1-line summary' })).toBe('Clean 1-line summary')
  expect(laneCardSummary({ ...row, state: 'done', unseen: true, note: { outcome: 'Old note' }, reply_summary: 'Fresh summary' })).toBe('Fresh summary')
  expect(laneCardSummary({ node: 'x', state: 'idle', reason: 'interrupted' })).toBe('Interrupted')
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'turn ended in an error' })).toBe('Turn ended in an error')
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'between wakes' })).toBe('Between wakes')
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'unknown' })).toBe(NO_REASON)
  expect(laneCardSummary({ ...row, state: 'future' as LaneStatusRow['state'] })).toBe('First line')
  expect(laneCardSummary(undefined)).toBeUndefined()
})
