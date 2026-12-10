import { describe, expect, it, vi } from 'vitest'
import { createAgentStatusSession } from './agentStatus'
import { statusViewFor } from '../lib/nodeStatusView'
import { isNodeUnread } from '../lib/unseenStatus'
import type { CanonicalNodeState } from '@shared/canonical-node-state'
import { finalizeNodeState } from '@shared/canonical-node-state'
import { stabilizeLaneColumns, type LaneColumnId } from '../lib/laneBoardColumns'

const T_END = 1_796_852_358_733
const T_RESUME = 1_796_861_096_910

function sampleEnded(seenTurnId?: string): CanonicalNodeState {
  return finalizeNodeState({
    nodeId: 'term-1',
    rev: 4,
    process: {
      status: 'running',
      provider: 'claude',
      incarnation: { pid: 99, startTicks: '12345' },
      configDir: '/home/user/.claude',
      startedAt: T_RESUME
    },
    session: {
      provider: 'claude',
      sessionId: 'sid-1',
      account: { configDir: '/home/user/.claude', accountId: null, known: true },
      model: 'claude-mythos-5-2',
      usedTokens: 173_530,
      windowTokens: 1_000_000
    },
    turn: {
      id: 'sid-1:u585',
      state: 'ended',
      endReason: 'normal',
      startedAt: T_END - 2_000,
      updatedAt: T_END,
      endedAt: T_END,
      initiatedBy: 'human',
      lastReplyPreview: "Yes, it's good: warm, specific and short."
    },
    background: { shells: 0, schedules: 0 },
    attention: seenTurnId ? { seenTurnId, seenAt: T_END + 5_000 } : {},
    observation: { status: 'ok', observedAt: T_RESUME }
  })
}

describe('renderer canonical NodeState projection', () => {
  it('suppresses legacy browser hook mutations once a canonical v2 snapshot is applied', () => {
    const markTurnSeen = vi.fn()
    const pinTurnUnread = vi.fn()
    const session = createAgentStatusSession(undefined, undefined, undefined, undefined, markTurnSeen, pinTurnUnread)
    const store = session.store

    // Patches arriving before the initial snapshot are ignored.
    store.getState().applyCanonicalPatch({ v: 2, bootId: 'boot-1', rev: 99, updated: [sampleEnded('sid-1:u585')], removed: [] })
    expect(store.getState().canonicalAuthoritative).toBe(false)

    store.getState().applyCanonicalSnapshot({
      v: 2,
      bootId: 'boot-1',
      rev: 4,
      generatedAt: T_RESUME,
      nodes: { 'term-1': sampleEnded() }
    })
    expect(store.getState().canonicalAuthoritative).toBe(true)
    expect(isNodeUnread(store.getState().byId['term-1'])).toBe(true)

    // Legacy hook session reset must not overwrite canonical completed turn with IDLE.
    store.getState().setSessionPhase('term-1', 'start', 'claude')
    store.getState().setState('term-1', 'working', 'claude')
    const view = statusViewFor(store.getState().byId['term-1'], T_RESUME + 180_000)
    expect(view.kind).toBe('completed')
    expect(view.age).toBe('2h')

    // clearUnread sends the exact turnId to the server and flips unread off immediately.
    store.getState().clearUnread('term-1')
    expect(markTurnSeen).toHaveBeenCalledWith('term-1', 'sid-1:u585')
    expect(isNodeUnread(store.getState().byId['term-1'])).toBe(false)

    // Explicit Keep unread pins the exact turnId back to unread.
    store.getState().markUnread('term-1', { clearSeen: true })
    expect(pinTurnUnread).toHaveBeenCalledWith('term-1', 'sid-1:u585')
    expect(isNodeUnread(store.getState().byId['term-1'])).toBe(true)

    // Stale lower-rev patches are ignored; higher-rev patches win; new bootId resets watermark.
    store.getState().applyCanonicalPatch({ v: 2, bootId: 'boot-1', rev: 3, updated: [sampleEnded('sid-1:u585')], removed: [] })
    expect(isNodeUnread(store.getState().byId['term-1'])).toBe(true)
    store.getState().applyCanonicalPatch({ v: 2, bootId: 'boot-1', rev: 5, updated: [sampleEnded('sid-1:u585')], removed: [] })
    expect(isNodeUnread(store.getState().byId['term-1'])).toBe(false)
    store.getState().applyCanonicalSnapshot({ v: 2, bootId: 'boot-2', rev: 1, generatedAt: T_RESUME + 10_000, nodes: { 'term-1': sampleEnded() } })
    expect(store.getState().canonicalRev).toBe(1)
    expect(isNodeUnread(store.getState().byId['term-1'])).toBe(true)
  })

  it('records the destination column title for read cards held inside Unseen replies', () => {
    const col = (id: LaneColumnId, title: string, ids: string[]) => ({
      id,
      title,
      cards: ids.map((cardId) => ({ id: cardId }))
    })
    const initial = stabilizeLaneColumns(
      [col('unseen-replies', 'Unseen replies', ['a']), col('your-turn', 'Your turn', [])],
      new Map(),
      new Set(['a'])
    )
    const afterRead = stabilizeLaneColumns(
      [col('unseen-replies', 'Unseen replies', []), col('your-turn', 'Your turn', ['a'])],
      initial.nextPins,
      new Set()
    )
    expect(afterRead.heldReadIds.has('a')).toBe(true)
    expect(afterRead.heldDestinationTitleById.get('a')).toBe('Your turn')
  })
})
