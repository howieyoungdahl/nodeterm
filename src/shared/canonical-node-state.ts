// Canonical, server-owned session state for a terminal node (v2).
//
// Five orthogonal facts plus two server-stamped projections (`lifecycle` and `unread`):
//   1. `process`     - OS/tmux fact keyed by Linux incarnation `(pid, startTicks)`.
//   2. `session`     - bound conversation identity, account, model, and context-window tokens.
//   3. `turn`        - latest top-level conversation turn read from ordered provider disk logs.
//   4. `background`  - active background shell commands and recurring schedules.
//   5. `attention`   - server-persisted read/pin cursor keyed by exact `turn.id`.
//
// Pure and I/O-free so core, server, main, and renderer share one contract without drifting copies.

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
export const DISK_BACKED_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex', 'antigravity'])
/** Max lifetime of an optimistic UserPromptSubmit turn hint waiting for disk flush. */
export const OPTIMISTIC_TURN_TTL_MS = 5_000
/** Window before a turn start in which a typing/send stamp attributes initiation. */
export const INPUT_MATCH_BEFORE_MS = 15_000
/** Tolerance after a turn start for clock skew or buffered flush of the stamp. */
export const INPUT_MATCH_AFTER_MS = 2_000

export type CanonicalProvider = AgentId | 'antigravity'
export type CanonicalLifecycle =
  | 'none'
  | 'starting'
  | 'idle'
  | 'working'
  | 'waiting'
  | 'done'
  | 'error'
  | 'stopped'
export type CanonicalTurnEndReason = 'normal' | 'interrupted' | 'limit' | 'error'
export type CanonicalTurnInitiator = 'human' | 'agent' | 'unknown'

export interface ProcessIncarnation {
  pid: number
  /** Linux `/proc/<pid>/stat` field 22 (`starttime`), preventing PID-reuse collisions. */
  startTicks: string
}

export interface CanonicalProcessState {
  status: 'none' | 'shell' | 'running' | 'dead'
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

export interface CanonicalTurnState {
  /** Stable identifier for the top-level turn (`${sessionId}:${anchor}`). */
  id?: string
  state: 'none' | 'working' | 'needs_input' | 'ended'
  inputKind?: 'approval' | 'question'
  inputSource?: 'main' | 'subagent'
  /** Ephemeral held permission-hook ticket; dropped when the process stops or advances. */
  pendingId?: string
  reason?: string
  endReason?: CanonicalTurnEndReason
  resetsAt?: number
  startedAt?: number
  updatedAt?: number
  endedAt?: number
  initiatedBy: CanonicalTurnInitiator
  /** Plain preview of the closing assistant reply; external triage must never overwrite this. */
  lastReplyPreview?: string
}

export interface CanonicalBackgroundState {
  shells: number
  schedules: number
}

export interface CanonicalAttentionState {
  seenTurnId?: string
  seenAt?: number
  pinnedUnreadTurnId?: string
  lastUserInputAt?: number
}

export interface CanonicalObservationState {
  status: 'ok' | 'unreadable'
  observedAt: number
  detail?: string
}

export interface CanonicalNodeState {
  nodeId: string
  rev: number
  lifecycle: CanonicalLifecycle
  unread: boolean
  process: CanonicalProcessState
  session?: CanonicalSessionState
  turn: CanonicalTurnState
  background: CanonicalBackgroundState
  attention: CanonicalAttentionState
  observation: CanonicalObservationState
}

export interface CanonicalNodeStateSnapshot {
  v: typeof CANONICAL_NODE_STATE_VERSION
  bootId: string
  rev: number
  generatedAt: number
  nodes: Record<string, CanonicalNodeState>
}

export interface CanonicalNodeStatePatch {
  v: typeof CANONICAL_NODE_STATE_VERSION
  bootId: string
  rev: number
  updated: CanonicalNodeState[]
  removed: string[]
}

/** Result produced by observing one tmux pane and its outermost agent's local disk state. */
export type PaneObservation =
  | { probeStatus: 'unreadable'; detail: string }
  | { probeStatus: 'ok'; pane: 'missing' | 'dead' | 'shell' }
  | {
      probeStatus: 'ok'
      pane: 'agent'
      provider: CanonicalProvider
      incarnation: ProcessIncarnation
      configDir?: string
      processStartedAt?: number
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
  cleanExitForPrevIncarnation?: boolean
  pendingTurnHint?: PendingTurnHint
  inputOverlay?: InputOverlay
  lastProgrammaticSendAt?: number
  schedules?: number
  fallbackHookState?: FallbackHookState
}

export const EMPTY_TURN: CanonicalTurnState = Object.freeze({ state: 'none', initiatedBy: 'unknown' })
export const EMPTY_BACKGROUND: CanonicalBackgroundState = Object.freeze({ shells: 0, schedules: 0 })

function compact<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out as T
}

