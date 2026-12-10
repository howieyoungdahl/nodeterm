// Canonical, server-owned session state for a terminal node (v2).
//
// Five orthogonal axes replace the collapsed `AgentState` + sidecar booleans:
//   1. `process`     — OS / tmux fact keyed by Linux incarnation `(pid, startTicks)`.
//   2. `session`     — bound conversation identity, account, model, and context-window tokens.
//   3. `turn`        — latest top-level conversation turn read from ordered provider disk logs.
//   4. `background`  — concurrent subagents, live child shells, and detached schedules.
//   5. `attention`   — server-persisted read/pin/urgent cursor keyed by exact `turn.id`.
//
// Pure and I/O-free so core, server, main, and renderer share the exact same contract and
// derivation functions without drifting copies.

import type { AgentId } from './agents/config'
import {
  NODE_STATUS_PRESENTATION,
  NODE_STATUS_STALE_MS,
  formatStatusAge,
  truncateReason,
  type NodeStatusKind,
  type NodeStatusView
} from './node-status'
import type { ObservedClaudeAccount } from './types'

export const CANONICAL_NODE_STATE_VERSION = 2 as const
export const DISK_BACKED_PROVIDERS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'antigravity'
])
/** Max lifetime of an optimistic UserPromptSubmit turn hint waiting for disk flush. */
export const OPTIMISTIC_TURN_TTL_MS = 5_000
/** Window before a turn start in which a human keyboard stamp attributes the turn to the user. */
export const HUMAN_INPUT_MATCH_BEFORE_MS = 15_000
/** Tolerance after a turn start for clock skew / buffered flush of the typing stamp. */
export const HUMAN_INPUT_MATCH_AFTER_MS = 2_000

export type CanonicalProvider = AgentId | 'antigravity'

export interface ProcessIncarnation {
  pid: number
  /** Linux `/proc/<pid>/stat` field 22 (`starttime`), preventing PID-reuse collisions. */
  startTicks: string
}

export interface CanonicalProcessState {
  status: 'none' | 'shell' | 'running' | 'exited' | 'dead'
  provider?: CanonicalProvider
  incarnation?: ProcessIncarnation
  /** Effective provider config dir resolved from process environment (never a symlinked log path). */
  configDir?: string
  startedAt?: number
  endedAt?: number
  lastExit?: 'clean' | 'unexpected'
}

export interface CanonicalSessionState {
  provider: CanonicalProvider
  sessionId: string
  account?: ObservedClaudeAccount
  model?: string
  modelLabel?: string
  usedTokens?: number
  windowTokens?: number
  title?: string
}

export type CanonicalTurnEndReason = 'normal' | 'interrupted' | 'limit' | 'error'
export type CanonicalTurnInitiator = 'human' | 'agent' | 'unknown'

export interface CanonicalTurnState {
  /** Monotonic/stable identifier for the top-level turn (`${sessionId}:${anchor}`). */
  id?: string
  state: 'none' | 'working' | 'needs_input' | 'ended'
  phase?: 'compacting'
  inputKind?: 'approval' | 'question'
  inputSource?: 'main' | 'subagent'
  /** Ephemeral held permission-hook ticket; stripped immediately when the process stops or advances. */
  pendingId?: string
  reason?: string
  endReason?: CanonicalTurnEndReason
  resetsAt?: number
  startedAt?: number
  updatedAt?: number
  endedAt?: number
  initiatedBy: CanonicalTurnInitiator
  /** Plain preview of what the assistant actually replied; external triage must never overwrite this. */
  lastReplyPreview?: string
}

export interface CanonicalBackgroundState {
  subagents: number
  shells: number
  schedules: number
}

export interface CanonicalAttentionState {
  seenTurnId?: string
  seenAt?: number
  pinnedUnreadTurnId?: string
  lastUserInputAt?: number
  urgent: boolean
}

export interface CanonicalObservationState {
  status: 'ok' | 'stale' | 'unreadable'
  observedAt: number
  detail?: string
}

