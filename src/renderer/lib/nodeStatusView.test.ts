import { describe, expect, it } from 'vitest'
import { NODE_STATUS_STALE_MS } from '@shared/node-status'
import type { AgentNodeStatus } from '../state/agentStatus'
import {
  groupStatusRollUp,
  hookMeterSessionId,
  rollUpFromSignature,
  rollUpSignature,
  showsStatus,
  statusMembersOf,
  statusViewFor,
  type RollUpNodeInput
} from './nodeStatusView'

const NOW = 1_800_000_000_000

describe('statusViewFor', () => {
  it('reads freshness from stateAt (when the state was last asserted), not lastEventAt', () => {
    const status: AgentNodeStatus = {
      unread: false,
      state: 'working',
      stateAt: NOW - 120_000,
      lastEventAt: NOW - 7_200_000
    }
    expect(statusViewFor(status, NOW).age).toBe('2m')
  })

  it('shows foreground Antigravity instead of an old turn from another agent', () => {
    const status: AgentNodeStatus = {
      unread: false,
      agentId: 'codex',
      state: 'done',
      stateAt: NOW - 5 * 60 * 60_000,
      antigravity: { active: true, observedAt: NOW }
    }
    expect(statusViewFor(status, NOW)).toMatchObject({ kind: 'running', age: '', stale: false })
    const afterExit = { ...status, antigravity: { active: false, observedAt: NOW } }
    expect(statusViewFor(afterExit, NOW + 1000)).toMatchObject({ kind: 'unknown', age: '', stale: false })
    expect(statusViewFor({ ...afterExit, state: 'working', stateAt: NOW + 1000 }, NOW + 1000).kind)
      .toBe('working')
  })

  it('shows an Antigravity turn stopped on its usage limit as LIMIT, not working', () => {
    const status: AgentNodeStatus = { unread: false, antigravity: { active: true, observedAt: NOW, turn: 'limit' } }
    expect(statusViewFor(status, NOW)).toMatchObject({ kind: 'limited', word: 'LIMIT', stale: false })
  })

  it('shows Antigravity turn age and marks stale when turnUpdatedAt is past the freshness window', () => {
    const fresh: AgentNodeStatus = {
      unread: false,
      antigravity: { active: true, observedAt: NOW, turn: 'idle', turnUpdatedAt: NOW - 4 * 60_000 }
    }
    const freshView = statusViewFor(fresh, NOW)
    expect(freshView).toMatchObject({ kind: 'idle', age: '4m', stale: false })
    expect(freshView.detail).toContain('4m ago')

    const stale: AgentNodeStatus = {
      unread: false,
      antigravity: { active: true, observedAt: NOW, turn: 'idle', turnUpdatedAt: NOW - 3 * 60 * 60_000 }
    }
    const staleView = statusViewFor(stale, NOW)
    expect(staleView).toMatchObject({ kind: 'idle', age: '3h', stale: true })
    expect(staleView.detail).toContain('3h ago')
    expect(staleView.detail).toContain('stale')

    const staleWorking: AgentNodeStatus = {
      unread: false,
      antigravity: { active: true, observedAt: NOW, turn: 'working', turnUpdatedAt: NOW - (NODE_STATUS_STALE_MS + 60_000) }
    }
    expect(statusViewFor(staleWorking, NOW)).toMatchObject({ kind: 'working', age: '11m', stale: true })
  })

  it('is unknown for a node the store has never heard of', () => {
    expect(statusViewFor(undefined, NOW).kind).toBe('unknown')
  })

  it('carries the hook event reason onto the badge', () => {
    const status: AgentNodeStatus = {
      unread: false,
      state: 'blocked',
      stateAt: NOW,
      reason: 'Allow Bash(rm -rf build)?',
      askKind: 'approval'
    }
    const v = statusViewFor(status, NOW)
    expect(v.kind).toBe('blocked')
    expect(v.reason).toBe('Allow Bash(rm -rf build)?')
  })

  it('renders a latched failure even after the working state was swept away', () => {
    const status: AgentNodeStatus = {
      unread: false,
      state: undefined,
      failure: { at: NOW - 600_000, from: 'working' }
    }
    expect(statusViewFor(status, NOW).kind).toBe('failed')
  })

  it('renders a blocked node whose pane is proven dead as failed', () => {
    const status: AgentNodeStatus = {
      unread: false,
      state: 'blocked',
      stateAt: NOW - 600_000,
      pane: 'dead'
    }
    const v = statusViewFor(status, NOW)
    expect(v.kind).toBe('failed')
    expect(v.detail).toContain('can no longer be answered')
  })

  it('renders a finished node whose pane is proven dead as completed', () => {
    const status: AgentNodeStatus = {
      unread: false,
      state: 'done',
      stateAt: NOW - 600_000,
      pane: 'dead'
    }
    expect(statusViewFor(status, NOW).kind).toBe('completed')
  })

  it('renders a stale working we could not verify as unknown', () => {
    const status: AgentNodeStatus = {
      unread: false,
      state: 'working',
      stateAt: NOW - (NODE_STATUS_STALE_MS + 1),
      pane: 'unknown'
    }
    expect(statusViewFor(status, NOW).kind).toBe('unknown')
  })
})

