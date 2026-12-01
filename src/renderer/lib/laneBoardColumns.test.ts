import { expect, it } from 'vitest'
import type { LaneStatusRow } from '@shared/external-task-board'
import { laneBoardColumns, laneCardSummary } from './laneBoardColumns'

it('classifies the same cards into all seven columns in the fixed order', () => {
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
    { node: 'done', state: 'done' },
    { node: 'idle', state: 'idle' },
    { node: 'unknown', state: 'future' as LaneStatusRow['state'] }
  ]
  const byNode = new Map(rows.map(row => [row.node, row]))
  const cards = rows.map(row => ({ id: row.node }))
  const columns = laneBoardColumns([...cards, { id: 'plain-terminal' }], byNode)
  expect(columns.map(({ title, cards }) => [title, cards.map(card => card.id)])).toEqual([
    ['Working', ['working']],
    ['Needs you', ['flagged']],
    ['Waiting', ['prompt', 'ask', 'prefix', 'denied', 'truthy', 'background']],
    ['Parked', ['stopped', 'parked']],
    ['Done', ['done']],
    ['Idle, no reason known', ['idle', 'unknown']],
    ['Not in the lane directory', ['plain-terminal']]
  ])
  expect(laneBoardColumns(cards, byNode)).toHaveLength(6)
  expect(laneBoardColumns([], byNode).every(column => !column.cards.length)).toBe(true)
})

it('chooses the detail appropriate to the lane state', () => {
  const row = { node: 'term-one', turn: { text: { head: 'First line', tail: 'Tail' } } }
  expect(laneCardSummary({ ...row, state: 'working' })).toBe('First line')
  expect(laneCardSummary({ ...row, state: 'idle' })).toBe('First line')
  expect(laneCardSummary({ ...row, state: 'waiting', waiting_on: 'a reply' })).toBe('a reply')
  expect(laneCardSummary({ ...row, state: 'parked', reason: 'reported an outcome', note: { state: 'Tests red', outcome: 'FAILED' } })).toBe('FAILED')
  expect(laneCardSummary({ ...row, state: 'waiting', asks: [{ via: 'earlier', question: 'Old ask' }, { question: 'Current ask' }] })).toBe('Current ask')
  expect(laneCardSummary({ ...row, state: 'parked', note: { state: 'Pause here' } })).toBe('Pause here')
  expect(laneCardSummary({ ...row, state: 'done', note: { outcome: 'Delivered' }, reason: 'Reported' })).toBe('Delivered')
  expect(laneCardSummary({ ...row, state: 'done', reason: 'Reported' })).toBe('Reported')
  expect(laneCardSummary(undefined)).toBeUndefined()
})