export interface CanonicalNodeState {
  nodeId: string
  rev: number
  process: CanonicalProcessState
  session?: CanonicalSessionState
  turn: CanonicalTurnState
  background: CanonicalBackgroundState
  attention: CanonicalAttentionState
  observation: CanonicalObservationState
  /** Set only on explicit Eco hibernation so the resulting clean exit stays distinct from a crash. */
  hibernatedSessionId?: string
}

export interface CanonicalNodeStateSnapshot {
  v: typeof CANONICAL_NODE_STATE_VERSION
  rev: number
  generatedAt: number
  nodes: Record<string, CanonicalNodeState>
}

export interface CanonicalNodeStatePatch {
  v: typeof CANONICAL_NODE_STATE_VERSION
  rev: number
  updated: CanonicalNodeState[]
  removed: string[]
}

/** Result produced by observing one tmux pane and its outermost agent's local disk state. */
export type PaneObservation =
  | {
      probeStatus: 'unreadable'
      detail: string
    }
  | {
      probeStatus: 'ok'
      pane: 'missing' | 'dead' | 'shell'
    }
  | {
      probeStatus: 'ok'
      pane: 'agent'
      provider: CanonicalProvider
      incarnation: ProcessIncarnation
      configDir?: string
      processStartedAt?: number
      /** Optional resume UUID read off argv strictly while waiting for the session file to appear. */
      resumeSessionId?: string
      logStatus: 'ok'
      logFingerprint?: string
      session: CanonicalSessionState
      turn: CanonicalTurnState
      background?: Partial<CanonicalBackgroundState>
    }
  | {
      probeStatus: 'ok'
      pane: 'agent'
      provider: CanonicalProvider
      incarnation: ProcessIncarnation
      configDir?: string
      processStartedAt?: number
      resumeSessionId?: string
      logStatus: 'unbound' | 'unreadable'
      session?: Partial<CanonicalSessionState> & { provider: CanonicalProvider; sessionId: string }
      detail?: string
    }

/** Ephemeral hook-derived hints scoped strictly to one live process incarnation. */
export interface PendingTurnHint {
  incarnation: ProcessIncarnation
  afterTurnId?: string
  at: number
  initiatedBy: CanonicalTurnInitiator
}

export interface InputOverlay {
  incarnation: ProcessIncarnation
  turnId?: string
  logFingerprint?: string
  inputKind: 'approval' | 'question'
  inputSource: 'main' | 'subagent'
  subagentId?: string
  pendingId?: string
  reason?: string
  at: number
}

export interface FallbackHookState {
  incarnation?: ProcessIncarnation
  session?: CanonicalSessionState
  turn: CanonicalTurnState
}

export interface ReconciliationOverlays {
  /** True when the previous running incarnation emitted a verified own-session `SessionEnd`. */
  cleanExitForPrevIncarnation?: boolean
  pendingTurnHint?: PendingTurnHint
  inputOverlay?: InputOverlay
  lastProgrammaticSendAt?: number
  /** Tracked active recurring schedule count from hook events. */
  schedules?: number
  /** Thin hook-only state for providers without disk-backed adapters (Gemini, Copilot, Grok). */
  fallbackHookState?: FallbackHookState
}

export const EMPTY_TURN: CanonicalTurnState = Object.freeze({
  state: 'none',
  initiatedBy: 'unknown'
})

export const EMPTY_BACKGROUND: CanonicalBackgroundState = Object.freeze({
  subagents: 0,
  shells: 0,
  schedules: 0
})

export function createEmptyNodeState(nodeId: string, now: number): CanonicalNodeState {
  return {
    nodeId,
    rev: 0,
    process: { status: 'none' },
    turn: { ...EMPTY_TURN },
    background: { ...EMPTY_BACKGROUND },
    attention: { urgent: false },
    observation: { status: 'ok', observedAt: now }
  }
}

export function sameIncarnation(
  a: ProcessIncarnation | undefined,
  b: ProcessIncarnation | undefined
): boolean {
  if (!a || !b) return false
  return a.pid === b.pid && a.startTicks === b.startTicks
}