export function sameIncarnation(a?: ProcessIncarnation, b?: ProcessIncarnation): boolean {
  return Boolean(a && b && a.pid === b.pid && a.startTicks === b.startTicks)
}

/** Attribute a turn starting at `anchor` ms to human typing or programmatic send within the match window. */
export function resolveTurnInitiator(
  anchor: number | undefined,
  lastUserInputAt: number | undefined,
  lastProgrammaticSendAt: number | undefined
): CanonicalTurnInitiator {
  if (typeof anchor !== 'number' || !Number.isFinite(anchor)) return 'unknown'
  const matches = (stamp: number | undefined): stamp is number =>
    typeof stamp === 'number' && stamp >= anchor - INPUT_MATCH_BEFORE_MS && stamp <= anchor + INPUT_MATCH_AFTER_MS
  const human = matches(lastUserInputAt)
  const agent = matches(lastProgrammaticSendAt)
  if (human && agent) return lastUserInputAt >= lastProgrammaticSendAt ? 'human' : 'agent'
  return human ? 'human' : agent ? 'agent' : 'unknown'
}

/** Whether a live agent closed its latest reply while background shell work it started is still running. */
export function hasBackgroundShells(
  state: Pick<CanonicalNodeState, 'process' | 'turn' | 'background'>
): boolean {
  return (
    state.process.status === 'running' &&
    state.turn.state === 'ended' &&
    state.turn.endReason !== 'limit' &&
    state.background.shells > 0
  )
}

/** Single unread predicate across canvas, Lanes board, Attention Rail, and external consumers. */
export function isCanonicalNodeUnread(
  state: Pick<CanonicalNodeState, 'process' | 'turn' | 'background' | 'attention'>
): boolean {
  if (state.turn.state !== 'ended' || !state.turn.id) return false
  if (state.turn.endReason === 'interrupted' || hasBackgroundShells(state)) return false
  if (state.attention.pinnedUnreadTurnId === state.turn.id) return true
  return state.attention.seenTurnId !== state.turn.id
}

/** Single top-level lifecycle classification derived deterministically from the orthogonal axes. */
export function deriveCanonicalLifecycle(
  state: Pick<CanonicalNodeState, 'process' | 'session' | 'turn' | 'background'>
): CanonicalLifecycle {
  const stopped = state.process.status === 'dead' || state.process.status === 'shell'
  if (
    stopped &&
    state.process.lastExit === 'unexpected' &&
    (state.turn.state === 'working' || state.turn.state === 'needs_input')
  ) {
    return 'error'
  }
  if (stopped) return state.session || state.turn.state !== 'none' ? 'stopped' : 'none'
  if (state.turn.state === 'needs_input') return 'waiting'
  if (state.turn.state === 'working') return 'working'
  if (hasBackgroundShells(state)) return 'waiting'
  if (state.turn.state === 'ended') {
    if (state.turn.endReason === 'limit') return 'waiting'
    if (state.turn.endReason === 'error') return 'error'
    return 'done'
  }
  if (state.process.status === 'running') return state.session ? 'idle' : 'starting'
  return 'none'
}

function cleanTurn(turn: CanonicalTurnState, dropPending = false): CanonicalTurnState {
  const isNeedsInput = turn.state === 'needs_input'
  const keepEnd = turn.state === 'ended' || (isNeedsInput && turn.inputSource === 'subagent')
  return compact<CanonicalTurnState>({
    id: turn.id,
    state: turn.state,
    inputKind: isNeedsInput ? turn.inputKind : undefined,
    inputSource: isNeedsInput ? turn.inputSource : undefined,
    pendingId: isNeedsInput && turn.inputKind === 'approval' && !dropPending ? turn.pendingId : undefined,
    reason: isNeedsInput || turn.endReason === 'error' || turn.endReason === 'limit' ? turn.reason : undefined,
    endReason: keepEnd ? turn.endReason : undefined,
    resetsAt: keepEnd && turn.endReason === 'limit' ? turn.resetsAt : undefined,
    startedAt: turn.startedAt,
    updatedAt: turn.updatedAt,
    endedAt: keepEnd ? turn.endedAt : undefined,
    initiatedBy: turn.initiatedBy,
    lastReplyPreview: turn.lastReplyPreview
  })
}

