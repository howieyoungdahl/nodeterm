import { expect, it } from 'vitest'
import type { LaneStatusRow } from '@shared/external-task-board'
import {
  LIVE_LANE_SUMMARY,
  NO_REASON,
  PLAIN_TERMINAL_SUMMARY,
  laneBoardColumns,
  laneCardSummary,
  liveLane,
  stabilizeLaneColumns
} from './laneBoardColumns'

it('puts every lane and plain terminal in nine fixed columns and gives no column to non-terminal cards', () => {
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
  // The recorder lists none of these five. Three are agents, one is a plain shell, and one is a note.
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
    {
      'agent-busy': 'working',
      'agent-asking': 'needs-you',
      'agent-unread-idle': 'idle',
      'plain-terminal': 'terminals'
    },
    new Set(['agent-unread-idle'])
  )
  expect(notLanes).toBe(1)
  expect(columns.map(({ title, cards }) => [title, cards.map(card => card.id)])).toEqual([
    ['Working', ['unseen-working', 'working', 'agent-busy']],
    ['Needs you', ['unseen-needs-you', 'flagged', 'agent-asking']],
    ['Unseen replies', ['unseen-done', 'unseen-idle', 'agent-unread-idle']],
    ['Your turn', ['replied', 'interrupted']],
    ['Waiting', ['prompt', 'ask', 'prefix', 'denied', 'truthy', 'background', 'between']],
    ['Parked', ['stopped', 'parked', 'done', 'review', 'claimed']],
    ['Replaced', ['unseen-handed', 'handed']],
    ['Stopped', ['error', 'idle', 'said-unknown', 'method', 'unknown']],
    ['Terminals', ['plain-terminal']]
  ])
  // Stopped says how many of its cards have no reason. A plain terminal or unlisted agent is not one.
  expect(noReason).toBe(3)
  // A row beats what this app sees, and a name that is also an object method is not a lane.
  expect(laneBoardColumns([{ id: 'idle' }, { id: 'toString' }], byNode, { idle: 'working' })).toMatchObject({ notLanes: 1 })
  expect(laneBoardColumns([{ id: 'idle' }], byNode, { idle: 'working' }).columns[7].cards).toEqual([{ id: 'idle' }])
  expect(laneBoardColumns([], byNode)).toMatchObject({ notLanes: 0, noReason: 0 })
  expect(laneBoardColumns([], byNode).columns).toHaveLength(9)
  expect(PLAIN_TERMINAL_SUMMARY).toBe('Plain terminal')
})

it('promotes a plain terminal out of Terminals immediately when an agent starts inside it', () => {
  const cards = [{ id: 'shell-1' }, { id: 'shell-2' }]
  const initial = laneBoardColumns(cards, new Map(), { 'shell-1': 'terminals', 'shell-2': 'terminals' })
  const snap1 = stabilizeLaneColumns(initial.columns, new Map(), new Set())
  expect(snap1.columns.find(c => c.id === 'terminals')!.cards.map(c => c.id)).toEqual(['shell-1', 'shell-2'])

  const promoted = laneBoardColumns(cards, new Map(), { 'shell-1': 'working', 'shell-2': 'terminals' })
  const snap2 = stabilizeLaneColumns(promoted.columns, snap1.nextPins, new Set())
  expect(snap2.columns.find(c => c.id === 'working')!.cards.map(c => c.id)).toEqual(['shell-1'])
  expect(snap2.columns.find(c => c.id === 'terminals')!.cards.map(c => c.id)).toEqual(['shell-2'])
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

  // Alternate sort modes: stalest first (oldest) puts oldest turn_ended_at at the top.
  const oldest = laneBoardColumns(cards, byNode, {}, new Set(['new-unread', 'reply-mid']), { sortMode: 'oldest' })
  const oldestByCol = new Map(oldest.columns.map(c => [c.id, c.cards.map(card => card.id)]))
  expect(oldestByCol.get('needs-you')).toEqual(['old-unread', 'old-read', 'new-unread', 'new-read'])
  expect(oldestByCol.get('unseen-replies')).toEqual(['reply-old', 'reply-mid', 'reply-new'])

  // Live Antigravity turn timestamps participate in sorting between recorder polls.
  const withLive = laneBoardColumns(cards, byNode, {}, new Set(['new-unread', 'reply-mid']), {
    sortMode: 'newest',
    liveTurnAt: { 'reply-old': Date.parse('2026-12-03T14:00:00Z') }
  })
  const liveByCol = new Map(withLive.columns.map(c => [c.id, c.cards.map(card => card.id)]))
  expect(liveByCol.get('unseen-replies')).toEqual(['reply-old', 'reply-new', 'reply-mid'])
})