function resolveInitiatedBy(
  prevTurn: CanonicalTurnState,
  nextTurn: CanonicalTurnState,
  lastUserInputAt: number | undefined,
  lastProgrammaticSendAt: number | undefined
): CanonicalTurnInitiator {
  if (nextTurn.state === 'none') return 'unknown'
  if (nextTurn.initiatedBy !== 'unknown') return nextTurn.initiatedBy
  if (prevTurn.id && nextTurn.id && prevTurn.id === nextTurn.id && prevTurn.initiatedBy !== 'unknown') {
    return prevTurn.initiatedBy
  }
  const anchor = nextTurn.startedAt
  if (typeof anchor !== 'number' || !Number.isFinite(anchor)) return 'unknown'
  const humanMatches =
    typeof lastUserInputAt === 'number' &&
    lastUserInputAt >= anchor - HUMAN_INPUT_MATCH_BEFORE_MS &&
    lastUserInputAt <= anchor + HUMAN_INPUT_MATCH_AFTER_MS
  const agentMatches =
    typeof lastProgrammaticSendAt === 'number' &&
    lastProgrammaticSendAt >= anchor - HUMAN_INPUT_MATCH_BEFORE_MS &&
    lastProgrammaticSendAt <= anchor + HUMAN_INPUT_MATCH_AFTER_MS
  if (humanMatches && agentMatches) {
    return (lastUserInputAt as number) >= (lastProgrammaticSendAt as number) ? 'human' : 'agent'
  }
  if (humanMatches) return 'human'
  if (agentMatches) return 'agent'
  return 'unknown'
}

function stripPendingId(turn: CanonicalTurnState): CanonicalTurnState {
  if (turn.pendingId === undefined) return turn
  const copy = { ...turn }
  delete copy.pendingId
  return copy
}

function cleanTurn(turn: CanonicalTurnState): CanonicalTurnState {
  const out: CanonicalTurnState = {
    state: turn.state,
    initiatedBy: turn.initiatedBy
  }
  if (turn.id !== undefined) out.id = turn.id
  if (turn.phase !== undefined && turn.state === 'working') out.phase = turn.phase
  if (turn.state === 'needs_input') {
    if (turn.inputKind !== undefined) out.inputKind = turn.inputKind
    if (turn.inputSource !== undefined) out.inputSource = turn.inputSource
    if (turn.pendingId !== undefined && turn.inputKind === 'approval') out.pendingId = turn.pendingId
  }
  if (turn.reason !== undefined && (turn.state === 'needs_input' || turn.endReason === 'error' || turn.endReason === 'limit')) {
    out.reason = turn.reason
  }
  if (turn.state === 'ended' || (turn.state === 'needs_input' && turn.inputSource === 'subagent')) {
    if (turn.endReason !== undefined) out.endReason = turn.endReason
    if (turn.resetsAt !== undefined && turn.endReason === 'limit') out.resetsAt = turn.resetsAt
    if (turn.endedAt !== undefined) out.endedAt = turn.endedAt
  }
  if (turn.startedAt !== undefined) out.startedAt = turn.startedAt
  if (turn.updatedAt !== undefined) out.updatedAt = turn.updatedAt
  if (turn.lastReplyPreview !== undefined) out.lastReplyPreview = turn.lastReplyPreview
  return out
}

function cleanSession(session: CanonicalSessionState): CanonicalSessionState {
  const out: CanonicalSessionState = {
    provider: session.provider,
    sessionId: session.sessionId
  }
  if (session.account !== undefined) out.account = session.account
  if (session.model !== undefined) out.model = session.model
  if (session.modelLabel !== undefined) out.modelLabel = session.modelLabel
  if (session.usedTokens !== undefined) out.usedTokens = session.usedTokens
  if (session.windowTokens !== undefined) out.windowTokens = session.windowTokens
  if (session.title !== undefined) out.title = session.title
  return out
}

function exitKindForStop(
  prev: CanonicalNodeState,
  overlays: ReconciliationOverlays
): 'clean' | 'unexpected' {
  if (prev.hibernatedSessionId && prev.session?.sessionId === prev.hibernatedSessionId) {
    return 'clean'
  }
  if (overlays.cleanExitForPrevIncarnation) return 'clean'
  return 'unexpected'
}

