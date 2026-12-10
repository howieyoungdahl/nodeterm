import { describe, expect, it } from 'vitest'
import {
  applyMarkSeen,
  applyPinUnread,
  applyRecordUserInput,
  canonicalStatesEqual,
  createEmptyNodeState,
  deriveCanonicalLifecycle,
  deriveCanonicalNodeStatus,
  isCanonicalNodeUnread,
  reconcilePaneObservation,
  type CanonicalNodeState,
  type PaneObservation
} from './canonical-node-state'

const T0 = 1_796_852_000_000
const T_END = 1_796_852_358_733 // 4:39:18 PM EST
const T_RESUME = 1_796_861_096_910 // 7:04:56 PM EST (~2h25m later)
const T_SHOT = 1_796_861_317_000 // 7:08:37 PM EST (~2h29m later)
const INC_1 = { pid: 1001, startTicks: '111111' }
const INC_2 = { pid: 2002, startTicks: '222222' }

function endedClaudeObs(incarnation = INC_1, sessionId = 'sid-1', turnAnchor = 'u1'): PaneObservation {
  return {
    probeStatus: 'ok',
    pane: 'agent',
    provider: 'claude',
    incarnation,
    configDir: '/home/user/.claude',
    processStartedAt: incarnation === INC_1 ? T0 : T_RESUME,
    logStatus: 'ok',
    logFingerprint: `fp-${turnAnchor}`,
    session: {
      provider: 'claude',
      sessionId,
      account: { configDir: '/home/user/.claude', accountId: null, known: true },
      model: 'claude-mythos-5-2',
      usedTokens: 173_530,
      windowTokens: 1_000_000,
      title: 'Blurred image reconstruction risk'
    },
    turn: {
      id: `${sessionId}:${turnAnchor}`,
      state: 'ended',
      endReason: 'normal',
      startedAt: T_END - 2_000,
      updatedAt: T_END,
      endedAt: T_END,
      initiatedBy: 'unknown',
      lastReplyPreview: "Yes, it's good: warm, specific and short."
    }
  }
}