describe('hookMeterSessionId', () => {
  // neonmegasesh, 2026-12-01: agy in the foreground, and the hook session a codex exec review it
  // started had posted under the same node. The card showed `Neon 4 xhigh` AND `gpt-6.2-sol`.
  const child: AgentNodeStatus = { unread: false, agentId: 'codex', sessionId: '01a23410-a5e8-7051-b91a-c7f1b49b4461' }

  it('shows no hook pill while Antigravity is in the foreground', () => {
    expect(hookMeterSessionId({ ...child, antigravity: { active: true, observedAt: NOW } })).toBeNull()
  })

  it('returns to the hook session once Antigravity has exited the pane', () => {
    expect(hookMeterSessionId({ ...child, antigravity: { active: false, observedAt: NOW } })).toBe(child.sessionId)
    expect(hookMeterSessionId(child)).toBe(child.sessionId)
  })
})

describe('showsStatus', () => {
  it('is true only for a hook-capable agent terminal', () => {
    expect(showsStatus({ type: 'terminal', agentId: 'claude' })).toBe(true)
    expect(showsStatus({ type: 'terminal' })).toBe(false)
    expect(showsStatus({ type: 'sticky', agentId: 'claude' })).toBe(false)
    expect(showsStatus({ type: 'group' })).toBe(false)
  })
})

const tree: RollUpNodeInput[] = [
  { id: 'frame', type: 'group' },
  { id: 'inner', type: 'group', parentId: 'frame' },
  { id: 'a', type: 'terminal', parentId: 'frame', agentId: 'claude' },
  { id: 'b', type: 'terminal', parentId: 'inner', agentId: 'codex' },
  { id: 'shell', type: 'terminal', parentId: 'frame' },
  { id: 'note', type: 'sticky', parentId: 'frame' },
  { id: 'outside', type: 'terminal', agentId: 'claude' }
]

describe('statusMembersOf', () => {
  it('collects status-bearing descendants through nested frames', () => {
    expect(statusMembersOf('frame', tree).map((n) => n.id)).toEqual(expect.arrayContaining(['a', 'b']))
    expect(statusMembersOf('frame', tree)).toHaveLength(2)
  })

  it('excludes plain shells, stickies and nodes outside the frame', () => {
    const ids = statusMembersOf('frame', tree).map((n) => n.id)
    expect(ids).not.toContain('shell')
    expect(ids).not.toContain('note')
    expect(ids).not.toContain('outside')
  })

  it('terminates on a malformed parent cycle instead of hanging the render', () => {
    const cyclic: RollUpNodeInput[] = [
      { id: 'g1', type: 'group', parentId: 'g2' },
      { id: 'g2', type: 'group', parentId: 'g1' }
    ]
    expect(statusMembersOf('g1', cyclic)).toEqual([])
  })
})

describe('groupStatusRollUp', () => {
  const statuses: Record<string, AgentNodeStatus> = {
    a: { unread: false, state: 'working', stateAt: NOW },
    b: { unread: false, state: 'blocked', stateAt: NOW }
  }

  it('shows the worst member state on the frame', () => {
    const r = groupStatusRollUp('frame', tree, (id) => statuses[id], NOW)
    expect(r).toMatchObject({ kind: 'blocked', count: 1, total: 2 })
  })

  it('renders nothing for a frame with no status-bearing members', () => {
    expect(groupStatusRollUp('inner', [{ id: 'inner', type: 'group' }], () => undefined, NOW)).toBeNull()
  })

  it('reports a member with no status at all as unknown rather than hiding it', () => {
    const r = groupStatusRollUp('frame', tree, (id) => (id === 'a' ? statuses.a : undefined), NOW)
    expect(r?.kind).toBe('unknown')
  })
})

describe('roll-up signature', () => {
  it('round-trips a roll-up through its primitive form', () => {
    const r = groupStatusRollUp(
      'frame',
      tree,
      () => ({ unread: false, state: 'waiting', stateAt: NOW }) as AgentNodeStatus,
      NOW
    )
    const back = rollUpFromSignature(rollUpSignature(r))
    expect(back).toEqual(r)
  })

  it('renders nothing for an empty or malformed signature', () => {
    expect(rollUpFromSignature('')).toBeNull()
    expect(rollUpFromSignature('nonsense:1:2')).toBeNull()
    expect(rollUpFromSignature('blocked:x:2')).toBeNull()
  })
})