/**
 * Total, deterministic transition function producing the next canonical `NodeState` from the prior
 * persisted state, one pane/log observation, and ephemeral incarnation-scoped hook hints.
 */
export function reconcilePaneObservation(
  prev: CanonicalNodeState,
  obs: PaneObservation,
  overlays: ReconciliationOverlays,
  now: number
): CanonicalNodeState {
  const schedules = overlays.schedules ?? prev.background.schedules

  if (obs.probeStatus === 'unreadable') {
    return {
      ...prev,
      observation: {
        status: 'unreadable',
        observedAt: now,
        ...(obs.detail ? { detail: obs.detail } : {})
      }
    }
  }

  if (obs.pane !== 'agent') {
    const wasRunning = prev.process.status === 'running'
    const nextStatus = obs.pane === 'shell' ? 'shell' : 'dead'
    const hasHistory = wasRunning || prev.session !== undefined || prev.process.status === 'exited' || prev.process.status === 'dead'
    const process: CanonicalProcessState = hasHistory
      ? {
          status: nextStatus,
          ...(prev.process.provider ? { provider: prev.process.provider } : {}),
          ...(wasRunning
            ? { endedAt: now, lastExit: exitKindForStop(prev, overlays) }
            : {
                ...(prev.process.endedAt !== undefined
                  ? { endedAt: prev.process.endedAt }
                  : nextStatus === 'dead'
                    ? { endedAt: now }
                    : {}),
                ...(prev.process.lastExit ? { lastExit: prev.process.lastExit } : {})
              })
        }
      : { status: nextStatus }
    return {
      ...prev,
      process,
      turn: cleanTurn(stripPendingId(prev.turn)),
      background: { subagents: 0, shells: 0, schedules },
      observation: { status: 'ok', observedAt: now }
    }
  }

  // `obs.pane === 'agent'`
  const providerChanged = prev.process.provider !== undefined && prev.process.provider !== obs.provider
  const incarnationChanged = providerChanged || !sameIncarnation(prev.process.incarnation, obs.incarnation)
  const process: CanonicalProcessState = {
    status: 'running',
    provider: obs.provider,
    incarnation: obs.incarnation,
    ...(obs.configDir ? { configDir: obs.configDir } : {}),
    startedAt: obs.processStartedAt ?? (incarnationChanged ? now : prev.process.startedAt ?? now)
  }

  let session: CanonicalSessionState | undefined = prev.session
  let turn: CanonicalTurnState = prev.turn
  let background: CanonicalBackgroundState = {
    subagents: 0,
    shells: 0,
    schedules
  }
  let observation: CanonicalObservationState = { status: 'ok', observedAt: now }

  if (obs.logStatus === 'ok') {
    const sameSession =
      prev.session?.provider === obs.session.provider &&
      prev.session?.sessionId === obs.session.sessionId
    session = cleanSession({
      ...obs.session,
      ...(obs.session.title === undefined && sameSession && prev.session?.title
        ? { title: prev.session.title }
        : {}),
      ...(obs.session.account === undefined && sameSession && prev.session?.account
        ? { account: prev.session.account }
        : {})
    })
    const initiatedBy = resolveInitiatedBy(
      sameSession ? prev.turn : EMPTY_TURN,
      obs.turn,
      prev.attention.lastUserInputAt,
      overlays.lastProgrammaticSendAt
    )
    turn = { ...obs.turn, initiatedBy }
    background = {
      subagents: Math.max(0, obs.background?.subagents ?? 0),
      shells: Math.max(0, obs.background?.shells ?? 0),
      schedules
    }
  } else if (obs.logStatus === 'unbound') {
    if (!DISK_BACKED_PROVIDERS.has(obs.provider) && overlays.fallbackHookState) {
      const fb = overlays.fallbackHookState
      if (!fb.incarnation || sameIncarnation(fb.incarnation, obs.incarnation)) {
        session = fb.session ? cleanSession(fb.session) : undefined
        turn = { ...fb.turn }
      } else if (providerChanged) {
        session = undefined
        turn = { ...EMPTY_TURN }
      }
    } else if (providerChanged) {
      session = undefined
      turn = { ...EMPTY_TURN }
    } else if (incarnationChanged) {
      const resumingSame =
        obs.resumeSessionId !== undefined &&
        prev.session?.provider === obs.provider &&
        prev.session?.sessionId === obs.resumeSessionId
      if (!resumingSame) {
        session = undefined
        turn = { ...EMPTY_TURN }
      }
    }
  } else {
    // `obs.logStatus === 'unreadable'`
    const switchedSession =
      providerChanged ||
      (obs.session !== undefined &&
        (prev.session?.provider !== obs.session.provider ||
          prev.session?.sessionId !== obs.session.sessionId))
    if (switchedSession) {
      session = obs.session ? cleanSession(obs.session) : undefined
      turn = { ...EMPTY_TURN }
    }
    observation = {
      status: 'unreadable',
      observedAt: now,
      ...(obs.detail ? { detail: obs.detail } : {})
    }
  }

  // Apply short-lived optimistic UserPromptSubmit turn hint strictly for this incarnation.
  const hint = overlays.pendingTurnHint
  if (
    hint &&
    sameIncarnation(hint.incarnation, obs.incarnation) &&
    now - hint.at >= 0 &&
    now - hint.at <= OPTIMISTIC_TURN_TTL_MS &&
    turn.state !== 'working' &&
    hint.afterTurnId === turn.id
  ) {
    turn = {
      ...turn,
      state: 'working',
      startedAt: hint.at,
      updatedAt: hint.at,
      initiatedBy: hint.initiatedBy !== 'unknown' ? hint.initiatedBy : turn.initiatedBy
    }
  }

  // Apply live ephemeral permission/question overlay strictly for this incarnation & turn.
  const overlay = overlays.inputOverlay
  const currentFingerprint = obs.logStatus === 'ok' ? obs.logFingerprint : undefined
  if (
    overlay &&
    sameIncarnation(overlay.incarnation, obs.incarnation) &&
    turn.state !== 'needs_input' &&
    (overlay.turnId === undefined || overlay.turnId === turn.id) &&
    (overlay.inputSource === 'subagent' ||
      turn.state !== 'ended' ||
      (currentFingerprint !== undefined && currentFingerprint === overlay.logFingerprint))
  ) {
    turn = {
      ...turn,
      state: 'needs_input',
      inputKind: overlay.inputKind,
      inputSource: overlay.inputSource,
      ...(overlay.pendingId && overlay.inputKind === 'approval' ? { pendingId: overlay.pendingId } : {}),
      ...(overlay.reason ? { reason: overlay.reason } : {}),
      updatedAt: overlay.at
    }
  }

  const next: CanonicalNodeState = {
    nodeId: prev.nodeId,
    rev: prev.rev,
    process,
    ...(session ? { session } : {}),
    turn: cleanTurn(turn),
    background,
    attention: prev.attention,
    observation
  }
  return next
}