describe('canonical-node-state lifecycle matrix', () => {
  it('shows IDLE aged from process.startedAt on a fresh session with no turns yet', () => {
    const empty = createEmptyNodeState('n1', T0)
    const next = reconcilePaneObservation(
      empty,
      {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: INC_1,
        processStartedAt: T0,
        logStatus: 'ok',
        session: { provider: 'claude', sessionId: 'sid-fresh' },
        turn: { state: 'none', initiatedBy: 'unknown' }
      },
      {},
      T0 + 120_000
    )
    const view = deriveCanonicalNodeStatus(next, T0 + 120_000)
    expect(view.kind).toBe('idle')
    expect(view.age).toBe('2m')
    expect(isCanonicalNodeUnread(next)).toBe(false)
  })

  it('preserves completed turn age and read state across claude --resume (no IDLE 3m reset)', () => {
    let s = createEmptyNodeState('n1', T0)
    s = reconcilePaneObservation(s, endedClaudeObs(INC_1), {}, T_END)
    expect(isCanonicalNodeUnread(s)).toBe(true)

    s = applyMarkSeen(s, s.turn.id, T_END + 5_000)
    expect(isCanonicalNodeUnread(s)).toBe(false)

    // Process respawns with a brand-new PID and startTicks 2.5 hours later via --resume.
    s = reconcilePaneObservation(s, endedClaudeObs(INC_2), {}, T_RESUME)
    expect(s.process.status).toBe('running')
    expect(s.process.startedAt).toBe(T_RESUME)
    expect(s.turn.state).toBe('ended')
    expect(s.turn.endedAt).toBe(T_END)
    expect(isCanonicalNodeUnread(s)).toBe(false)

    const view = deriveCanonicalNodeStatus(s, T_SHOT)
    expect(view.kind).toBe('completed')
    expect(view.age).toBe('2h')
    expect(view.stale).toBe(false)
  })

  it('keeps resumed session continuity during the brief unbound startup window only for matching resumeSessionId', () => {
    let s = reconcilePaneObservation(createEmptyNodeState('n1', T0), endedClaudeObs(INC_1, 'sid-1'), {}, T_END)
    const sameResume = reconcilePaneObservation(
      s,
      {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: INC_2,
        processStartedAt: T_RESUME,
        resumeSessionId: 'sid-1',
        logStatus: 'unbound'
      },
      {},
      T_RESUME
    )
    expect(sameResume.session?.sessionId).toBe('sid-1')
    expect(sameResume.turn.endedAt).toBe(T_END)

    const brandNew = reconcilePaneObservation(
      s,
      {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: INC_2,
        processStartedAt: T_RESUME,
        logStatus: 'unbound'
      },
      {},
      T_RESUME
    )
    expect(brandNew.session).toBeUndefined()
    expect(brandNew.turn.state).toBe('none')
  })

  it('drops prior Claude session atomically when switching the pane to Antigravity', () => {
    let s = reconcilePaneObservation(createEmptyNodeState('n1', T0), endedClaudeObs(INC_1), {}, T_END)
    s = reconcilePaneObservation(
      s,
      {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'antigravity',
        incarnation: INC_2,
        processStartedAt: T_RESUME,
        logStatus: 'unbound'
      },
      {},
      T_RESUME
    )
    expect(s.process.provider).toBe('antigravity')
    expect(s.session).toBeUndefined()
    expect(s.turn.state).toBe('none')
    expect(deriveCanonicalNodeStatus(s, T_RESUME).kind).toBe('running')
  })

  it('marks unexpected mid-turn exit to shell or dead pane as FAILED and clears pendingId', () => {
    const working: PaneObservation = {
      probeStatus: 'ok',
      pane: 'agent',
      provider: 'claude',
      incarnation: INC_1,
      processStartedAt: T0,
      logStatus: 'ok',
      logFingerprint: 'fp-w',
      session: { provider: 'claude', sessionId: 'sid-1' },
      turn: {
        id: 'sid-1:u1',
        state: 'working',
        startedAt: T0,
        updatedAt: T0 + 1_000,
        initiatedBy: 'human'
      }
    }
    let s = reconcilePaneObservation(
      createEmptyNodeState('n1', T0),
      working,
      {
        inputOverlay: {
          incarnation: INC_1,
          turnId: 'sid-1:u1',
          logFingerprint: 'fp-w',
          inputKind: 'approval',
          inputSource: 'main',
          pendingId: 'pend-1',
          reason: 'Run rm -rf',
          at: T0 + 2_000
        }
      },
      T0 + 2_000
    )
    expect(s.turn.state).toBe('needs_input')
    expect(s.turn.pendingId).toBe('pend-1')
    expect(deriveCanonicalNodeStatus(s, T0 + 3_000).kind).toBe('blocked')

    // Crash straight back to bash with no clean SessionEnd.
    s = reconcilePaneObservation(s, { probeStatus: 'ok', pane: 'shell' }, {}, T0 + 10_000)
    expect(s.process.status).toBe('shell')
    expect(s.process.lastExit).toBe('unexpected')
    expect(s.turn.pendingId).toBeUndefined()
    const view = deriveCanonicalNodeStatus(s, T0 + 70_000)
    expect(view.kind).toBe('failed')
    expect(view.detail).toContain('waiting for approval')
  })

  it('marks clean exit (/exit or hibernate) after finishing as EXITED, not FAILED', () => {
    let s = reconcilePaneObservation(createEmptyNodeState('n1', T0), endedClaudeObs(INC_1), {}, T_END)
    s = reconcilePaneObservation(
      s,
      { probeStatus: 'ok', pane: 'shell' },
      { cleanExitForPrevIncarnation: true },
      T_END + 5_000
    )
    expect(s.process.lastExit).toBe('clean')
    expect(deriveCanonicalNodeStatus(s, T_END + 65_000).kind).toBe('exited')
  })

  it('distinguishes interrupted, quota limit, and terminal error turn endings', () => {
    const base = endedClaudeObs(INC_1)
    if (base.probeStatus !== 'ok' || base.pane !== 'agent' || base.logStatus !== 'ok') throw new Error()

    const interrupted = reconcilePaneObservation(
      createEmptyNodeState('n1', T0),
      { ...base, turn: { ...base.turn, endReason: 'interrupted' } },
      {},
      T_END
    )
    expect(isCanonicalNodeUnread(interrupted)).toBe(false)
    expect(deriveCanonicalNodeStatus(interrupted, T_END).kind).toBe('completed')

    const limited = reconcilePaneObservation(
      createEmptyNodeState('n1', T0),
      { ...base, turn: { ...base.turn, endReason: 'limit', reason: 'Quota reached' } },
      {},
      T_END
    )
    expect(deriveCanonicalNodeStatus(limited, T_END).kind).toBe('limited')
    expect(isCanonicalNodeUnread(limited)).toBe(true)

    const errored = reconcilePaneObservation(
      createEmptyNodeState('n1', T0),
      { ...base, turn: { ...base.turn, endReason: 'error', reason: '503 overloaded' } },
      {},
      T_END
    )
    expect(deriveCanonicalNodeStatus(errored, T_END).kind).toBe('failed')
    expect(deriveCanonicalNodeStatus(errored, T_END).reason).toContain('503')
  })

  it('keeps Antigravity working while a live background shell command runs unless rate-limited', () => {
    const agyObs: PaneObservation = {
      probeStatus: 'ok',
      pane: 'agent',
      provider: 'antigravity',
      incarnation: INC_1,
      processStartedAt: T0,
      logStatus: 'ok',
      session: { provider: 'antigravity', sessionId: 'conv-1', model: 'gemini-4-neon-xhigh' },
      turn: {
        id: 'conv-1:12',
        state: 'ended',
        endReason: 'normal',
        startedAt: T0,
        updatedAt: T_END,
        endedAt: T_END,
        initiatedBy: 'human'
      },
      background: { shells: 1 }
    }
    const runningBg = reconcilePaneObservation(createEmptyNodeState('n1', T0), agyObs, {}, T_END + 30_000)
    expect(runningBg.lifecycle).toBe('waiting')
    expect(deriveCanonicalNodeStatus(runningBg, T_END + 30_000).kind).toBe('waiting')
    expect(deriveCanonicalNodeStatus(runningBg, T_END + 30_000).reason).toBe('background command')
    expect(isCanonicalNodeUnread(runningBg)).toBe(false)

    const doneBg = reconcilePaneObservation(
      runningBg,
      { ...agyObs, background: { shells: 0 } },
      {},
      T_END + 60_000
    )
    expect(doneBg.lifecycle).toBe('done')
    expect(deriveCanonicalNodeStatus(doneBg, T_END + 60_000).kind).toBe('completed')
    expect(isCanonicalNodeUnread(doneBg)).toBe(true)
  })

  it('applies subagent ask overlay without erasing the finished parent turn endedAt', () => {
    const base = endedClaudeObs(INC_1)
    let s = reconcilePaneObservation(createEmptyNodeState('n1', T0), base, {}, T_END)
    s = reconcilePaneObservation(
      s,
      base,
      {
        inputOverlay: {
          incarnation: INC_1,
          turnId: 'sid-1:u1',
          inputKind: 'approval',
          inputSource: 'subagent',
          subagentId: 'child-7',
          pendingId: 'pend-child',
          reason: 'Subagent Bash',
          at: T_END + 5_000
        }
      },
      T_END + 5_000
    )
    expect(deriveCanonicalNodeStatus(s, T_END + 6_000).kind).toBe('blocked')
    expect(s.turn.endedAt).toBe(T_END)

    // Clearing the subagent overlay restores the exact original ended turn timestamp.
    s = reconcilePaneObservation(s, base, {}, T_END + 10_000)
    expect(deriveCanonicalNodeStatus(s, T_END + 10_000).kind).toBe('completed')
    expect(s.turn.endedAt).toBe(T_END)
  })

  it('honors optimistic pending turn hint only within 5s for the matching incarnation', () => {
    const base = endedClaudeObs(INC_1)
    const prev = reconcilePaneObservation(createEmptyNodeState('n1', T0), base, {}, T_END)
    const hint = { incarnation: INC_1, afterTurnId: 'sid-1:u1', at: T_END + 10_000, initiatedBy: 'human' as const }
    const fresh = reconcilePaneObservation(prev, base, { pendingTurnHint: hint }, T_END + 12_000)
    expect(fresh.turn.state).toBe('working')
    const expired = reconcilePaneObservation(prev, base, { pendingTurnHint: hint }, T_END + 16_000)
    expect(expired.turn.state).toBe('ended')
  })

  it('never coerces an unreadable probe to dead or idle', () => {
    const prev = reconcilePaneObservation(createEmptyNodeState('n1', T0), endedClaudeObs(INC_1), {}, T_END)
    const next = reconcilePaneObservation(
      prev,
      { probeStatus: 'unreadable', detail: 'tmux timed out' },
      {},
      T_END + 30_000
    )
    expect(next.process.status).toBe('running')
    expect(next.observation.status).toBe('unreadable')
    expect(deriveCanonicalNodeStatus(next, T_END + 30_000).stale).toBe(true)
  })

  it('tracks seen, pinUnread, urgent, and human initiation cleanly', () => {
    let s: CanonicalNodeState = applyRecordUserInput(createEmptyNodeState('n1', T0), T_END - 4_000)
    s = reconcilePaneObservation(s, endedClaudeObs(INC_1, 'sid-1', 'u1'), {}, T_END)
    expect(s.turn.initiatedBy).toBe('human')
    expect(isCanonicalNodeUnread(s)).toBe(true)

    s = applyMarkSeen(s, 'sid-1:u1', T_END + 1_000)
    expect(isCanonicalNodeUnread(s)).toBe(false)

    s = applyPinUnread(s, 'sid-1:u1')
    expect(isCanonicalNodeUnread(s)).toBe(true)

    s = applyMarkSeen(s, 'sid-1:u1', T_END + 2_000)
    expect(isCanonicalNodeUnread(s)).toBe(false)

    // New turn automatically becomes unread and derives `done` lifecycle.
    s = reconcilePaneObservation(s, endedClaudeObs(INC_1, 'sid-1', 'u2'), {}, T_END + 60_000)
    expect(isCanonicalNodeUnread(s)).toBe(true)
    expect(s.unread).toBe(true)
    expect(deriveCanonicalLifecycle(s)).toBe('done')
    expect(canonicalStatesEqual(s, { ...s, rev: s.rev + 99 })).toBe(true)
  })
})