function cleanSession(s: CanonicalSessionState): CanonicalSessionState {
  return compact<CanonicalSessionState>({
    provider: s.provider,
    sessionId: s.sessionId,
    account: s.account,
    model: s.model,
    modelLabel: s.modelLabel,
    usedTokens: s.usedTokens,
    windowTokens: s.windowTokens,
    title: s.title
  })
}

export function finalizeNodeState(
  draft: Omit<CanonicalNodeState, 'lifecycle' | 'unread'>
): CanonicalNodeState {
  const turn = cleanTurn(draft.turn)
  const attention = compact(draft.attention)
  const observation = compact(draft.observation)
  const base = compact({ ...draft, turn, attention, observation })
  return {
    ...base,
    lifecycle: deriveCanonicalLifecycle(base),
    unread: isCanonicalNodeUnread(base)
  }
}

export function createEmptyNodeState(nodeId: string, now: number): CanonicalNodeState {
  return finalizeNodeState({
    nodeId,
    rev: 0,
    process: { status: 'none' },
    turn: { ...EMPTY_TURN },
    background: { ...EMPTY_BACKGROUND },
    attention: {},
    observation: { status: 'ok', observedAt: now }
  })
}

/** Deterministic transition from prior state, one pane/log probe, and incarnation-scoped hook hints. */
export function reconcilePaneObservation(
  prev: CanonicalNodeState,
  obs: PaneObservation,
  overlays: ReconciliationOverlays,
  now: number
): CanonicalNodeState {
  const schedules = overlays.schedules ?? prev.background.schedules

  if (obs.probeStatus === 'unreadable') {
    return { ...prev, observation: compact({ status: 'unreadable', observedAt: now, detail: obs.detail }) }
  }

  if (obs.pane !== 'agent') {
    const wasRunning = prev.process.status === 'running'
    const status = obs.pane === 'shell' ? 'shell' : 'dead'
    const hasHistory = wasRunning || prev.session !== undefined || prev.process.status === 'dead'
    const process: CanonicalProcessState = hasHistory
      ? compact({
          status,
          provider: prev.process.provider,
          endedAt: wasRunning ? now : prev.process.endedAt ?? (status === 'dead' ? now : undefined),
          lastExit: wasRunning
            ? overlays.cleanExitForPrevIncarnation
              ? 'clean'
              : 'unexpected'
            : prev.process.lastExit
        })
      : { status }
    return finalizeNodeState({
      nodeId: prev.nodeId,
      rev: prev.rev,
      process,
      session: prev.session,
      turn: cleanTurn(prev.turn, true),
      background: { shells: 0, schedules },
      attention: prev.attention,
      observation: { status: 'ok', observedAt: now }
    })
  }

  const providerChanged = prev.process.provider !== undefined && prev.process.provider !== obs.provider
  const incarnationChanged = providerChanged || !sameIncarnation(prev.process.incarnation, obs.incarnation)
  const process = compact<CanonicalProcessState>({
    status: 'running',
    provider: obs.provider,
    incarnation: obs.incarnation,
    configDir: obs.configDir,
    startedAt: obs.processStartedAt ?? (incarnationChanged ? now : prev.process.startedAt ?? now)
  })

  let session = prev.session
  let turn = prev.turn
  let background: CanonicalBackgroundState = { shells: 0, schedules }
  let observation: CanonicalObservationState = { status: 'ok', observedAt: now }

  if (obs.logStatus === 'ok') {
    const sameSession = prev.session?.provider === obs.session.provider && prev.session?.sessionId === obs.session.sessionId
    session = cleanSession({
      ...obs.session,
      title: obs.session.title ?? (sameSession ? prev.session?.title : undefined),
      account: obs.session.account ?? (sameSession ? prev.session?.account : undefined)
    })
    const prevTurn = sameSession ? prev.turn : EMPTY_TURN
    const initiatedBy =
      obs.turn.state === 'none'
        ? 'unknown'
        : obs.turn.initiatedBy !== 'unknown'
          ? obs.turn.initiatedBy
          : prevTurn.id && obs.turn.id === prevTurn.id && prevTurn.startedAt === obs.turn.startedAt && prevTurn.initiatedBy !== 'unknown'
            ? prevTurn.initiatedBy
            : resolveTurnInitiator(obs.turn.startedAt, prev.attention.lastUserInputAt, overlays.lastProgrammaticSendAt)
    turn = { ...obs.turn, initiatedBy }
    background = { shells: Math.max(0, obs.background?.shells ?? 0), schedules }
  } else if (obs.logStatus === 'unbound') {
    const fb = !DISK_BACKED_PROVIDERS.has(obs.provider) ? overlays.fallbackHookState : undefined
    if (fb && (!fb.incarnation || sameIncarnation(fb.incarnation, obs.incarnation)) && (!fb.session || fb.session.provider === obs.provider)) {
      session = fb.session ? cleanSession(fb.session) : undefined
      turn = { ...fb.turn }
    } else if (
      providerChanged ||
      (incarnationChanged &&
        !(obs.resumeSessionId && prev.session?.provider === obs.provider && prev.session?.sessionId === obs.resumeSessionId))
    ) {
      session = undefined
      turn = { ...EMPTY_TURN }
    }
  } else {
    const switched =
      providerChanged ||
      (obs.session !== undefined &&
        (prev.session?.provider !== obs.session.provider || prev.session?.sessionId !== obs.session.sessionId))
    if (switched) {
      session = obs.session ? cleanSession(obs.session) : undefined
      turn = { ...EMPTY_TURN }
    }
    observation = compact({ status: 'unreadable', observedAt: now, detail: obs.detail })
  }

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

  const overlay = overlays.inputOverlay
  const fingerprint = obs.logStatus === 'ok' ? obs.logFingerprint : undefined
  const overlayPending = overlay?.inputKind === 'approval' ? overlay.pendingId : undefined
  const overlayDiffers =
    overlay !== undefined &&
    (turn.state !== 'needs_input' ||
      turn.pendingId !== overlayPending ||
      turn.inputKind !== overlay.inputKind ||
      turn.inputSource !== overlay.inputSource ||
      turn.reason !== overlay.reason)
  if (
    overlay &&
    sameIncarnation(overlay.incarnation, obs.incarnation) &&
    overlayDiffers &&
    (overlay.turnId === undefined || overlay.turnId === turn.id) &&
    (overlay.inputSource === 'subagent' ||
      turn.state !== 'ended' ||
      (fingerprint !== undefined && fingerprint === overlay.logFingerprint))
  ) {
    turn = {
      ...turn,
      state: 'needs_input',
      inputKind: overlay.inputKind,
      inputSource: overlay.inputSource,
      pendingId: overlay.inputKind === 'approval' ? overlay.pendingId : undefined,
      reason: overlay.reason,
      updatedAt: overlay.at
    }
  }

  return finalizeNodeState({ nodeId: prev.nodeId, rev: prev.rev, process, session, turn, background, attention: prev.attention, observation })
}