export function applyMarkSeen(
  state: CanonicalNodeState,
  turnId: string | undefined,
  now: number
): CanonicalNodeState {
  const target = turnId ?? state.turn.id
  const nextPinned =
    state.attention.pinnedUnreadTurnId &&
    (!target || state.attention.pinnedUnreadTurnId === target)
      ? undefined
      : state.attention.pinnedUnreadTurnId
  const nextSeenTurnId = target ?? state.attention.seenTurnId
  const nextSeenAt = Math.max(state.attention.seenAt ?? 0, now)
  if (
    nextSeenTurnId === state.attention.seenTurnId &&
    nextPinned === state.attention.pinnedUnreadTurnId &&
    state.attention.seenAt === nextSeenAt
  ) {
    return state
  }
  return {
    ...state,
    attention: {
      urgent: state.attention.urgent,
      ...(nextSeenTurnId !== undefined ? { seenTurnId: nextSeenTurnId } : {}),
      seenAt: nextSeenAt,
      ...(nextPinned !== undefined ? { pinnedUnreadTurnId: nextPinned } : {}),
      ...(state.attention.lastUserInputAt !== undefined
        ? { lastUserInputAt: state.attention.lastUserInputAt }
        : {})
    }
  }
}

export function applyPinUnread(
  state: CanonicalNodeState,
  turnId: string | undefined
): CanonicalNodeState {
  const target = turnId ?? state.turn.id
  if (!target) {
    if (state.attention.seenAt === undefined && state.attention.seenTurnId === undefined) return state
    return {
      ...state,
      attention: {
        urgent: state.attention.urgent,
        ...(state.attention.lastUserInputAt !== undefined
          ? { lastUserInputAt: state.attention.lastUserInputAt }
          : {})
      }
    }
  }
  const nextSeenTurnId = state.attention.seenTurnId === target ? undefined : state.attention.seenTurnId
  if (
    state.attention.pinnedUnreadTurnId === target &&
    nextSeenTurnId === state.attention.seenTurnId &&
    state.attention.seenAt === undefined
  ) {
    return state
  }
  return {
    ...state,
    attention: {
      urgent: state.attention.urgent,
      ...(nextSeenTurnId !== undefined ? { seenTurnId: nextSeenTurnId } : {}),
      pinnedUnreadTurnId: target,
      ...(state.attention.lastUserInputAt !== undefined
        ? { lastUserInputAt: state.attention.lastUserInputAt }
        : {})
    }
  }
}

