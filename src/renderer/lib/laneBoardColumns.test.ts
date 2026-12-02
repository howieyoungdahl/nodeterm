import { expect, it } from 'vitest'
import type { LaneStatusRow } from '@shared/external-task-board'
import { LIVE_LANE_SUMMARY, NO_REASON, laneBoardColumns, laneCardSummary, liveLane } from './laneBoardColumns'

it('puts every lane in one of seven fixed columns and gives no column to a card that is not a lane', () => {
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
    { node: 'unknown', state: 'future' as LaneStatusRow['state'] }
  ]
  const byNode = new Map(rows.map(row => [row.node, row]))
  const cards = rows.map(row => ({ id: row.node }))
  // The recorder lists none of these four. Two are agents this app can see for itself; two are not lanes.
  const unlisted = [{ id: 'agent-busy' }, { id: 'agent-asking' }, { id: 'plain-terminal' }, { id: 'note' }]
  const { columns, notLanes, noReason } = laneBoardColumns([...cards, ...unlisted], byNode, { 'agent-busy': 'working', 'agent-asking': 'needs-you' })
  expect(notLanes).toBe(2)
  expect(columns.map(({ title, cards }) => [title, cards.map(card => card.id)])).toEqual([
    ['Working', ['working', 'agent-busy']],
    ['Needs you', ['flagged', 'agent-asking']],
    ['Your turn', ['replied', 'interrupted']],
    ['Waiting', ['prompt', 'ask', 'prefix', 'denied', 'truthy', 'background', 'between']],
    ['Parked', ['stopped', 'parked', 'done', 'review', 'claimed']],
    ['Replaced', ['handed']],
    ['Stopped', ['error', 'idle', 'said-unknown', 'method', 'unknown']]
  ])
  // Stopped says how many of its cards have no reason. A reason it does not know is still a reason.
  expect(noReason).toBe(3)
  // A row beats what this app sees, and a name that is also an object method is not a lane.
  expect(laneBoardColumns([{ id: 'idle' }, { id: 'toString' }], byNode, { idle: 'working' })).toMatchObject({ notLanes: 1 })
  expect(laneBoardColumns([{ id: 'idle' }], byNode, { idle: 'working' }).columns[6].cards).toEqual([{ id: 'idle' }])
  expect(laneBoardColumns([], byNode)).toMatchObject({ notLanes: 0, noReason: 0 })
  expect(laneBoardColumns([], byNode).columns).toHaveLength(7)
})

it('reads the card badge as a lane only as far as the badge can know', () => {
  expect((['working', 'running'] as const).map(liveLane)).toEqual(['working', 'working'])
  expect((['waiting', 'blocked'] as const).map(liveLane)).toEqual(['needs-you', 'needs-you'])
  // A finished turn is a stopped agent. Whether the work is done is the recorder's to say.
  expect((['completed', 'idle', 'exited', 'failed', 'unknown'] as const).map(liveLane)).toEqual(['idle', 'idle', 'idle', 'idle', 'idle'])
  expect(LIVE_LANE_SUMMARY).toBe('Not in the lane record yet')
})

it('chooses the detail appropriate to the lane state', () => {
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
  // A stopped card says why. In Your turn the reply is what to read.
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'replied to a person' })).toBe('First line')
  expect(laneCardSummary({ node: 'x', state: 'idle', reason: 'interrupted' })).toBe('Interrupted')
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'turn ended in an error' })).toBe('Turn ended in an error')
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'between wakes' })).toBe('Between wakes')
  expect(laneCardSummary({ ...row, state: 'idle', reason: 'unknown' })).toBe(NO_REASON)
  expect(laneCardSummary({ ...row, state: 'future' as LaneStatusRow['state'] })).toBe('First line')
  expect(laneCardSummary(undefined)).toBeUndefined()
})