export function applyMarkSeen(state: CanonicalNodeState, turnId: string | undefined, now: number): CanonicalNodeState {
  const target = turnId ?? state.turn.id
  const pinnedUnreadTurnId =
    state.attention.pinnedUnreadTurnId && (!target || state.attention.pinnedUnreadTurnId === target)
      ? undefined
      : state.attention.pinnedUnreadTurnId
  const seenTurnId = target ?? state.attention.seenTurnId
  const seenAt = Math.max(state.attention.seenAt ?? 0, now)
  if (
    seenTurnId === state.attention.seenTurnId &&
    pinnedUnreadTurnId === state.attention.pinnedUnreadTurnId &&
    seenAt === state.attention.seenAt
  ) {
    return state
  }
  return finalizeNodeState({ ...state, attention: { ...state.attention, seenTurnId, seenAt, pinnedUnreadTurnId } })
}

export function applyPinUnread(state: CanonicalNodeState, turnId: string | undefined): CanonicalNodeState {
  const target = turnId ?? state.turn.id
  const seenTurnId = target && state.attention.seenTurnId !== target ? state.attention.seenTurnId : undefined
  if (
    state.attention.pinnedUnreadTurnId === target &&
    seenTurnId === state.attention.seenTurnId &&
    state.attention.seenAt === undefined
  ) {
    return state
  }
  return finalizeNodeState({
    ...state,
    attention: { lastUserInputAt: state.attention.lastUserInputAt, seenTurnId, pinnedUnreadTurnId: target }
  })
}

export function applyRecordUserInput(state: CanonicalNodeState, now: number): CanonicalNodeState {
  const lastUserInputAt = Math.max(state.attention.lastUserInputAt ?? 0, now)
  if (state.attention.lastUserInputAt === lastUserInputAt) return state
  return { ...state, attention: { ...state.attention, lastUserInputAt } }
}

/** Primary turn timestamp (ms epoch) used for Lanes sorting. */
export function canonicalTurnClockMs(state: CanonicalNodeState): number | undefined {
  if (state.turn.state === 'ended') return state.turn.endedAt ?? state.turn.updatedAt
  if (state.turn.state === 'working' || state.turn.state === 'needs_input') {
    return state.turn.updatedAt ?? state.turn.startedAt
  }
  return undefined
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const ak = Object.keys(ao).filter((k) => ao[k] !== undefined)
  const bk = Object.keys(bo).filter((k) => bo[k] !== undefined)
  if (ak.length !== bk.length) return false
  return ak.every((k) => Object.hasOwn(bo, k) && deepEqual(ao[k], bo[k]))
}