export function applySetUrgent(state: CanonicalNodeState, urgent: boolean): CanonicalNodeState {
  if (state.attention.urgent === urgent) return state
  return {
    ...state,
    attention: { ...state.attention, urgent }
  }
}

export function applyRecordUserInput(state: CanonicalNodeState, now: number): CanonicalNodeState {
  const nextAt = Math.max(state.attention.lastUserInputAt ?? 0, now)
  if (state.attention.lastUserInputAt === nextAt) return state
  return {
    ...state,
    attention: { ...state.attention, lastUserInputAt: nextAt }
  }
}

/** Whether Antigravity has a live background shell command keeping its turn actively waiting to resume. */
export function hasAutoWakingBackgroundWork(state: CanonicalNodeState): boolean {
  return (
    state.process.status === 'running' &&
    state.session?.provider === 'antigravity' &&
    state.turn.state === 'ended' &&
    state.turn.endReason !== 'limit' &&
    state.background.shells > 0
  )
}

/**
 * Single unread predicate across canvas, Lanes board, Attention Rail, and external consumers.
 * Every non-interrupted ended turn stays unread until its exact `turn.id` matches `seenTurnId`
 * (or again if explicitly pinned unread).
 */
export function isCanonicalNodeUnread(state: CanonicalNodeState): boolean {
  if (state.turn.state === 'working' || state.turn.state === 'needs_input') return false
  if (hasAutoWakingBackgroundWork(state)) return false
  if (state.turn.state !== 'ended' || !state.turn.id) return false
  if (state.turn.endReason === 'interrupted') return false
  if (state.attention.pinnedUnreadTurnId === state.turn.id) return true
  return state.attention.seenTurnId !== state.turn.id
}

/** Primary turn timestamp (ms epoch) used for Lanes sorting. */
export function canonicalTurnClockMs(state: CanonicalNodeState): number | undefined {
  if (state.turn.state === 'ended') return state.turn.endedAt ?? state.turn.updatedAt
  if (state.turn.state === 'working' || state.turn.state === 'needs_input') {
    return state.turn.updatedAt ?? state.turn.startedAt
  }
  return undefined
}