it('leads every column with its urgent lanes, ahead of unread and recency, except under title order', () => {
  const rows: LaneStatusRow[] = [
    { node: 'b-new-unread', state: 'waiting', needs_person: true, unseen: true, turn_ended_at: '2026-12-03T12:00:00Z' },
    { node: 'c-old-urgent', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T08:00:00Z' },
    { node: 'a-new-read', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T11:00:00Z' },
    { node: 'd-newer-urgent', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T09:00:00Z' }
  ]
  const byNode = new Map(rows.map(r => [r.node, r]))
  const cards = rows.map(r => ({ id: r.node }))
  const isUrgent = (card: { id: string }) => card.id.endsWith('-urgent')
  const order = (sortMode: 'unread' | 'newest' | 'oldest' | 'title') =>
    laneBoardColumns(cards, byNode, {}, new Set<string>(), { sortMode, isUrgent, titleOf: card => card.id })
      .columns.find(column => column.id === 'needs-you')!.cards.map(card => card.id)
  expect(order('unread')).toEqual(['d-newer-urgent', 'c-old-urgent', 'b-new-unread', 'a-new-read'])
  expect(order('newest')).toEqual(['d-newer-urgent', 'c-old-urgent', 'b-new-unread', 'a-new-read'])
  expect(order('oldest')).toEqual(['c-old-urgent', 'd-newer-urgent', 'a-new-read', 'b-new-unread'])
  expect(order('title')).toEqual(['a-new-read', 'b-new-unread', 'c-old-urgent', 'd-newer-urgent'])
})

it('keeps clicked/read unread cards pinned in their original column and slot until Re-sort', () => {
  const initialRows = new Map<string, LaneStatusRow>([
    ['u1', { node: 'u1', state: 'idle', reason: 'replied to a person', unseen: true, turn_ended_at: '2026-12-03T12:00:00Z' }],
    ['u2', { node: 'u2', state: 'done', unseen: true, turn_ended_at: '2026-12-03T11:00:00Z' }],
    ['ask-unread', { node: 'ask-unread', state: 'waiting', needs_person: true, unseen: true, turn_ended_at: '2026-12-03T09:00:00Z' }],
    ['ask-read', { node: 'ask-read', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T12:00:00Z' }]
  ])
  const cards = ['u1', 'u2', 'ask-unread', 'ask-read'].map(id => ({ id }))

  // Snapshot 1: fresh unread-first placement.
  const fresh1 = laneBoardColumns(cards, initialRows, {}, new Set(['u1', 'u2', 'ask-unread']))
  const snap1 = stabilizeLaneColumns(fresh1.columns, new Map(), new Set(['u1', 'u2', 'ask-unread']))
  expect(snap1.heldReadIds.size).toBe(0)
  expect(snap1.columns.find(c => c.id === 'unseen-replies')!.cards.map(c => c.id)).toEqual(['u1', 'u2'])
  expect(snap1.columns.find(c => c.id === 'needs-you')!.cards.map(c => c.id)).toEqual(['ask-unread', 'ask-read'])

  // User clicks u1 and ask-unread (both marked read): both stay in the EXACT same column and slot!
  const afterReadRows = new Map<string, LaneStatusRow>([
    ['u1', { node: 'u1', state: 'idle', reason: 'replied to a person', unseen: false, turn_ended_at: '2026-12-03T12:00:00Z' }],
    ['u2', { node: 'u2', state: 'done', unseen: true, turn_ended_at: '2026-12-03T11:00:00Z' }],
    ['ask-unread', { node: 'ask-unread', state: 'waiting', needs_person: true, unseen: false, turn_ended_at: '2026-12-03T09:00:00Z' }],
    ['ask-read', { node: 'ask-read', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T12:00:00Z' }]
  ])
  const fresh2 = laneBoardColumns(cards, afterReadRows, {}, new Set(['u2']))
  const snap2 = stabilizeLaneColumns(fresh2.columns, snap1.nextPins, new Set(['u2']))
  expect(snap2.columns.find(c => c.id === 'unseen-replies')!.cards.map(c => c.id)).toEqual(['u1', 'u2'])
  expect(snap2.columns.find(c => c.id === 'needs-you')!.cards.map(c => c.id)).toEqual(['ask-unread', 'ask-read'])
  expect(snap2.heldReadIds).toEqual(new Set(['u1', 'ask-unread']))
  expect(snap2.needsResort).toBe(true)

  // If u1 starts working (real state change), it moves to Working even before Re-sort.
  const workingRows = new Map(afterReadRows)
  workingRows.set('u1', { node: 'u1', state: 'working' })
  const fresh3 = laneBoardColumns(cards, workingRows, {}, new Set(['u2']))
  const snap3 = stabilizeLaneColumns(fresh3.columns, snap2.nextPins, new Set(['u2']))
  expect(snap3.columns.find(c => c.id === 'working')!.cards.map(c => c.id)).toEqual(['u1'])
  expect(snap3.columns.find(c => c.id === 'unseen-replies')!.cards.map(c => c.id)).toEqual(['u2'])

  // Clicking Re-sort (empty prevPins) moves remaining read cards to their natural columns and re-sorts.
  const resorted = stabilizeLaneColumns(fresh2.columns, new Map(), new Set(['u2']))
  expect(resorted.columns.find(c => c.id === 'unseen-replies')!.cards.map(c => c.id)).toEqual(['u2'])
  expect(resorted.columns.find(c => c.id === 'your-turn')!.cards.map(c => c.id)).toEqual(['u1'])
  expect(resorted.columns.find(c => c.id === 'needs-you')!.cards.map(c => c.id)).toEqual(['ask-read', 'ask-unread'])
  expect(resorted.heldReadIds.size).toBe(0)
})

it('moves only the lane whose urgency changed and puts an urgent arrival on top, holding everything else', () => {
  const column = (ids: string[]) => [{ id: 'needs-you' as const, title: 'Needs you', cards: ids.map(id => ({ id })) }]
  const urgent = new Set<string>()
  const isUrgent = (card: { id: string }) => urgent.has(card.id)
  // First placement: a, b and c are held in this order; b was unread and has since been read.
  const first = stabilizeLaneColumns(column(['a', 'b', 'c']), new Map(), new Set(['b']), isUrgent)
  const order = (board: { columns: Array<{ cards: Array<{ id: string }> }> }) => board.columns[0].cards.map(card => card.id)
  // c becomes urgent where it sat: it alone moves to the top, and the read card b stays held.
  urgent.add('c')
  const second = stabilizeLaneColumns(column(['c', 'a', 'b']), first.nextPins, new Set(), isUrgent)
  expect(order(second)).toEqual(['c', 'a', 'b'])
  expect([...second.heldReadIds]).toEqual(['b'])
  // An already urgent lane arrives from another column: on top. An ordinary arrival: at the bottom.
  urgent.add('rush')
  const third = stabilizeLaneColumns(column(['c', 'rush', 'a', 'late', 'b']), second.nextPins, new Set(), isUrgent)
  expect(order(third)).toEqual(['rush', 'c', 'a', 'b', 'late'])
  expect([...third.heldReadIds]).toEqual(['b'])
  // c stops being urgent: it drops below the held cards. Nothing else is released.
  urgent.delete('c')
  const fourth = stabilizeLaneColumns(column(['rush', 'a', 'late', 'b', 'c']), third.nextPins, new Set(), isUrgent)
  expect(order(fourth)).toEqual(['rush', 'a', 'b', 'late', 'c'])
  expect([...fourth.heldReadIds]).toEqual(['b'])
  // With no urgency rule passed (Title order), an urgency change moves nothing.
  urgent.add('late')
  const titled = stabilizeLaneColumns(column(['a', 'b', 'c', 'late', 'rush']), first.nextPins, new Set())
  expect(order(titled)).toEqual(['a', 'b', 'c', 'late', 'rush'])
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
