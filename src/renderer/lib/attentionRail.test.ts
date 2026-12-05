import { expect, it } from 'vitest'
import type { ExternalTask, LaneStatus } from '@shared/external-task-board'
import { buildAttentionGroups, stabilizeAttentionUnread, type AttentionItem } from './attentionRail'

const task = (nodeId: string, urgent: boolean): ExternalTask =>
  ({ nodeId, task: 'W-1', workflow: null, stage: 'Doing', urgency: urgent ? 'Now' : 'Later', urgent, reason: null, priority: null })

it('lists urgent lanes first in Needs you and in Unread, ahead of newer ordinary ones', () => {
  const laneStatus: LaneStatus = {
    collected_at: '2026-12-03T13:00:00Z',
    rows: [
      { node: 'ask-new', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T12:00:00Z' },
      { node: 'ask-old-urgent', state: 'waiting', needs_person: true, turn_ended_at: '2026-12-03T08:00:00Z' },
      { node: 'reply-new', state: 'idle', unseen: true, turn_ended_at: '2026-12-03T12:30:00Z' },
      // The recorder's own flag counts as much as the Work Board's.
      { node: 'reply-old-urgent', state: 'idle', unseen: true, urgent: true, turn_ended_at: '2026-12-03T07:00:00Z' }
    ]
  }
  const nodes = laneStatus.rows.map(row => ({ id: row.node, title: row.node }))
  const tasks = new Map([['ask-old-urgent', task('ask-old-urgent', true)], ['ask-new', task('ask-new', false)]])
  const groups = buildAttentionGroups(nodes, {}, {}, laneStatus, tasks)
  expect(groups.needsYou.map(item => item.nodeId)).toEqual(['ask-old-urgent', 'ask-new'])
  expect(groups.unread.map(item => item.nodeId)).toEqual(['reply-old-urgent', 'reply-new'])
  expect(groups.orderedIds).toEqual(['ask-old-urgent', 'ask-new', 'reply-old-urgent', 'reply-new'])
})

it('puts an urgent reply that arrives while others are held above them, and an ordinary one below', () => {
  const item = (nodeId: string, urgent?: boolean): AttentionItem => ({ nodeId, title: nodeId, group: 'unread', urgent })
  const held = [item('held-a'), item('held-b')]
  const nodeById = new Map(['held-a', 'held-b', 'rush', 'late'].map((id) => [id, { id, title: id }]))
  const result = stabilizeAttentionUnread(
    [item('rush', true), item('late'), item('held-a'), item('held-b')], held, new Set(), nodeById, {}, new Map())
  expect(result.items.map((entry) => entry.nodeId)).toEqual(['rush', 'held-a', 'held-b', 'late'])
})

it('moves only the reply whose lane became urgent and keeps a read reply held where it was', () => {
  const item = (nodeId: string, urgent?: boolean): AttentionItem => ({ nodeId, title: nodeId, group: 'unread', urgent })
  const nodeById = new Map(['a', 'b', 'c'].map((id) => [id, { id, title: id }]))
  // Held order a, b, c. b has been read (no longer live) and c has just become urgent.
  const result = stabilizeAttentionUnread([item('c', true), item('a')], [item('a'), item('b'), item('c')], new Set(), nodeById, {}, new Map())
  expect(result.items.map((entry) => [entry.nodeId, entry.heldRead === true])).toEqual([['c', false], ['a', false], ['b', true]])
  expect(result.heldReadCount).toBe(1)
})

it('shows a held read reply with its lane\'s urgency as it is now, set or cleared', () => {
  const item = (nodeId: string, urgent?: boolean): AttentionItem => ({ nodeId, title: nodeId, group: 'unread', urgent })
  const nodeById = new Map(['was-urgent', 'now-urgent'].map((id) => [id, { id, title: id }]))
  // Both replies were read, so neither is live. One lost its urgency since, the other gained it.
  const result = stabilizeAttentionUnread([], [item('was-urgent', true), item('now-urgent')], new Set(), nodeById, {}, new Map(),
    (id) => id === 'now-urgent')
  expect(result.items.map((entry) => [entry.nodeId, entry.urgent === true, entry.heldRead])).toEqual(
    [['was-urgent', false, true], ['now-urgent', true, true]])
})