/** Structural comparison ignoring `rev` and heartbeat-only `observation.observedAt` refreshes. */
export function canonicalStatesEqual(a: CanonicalNodeState, b: CanonicalNodeState): boolean {
  if (a === b) return true
  if (
    a.nodeId !== b.nodeId ||
    a.hibernatedSessionId !== b.hibernatedSessionId ||
    a.observation.status !== b.observation.status ||
    a.observation.detail !== b.observation.detail
  ) {
    return false
  }
  return (
    a.process.status === b.process.status &&
    a.process.provider === b.process.provider &&
    sameIncarnation(a.process.incarnation, b.process.incarnation) ===
      Boolean(a.process.incarnation || b.process.incarnation) &&
    a.process.configDir === b.process.configDir &&
    a.process.startedAt === b.process.startedAt &&
    a.process.endedAt === b.process.endedAt &&
    a.process.lastExit === b.process.lastExit &&
    a.session?.provider === b.session?.provider &&
    a.session?.sessionId === b.session?.sessionId &&
    a.session?.account?.configDir === b.session?.account?.configDir &&
    a.session?.account?.accountId === b.session?.account?.accountId &&
    a.session?.account?.known === b.session?.account?.known &&
    a.session?.model === b.session?.model &&
    a.session?.modelLabel === b.session?.modelLabel &&
    a.session?.usedTokens === b.session?.usedTokens &&
    a.session?.windowTokens === b.session?.windowTokens &&
    a.session?.title === b.session?.title &&
    a.turn.id === b.turn.id &&
    a.turn.state === b.turn.state &&
    a.turn.phase === b.turn.phase &&
    a.turn.inputKind === b.turn.inputKind &&
    a.turn.inputSource === b.turn.inputSource &&
    a.turn.pendingId === b.turn.pendingId &&
    a.turn.reason === b.turn.reason &&
    a.turn.endReason === b.turn.endReason &&
    a.turn.resetsAt === b.turn.resetsAt &&
    a.turn.startedAt === b.turn.startedAt &&
    a.turn.updatedAt === b.turn.updatedAt &&
    a.turn.endedAt === b.turn.endedAt &&
    a.turn.initiatedBy === b.turn.initiatedBy &&
    a.turn.lastReplyPreview === b.turn.lastReplyPreview &&
    a.background.subagents === b.background.subagents &&
    a.background.shells === b.background.shells &&
    a.background.schedules === b.background.schedules &&
    a.attention.seenTurnId === b.attention.seenTurnId &&
    a.attention.seenAt === b.attention.seenAt &&
    a.attention.pinnedUnreadTurnId === b.attention.pinnedUnreadTurnId &&
    a.attention.lastUserInputAt === b.attention.lastUserInputAt &&
    a.attention.urgent === b.attention.urgent
  )
}

function ago(ms: number): string {
  const age = formatStatusAge(Math.max(0, ms))
  return age === 'now' ? 'just now' : `${age} ago`
}

function makeView(
  kind: NodeStatusKind,
  clockMs: number | undefined,
  freshnessMs: number | undefined,
  now: number,
  staleMs: number,
  unreadable: boolean,
  detail: string,
  reason = ''
): NodeStatusView {
  const ageMs = typeof clockMs === 'number' && Number.isFinite(clockMs) ? Math.max(0, now - clockMs) : null
  const checkMs = typeof freshnessMs === 'number' && Number.isFinite(freshnessMs) ? Math.max(0, now - freshnessMs) : ageMs
  const neverStale = kind === 'failed' || kind === 'exited' || kind === 'completed' || kind === 'limited'
  const stale = unreadable || (!neverStale && checkMs !== null && checkMs > staleMs)
  const parts = [detail]
  if (ageMs !== null) parts.push(`${kind === 'working' ? 'Started' : kind === 'completed' ? 'Finished' : 'Updated'} ${ago(ageMs)}.`)
  if (unreadable) parts.push('Session log could not be read on the latest check; showing last known state.')
  else if (stale) parts.push('Older than the freshness window; shown as stale, not current.')
  return {
    kind,
    ...NODE_STATUS_PRESENTATION[kind],
    ageMs,
    age: ageMs === null ? '' : formatStatusAge(ageMs),
    stale,
    reason: truncateReason(reason),
    detail: parts.join(' ')
  }
}