/** Structural comparison ignoring `rev` and heartbeat-only `observation.observedAt` refreshes. */
export function canonicalStatesEqual(a: CanonicalNodeState, b: CanonicalNodeState): boolean {
  if (a === b) return true
  return deepEqual(
    { ...a, rev: 0, observation: { ...a.observation, observedAt: 0 } },
    { ...b, rev: 0, observation: { ...b.observation, observedAt: 0 } }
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
  if (ageMs !== null) {
    parts.push(`${kind === 'working' ? 'Started' : kind === 'completed' ? 'Finished' : 'Updated'} ${ago(ageMs)}.`)
  }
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
  const stopped = state.process.status === 'dead' || state.process.status === 'shell'
  const lifecycle = deriveCanonicalLifecycle(state)

  switch (lifecycle) {
    case 'error': {
      if (stopped) {
        const label =
          state.turn.state === 'working'
            ? 'Exited while working.'
            : state.turn.inputKind === 'approval'
              ? 'Exited while waiting for approval.'
              : 'Exited while waiting for your answer.'
        return makeView('failed', state.process.endedAt ?? state.turn.updatedAt, state.process.endedAt, now, staleMs, unreadable, label, state.turn.reason ?? label)
      }
      const reason = state.turn.reason || 'Turn ended with an error.'
      return makeView('failed', state.turn.endedAt ?? state.turn.updatedAt, state.turn.endedAt, now, staleMs, unreadable, reason, reason)
    }
    case 'stopped': {
      const turnNote = typeof state.turn.endedAt === 'number' ? ` Last turn ended ${ago(Math.max(0, now - state.turn.endedAt))}.` : ''
      return makeView('exited', state.process.endedAt ?? state.turn.endedAt, state.process.endedAt, now, staleMs, unreadable, `Exited: the agent ended its session.${turnNote}`)
    }
    case 'waiting': {
      if (state.turn.state === 'needs_input') {
        const isApproval = state.turn.inputKind === 'approval'
        const prefix = state.turn.inputSource === 'subagent' ? 'Subagent is waiting' : 'Waiting'
        const detail = isApproval ? `Blocked: ${prefix.toLowerCase()} on your approval.` : `${prefix} for your answer.`
        const clock = state.turn.updatedAt ?? state.turn.startedAt
        return makeView(isApproval ? 'blocked' : 'waiting', clock, clock, now, staleMs, unreadable, detail, state.turn.reason ?? '')
      }
      if (hasBackgroundShells(state)) {
        const n = state.background.shells
        return makeView('waiting', state.turn.endedAt ?? state.turn.startedAt, unreadable ? state.observation.observedAt : now, now, staleMs, unreadable, `Waiting on ${n} background command${n === 1 ? '' : 's'}.`, 'background command')
      }
      return makeView('limited', state.turn.endedAt ?? state.turn.updatedAt, state.turn.endedAt, now, staleMs, unreadable, 'Stopped at the usage limit.', state.turn.reason ?? '')
    }
    case 'working':
      return makeView('working', state.turn.startedAt ?? state.turn.updatedAt, state.turn.updatedAt ?? state.turn.startedAt, now, staleMs, unreadable, 'Working.')
    case 'done': {
      const detail = state.turn.endReason === 'interrupted' ? 'Turn interrupted.' : 'Completed its turn.'
      return makeView('completed', state.turn.endedAt ?? state.turn.updatedAt, state.turn.endedAt, now, staleMs, unreadable, detail)
    }
    case 'starting':
      return makeView('running', state.process.startedAt, unreadable ? state.observation.observedAt : now, now, staleMs, unreadable, state.process.provider === 'antigravity' ? 'Antigravity is running in this terminal. Turn status is unavailable.' : 'Agent is starting; waiting for session log.')
    case 'idle':
      if (state.process.provider === 'antigravity' && unreadable) {
        return makeView('running', state.process.startedAt, state.process.startedAt, now, staleMs, true, 'Antigravity is running in this terminal. Turn status is unavailable.')
      }
      return makeView('idle', state.process.startedAt, state.process.startedAt, now, staleMs, unreadable, 'Idle: session started, no turn yet.')
    default:
      return makeView('unknown', undefined, undefined, now, staleMs, unreadable, state.observation.detail ?? 'Unknown: no status event has been received for this node.')
  }
}