/** Single pure projection from canonical `NodeState` to the rendered `NodeStatusBadge` model. */
export function deriveCanonicalNodeStatus(
  state: CanonicalNodeState,
  now: number,
  staleMs: number = NODE_STATUS_STALE_MS
): NodeStatusView {
  const unreadable = state.observation.status === 'unreadable'
  const stopped =
    state.process.status === 'dead' ||
    state.process.status === 'shell' ||
    state.process.status === 'exited'

  if (
    stopped &&
    state.process.lastExit === 'unexpected' &&
    (state.turn.state === 'working' || state.turn.state === 'needs_input')
  ) {
    const label =
      state.turn.state === 'working'
        ? 'Exited while working.'
        : state.turn.inputKind === 'approval'
          ? 'Exited while waiting for approval.'
          : 'Exited while waiting for your answer.'
    return makeView(
      'failed',
      state.process.endedAt ?? state.turn.updatedAt,
      state.process.endedAt,
      now,
      staleMs,
      unreadable,
      label,
      state.turn.reason ?? label
    )
  }

  if (stopped && state.session) {
    const turnNote =
      typeof state.turn.endedAt === 'number'
        ? ` Last turn ended ${ago(Math.max(0, now - state.turn.endedAt))}.`
        : ''
    return makeView(
      'exited',
      state.process.endedAt ?? state.turn.endedAt,
      state.process.endedAt,
      now,
      staleMs,
      unreadable,
      `Exited: the agent ended its session.${turnNote}`
    )
  }

  if (state.turn.state === 'needs_input') {
    const isApproval = state.turn.inputKind === 'approval'
    const prefix = state.turn.inputSource === 'subagent' ? 'Subagent is waiting' : 'Waiting'
    const detail = isApproval
      ? `Blocked: ${prefix.toLowerCase()} on your approval.`
      : `${prefix} for your answer.`
    const clock = state.turn.updatedAt ?? state.turn.startedAt
    return makeView(
      isApproval ? 'blocked' : 'waiting',
      clock,
      clock,
      now,
      staleMs,
      unreadable,
      detail,
      state.turn.reason ?? ''
    )
  }

  if (state.turn.state === 'working') {
    const detail =
      state.turn.phase === 'compacting' ? 'Compacting conversation context.' : 'Working.'
    return makeView(
      'working',
      state.turn.startedAt ?? state.turn.updatedAt,
      state.turn.updatedAt ?? state.turn.startedAt,
      now,
      staleMs,
      unreadable,
      detail
    )
  }

  if (hasAutoWakingBackgroundWork(state)) {
    const n = state.background.shells
    return makeView(
      'working',
      state.turn.startedAt ?? state.turn.endedAt,
      state.turn.updatedAt ?? state.turn.endedAt,
      now,
      staleMs,
      unreadable,
      `Running ${n} background command${n === 1 ? '' : 's'}.`
    )
  }

  if (state.turn.state === 'ended') {
    if (state.turn.endReason === 'limit') {
      return makeView(
        'limited',
        state.turn.endedAt ?? state.turn.updatedAt,
        state.turn.endedAt,
        now,
        staleMs,
        unreadable,
        'Stopped at the usage limit.',
        state.turn.reason ?? ''
      )
    }
    if (state.turn.endReason === 'error') {
      const reason = state.turn.reason || 'Turn ended with an error.'
      return makeView(
        'failed',
        state.turn.endedAt ?? state.turn.updatedAt,
        state.turn.endedAt,
        now,
        staleMs,
        unreadable,
        reason,
        reason
      )
    }
    const detail =
      state.turn.endReason === 'interrupted'
        ? 'Turn interrupted.'
        : 'Completed its turn.'
    return makeView(
      'completed',
      state.turn.endedAt ?? state.turn.updatedAt,
      state.turn.endedAt,
      now,
      staleMs,
      unreadable,
      detail
    )
  }

  if (state.process.status === 'running') {
    if (state.process.provider === 'antigravity' && (!state.session || unreadable)) {
      return makeView(
        'running',
        state.process.startedAt,
        state.process.startedAt,
        now,
        staleMs,
        unreadable,
        'Antigravity is running in this terminal. Turn status is unavailable.'
      )
    }
    return makeView(
      'idle',
      state.process.startedAt,
      state.process.startedAt,
      now,
      staleMs,
      unreadable,
      'Idle: session started, no turn yet.'
    )
  }

  return makeView(
    'unknown',
    undefined,
    undefined,
    now,
    staleMs,
    unreadable,
    state.observation.detail ?? 'Unknown: no status event has been received for this node.'
  )
}
