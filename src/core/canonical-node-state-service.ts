// Authoritative server-side runtime store for Canonical NodeState (v2).
//
// Owns:
//   - atomic disk persistence at `<dataDir>/node-state-v2.json` (7-day retention)
//   - one-time migration of `lastSeenAt` / `lastUserInputAt` from legacy `agent-status.json`
//   - single-flight periodic pane + disk observation (5 s sweep, coalesced 120 ms hook wake-ups)
//   - ephemeral incarnation-scoped hook hints (5 s optimistic pending turn, held approval ticket)
//   - monotonic patch emission whenever a node's semantic state actually changes

import fs from 'node:fs'
import path from 'node:path'
import type { NormalizedAgentEvent } from '../shared/agents/normalize'
import {
  CANONICAL_NODE_STATE_VERSION,
  DISK_BACKED_PROVIDERS,
  EMPTY_TURN,
  OPTIMISTIC_TURN_TTL_MS,
  applyMarkSeen,
  applyPinUnread,
  applyRecordUserInput,
  applySetUrgent,
  canonicalStatesEqual,
  createEmptyNodeState,
  reconcilePaneObservation,
  sameIncarnation,
  type CanonicalNodeState,
  type CanonicalNodeStatePatch,
  type CanonicalNodeStateSnapshot,
  type FallbackHookState,
  type InputOverlay,
  type PaneObservation,
  type PendingTurnHint,
  type ProcessIncarnation,
  type ReconciliationOverlays
} from '../shared/canonical-node-state'
import { writeFileAtomic } from './fs-atomic'
import type { LocalPaneDescriptor } from './node-state-adapters'

export const NODE_STATE_FILENAME = 'node-state-v2.json'
export const DEFAULT_SWEEP_MS = 5_000
export const HOOK_WAKE_DEBOUNCE_MS = 120
export const PERSIST_DEBOUNCE_MS = 250
export const NODE_STATE_RETENTION_MS = 7 * 24 * 60 * 60_000

interface NodeRuntime {
  state: CanonicalNodeState
  lastLogFingerprint?: string
  cleanExitIncarnation?: ProcessIncarnation
  pendingTurnHint?: PendingTurnHint
  inputOverlay?: InputOverlay
  lastProgrammaticSendAt?: number
  schedules: number
  codexBinding?: { sessionId: string; transcriptPath: string }
  claudeTranscriptHints: Map<string, string>
  fallbackHookState?: FallbackHookState
  /** Imported once from legacy `agent-status.json` so already-read threads do not flash unread on upgrade. */
  legacyLastSeenAt?: number
}

export interface CanonicalNodeStateServiceDeps {
  dataDir: string
  /** Lists active panes on the local tmux socket. Rejects on probe failure (never fakes `[]`). */
  listPanes(): Promise<LocalPaneDescriptor[]>
  observePane(pane: LocalPaneDescriptor): Promise<PaneObservation>
  /** Known terminal node ids in the workspace so missing panes stay represented honestly. */
  knownNodeIds?(): Iterable<string>
  onPatch?(patch: CanonicalNodeStatePatch): void
  now?(): number
  sweepMs?: number
  hookWakeMs?: number
  persistMs?: number
}

export interface CanonicalNodeStateService {
  start(): void
  stop(): void
  flush(): Promise<void>
  refreshNow(): Promise<void>
  snapshot(): CanonicalNodeStateSnapshot
  get(nodeId: string): CanonicalNodeState | undefined
  codexBindingFor(nodeId: string): { sessionId: string; transcriptPath: string } | undefined
  claudeTranscriptHintFor(nodeId: string, sessionId: string): string | undefined
  observeHookEvent(event: NormalizedAgentEvent, transcriptPath?: string): void
  observeTranscriptBinding(agentId: string, nodeId: string, sessionId: string, transcriptPath: string): void
  markSeen(nodeId: string, turnId?: string): CanonicalNodeState | undefined
  pinUnread(nodeId: string, turnId?: string): CanonicalNodeState | undefined
  setUrgent(nodeId: string, urgent: boolean): CanonicalNodeState | undefined
  recordUserInput(nodeId: string): void
  recordProgrammaticSend(nodeId: string): void
  recordHibernated(nodeId: string, sessionId: string | undefined): void
  clearPendingApproval(nodeId: string, pendingId: string): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validLoadedState(raw: unknown, fallbackId: string, now: number): CanonicalNodeState | null {
  if (!isRecord(raw)) return null
  const nodeId = typeof raw.nodeId === 'string' && raw.nodeId ? raw.nodeId : fallbackId
  if (!isRecord(raw.process) || !isRecord(raw.turn) || !isRecord(raw.attention)) return null
  const processStatus = raw.process.status
  if (
    processStatus !== 'none' &&
    processStatus !== 'shell' &&
    processStatus !== 'running' &&
    processStatus !== 'exited' &&
    processStatus !== 'dead'
  ) {
    return null
  }
  const turnState = raw.turn.state
  if (
    turnState !== 'none' &&
    turnState !== 'working' &&
    turnState !== 'needs_input' &&
    turnState !== 'ended'
  ) {
    return null
  }
  const base = createEmptyNodeState(nodeId, now)
  const bg = isRecord(raw.background) ? raw.background : {}
  const obs = isRecord(raw.observation) ? raw.observation : {}
  const turn = { ...base.turn, ...(raw.turn as unknown as CanonicalNodeState['turn']) }
  // Ephemeral held approval tickets never survive a process restart without re-confirmation.
  delete turn.pendingId
  return {
    nodeId,
    rev: typeof raw.rev === 'number' && Number.isFinite(raw.rev) ? raw.rev : 0,
    process: { ...(raw.process as unknown as CanonicalNodeState['process']) },
    ...(isRecord(raw.session) &&
    typeof raw.session.provider === 'string' &&
    typeof raw.session.sessionId === 'string'
      ? { session: { ...(raw.session as unknown as NonNullable<CanonicalNodeState['session']>) } }
      : {}),
    turn,
    background: {
      subagents: typeof bg.subagents === 'number' && bg.subagents > 0 ? bg.subagents : 0,
      shells: typeof bg.shells === 'number' && bg.shells > 0 ? bg.shells : 0,
      schedules: typeof bg.schedules === 'number' && bg.schedules > 0 ? bg.schedules : 0
    },
    attention: {
      urgent: raw.attention.urgent === true,
      ...(typeof raw.attention.seenTurnId === 'string' ? { seenTurnId: raw.attention.seenTurnId } : {}),
      ...(typeof raw.attention.seenAt === 'number' ? { seenAt: raw.attention.seenAt } : {}),
      ...(typeof raw.attention.pinnedUnreadTurnId === 'string'
        ? { pinnedUnreadTurnId: raw.attention.pinnedUnreadTurnId }
        : {}),
      ...(typeof raw.attention.lastUserInputAt === 'number'
        ? { lastUserInputAt: raw.attention.lastUserInputAt }
        : {})
    },
    observation: {
      status:
        obs.status === 'ok' || obs.status === 'stale' || obs.status === 'unreadable'
          ? obs.status
          : 'stale',
      observedAt: typeof obs.observedAt === 'number' ? obs.observedAt : now,
      ...(typeof obs.detail === 'string' ? { detail: obs.detail } : {})
    },
    ...(typeof raw.hibernatedSessionId === 'string'
      ? { hibernatedSessionId: raw.hibernatedSessionId }
      : {})
  }
}

function lastTouchMs(state: CanonicalNodeState): number {
  return Math.max(
    state.process.startedAt ?? 0,
    state.process.endedAt ?? 0,
    state.turn.startedAt ?? 0,
    state.turn.updatedAt ?? 0,
    state.turn.endedAt ?? 0,
    state.attention.seenAt ?? 0,
    state.attention.lastUserInputAt ?? 0,
    state.observation.observedAt
  )
}

function nextFallbackHookState(
  prev: FallbackHookState | undefined,
  event: NormalizedAgentEvent,
  incarnation: ProcessIncarnation | undefined,
  now: number
): FallbackHookState {
  const sessionId = event.sessionId ?? prev?.session?.sessionId ?? `${event.agentId}:${event.nodeId}`
  const sameSession =
    prev?.session?.provider === event.agentId && prev?.session?.sessionId === sessionId
  const session = {
    provider: event.agentId,
    sessionId,
    ...(event.sessionTitle
      ? { title: event.sessionTitle }
      : sameSession && prev?.session?.title
        ? { title: prev.session.title }
        : {})
  }
  const prevTurn = sameSession && prev ? prev.turn : { ...EMPTY_TURN }
  let turn = prevTurn
  if (event.kind === 'state' && event.state) {
    if (event.idle && prevTurn.state !== 'working') return { incarnation, session, turn: prevTurn }
    if (event.state === 'working') {
      const id = event.newTurn || !prevTurn.id ? `${sessionId}:${now}` : prevTurn.id
      turn = {
        ...prevTurn,
        id,
        state: 'working',
        startedAt: event.newTurn || !prevTurn.startedAt ? now : prevTurn.startedAt,
        updatedAt: now
      }
    } else if (event.state === 'blocked' || event.state === 'waiting') {
      turn = {
        ...prevTurn,
        id: prevTurn.id ?? `${sessionId}:${now}`,
        state: 'needs_input',
        inputKind: event.state === 'blocked' && event.askKind !== 'question' ? 'approval' : 'question',
        inputSource: event.child ? 'subagent' : 'main',
        ...(event.pendingId && event.state === 'blocked' && event.askKind !== 'question'
          ? { pendingId: event.pendingId }
          : {}),
        ...(event.lastMessage ? { reason: event.lastMessage } : {}),
        updatedAt: now
      }
    } else if (event.state === 'done') {
      turn = {
        ...prevTurn,
        id: prevTurn.id ?? `${sessionId}:${now}`,
        state: 'ended',
        endReason: event.interrupted ? 'interrupted' : 'normal',
        updatedAt: now,
        endedAt: now,
        ...(event.lastMessage ? { lastReplyPreview: event.lastMessage.slice(0, 240) } : {})
      }
    }
  } else if (event.kind === 'session') {
    if (event.sessionSource === 'compact') {
      turn = prevTurn
    } else if (event.sessionPhase === 'start' && event.sessionSource === 'resume' && sameSession) {
      turn = prevTurn
    } else if (event.sessionPhase === 'start' && !sameSession) {
      turn = { ...EMPTY_TURN }
    }
  }
  return { incarnation, session, turn }
}

export function createCanonicalNodeStateService(
  deps: CanonicalNodeStateServiceDeps
): CanonicalNodeStateService {
  const nowFn = deps.now ?? (() => Date.now())
  const sweepMs = deps.sweepMs ?? DEFAULT_SWEEP_MS
  const hookWakeMs = deps.hookWakeMs ?? HOOK_WAKE_DEBOUNCE_MS
  const persistMs = deps.persistMs ?? PERSIST_DEBOUNCE_MS
  const filePath = path.join(deps.dataDir, NODE_STATE_FILENAME)
  const legacyPath = path.join(deps.dataDir, 'agent-status.json')

  const entries = new Map<string, NodeRuntime>()
  let globalRev = 0
  let started = false
  let sweepTimer: ReturnType<typeof setInterval> | undefined
  let wakeTimer: ReturnType<typeof setTimeout> | undefined
  let persistTimer: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  let inFlight: Promise<void> | null = null
  let rerunRequested = false
  let writeChain: Promise<void> = Promise.resolve()

  function loadInitial(): void {
    const now = nowFn()
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown
      if (isRecord(raw) && raw.v === CANONICAL_NODE_STATE_VERSION && isRecord(raw.nodes)) {
        globalRev = typeof raw.rev === 'number' && Number.isFinite(raw.rev) ? raw.rev : 0
        for (const [id, nodeRaw] of Object.entries(raw.nodes)) {
          const loaded = validLoadedState(nodeRaw, id, now)
          if (!loaded) continue
          if (now - lastTouchMs(loaded) > NODE_STATE_RETENTION_MS) continue
          entries.set(id, {
            state: loaded,
            schedules: loaded.background.schedules,
            claudeTranscriptHints: new Map()
          })
        }
        return
      }
    } catch { /* fresh install or corrupt v2 file; fall through to legacy seed */ }

    // One-time read-only migration of human seen / input timestamps from legacy `agent-status.json`.
    try {
      const raw = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as unknown
      if (!isRecord(raw) || !isRecord(raw.nodes)) return
      for (const [id, nodeRaw] of Object.entries(raw.nodes)) {
        if (!isRecord(nodeRaw)) continue
        const lastSeenAt =
          typeof nodeRaw.lastSeenAt === 'number' && Number.isFinite(nodeRaw.lastSeenAt)
            ? nodeRaw.lastSeenAt
            : undefined
        const lastUserInputAt =
          typeof nodeRaw.lastUserInputAt === 'number' && Number.isFinite(nodeRaw.lastUserInputAt)
            ? nodeRaw.lastUserInputAt
            : undefined
        if (lastSeenAt === undefined && lastUserInputAt === undefined) continue
        const base = createEmptyNodeState(id, now)
        base.attention = {
          urgent: false,
          ...(lastSeenAt !== undefined ? { seenAt: lastSeenAt } : {}),
          ...(lastUserInputAt !== undefined ? { lastUserInputAt } : {})
        }
        entries.set(id, {
          state: base,
          schedules: 0,
          claudeTranscriptHints: new Map(),
          legacyLastSeenAt: lastSeenAt
        })
      }
    } catch { /* no legacy mirror present */ }
  }

  function ensureRuntime(nodeId: string): NodeRuntime {
    let rt = entries.get(nodeId)
    if (!rt) {
      rt = {
        state: createEmptyNodeState(nodeId, nowFn()),
        schedules: 0,
        claudeTranscriptHints: new Map()
      }
      entries.set(nodeId, rt)
    }
    return rt
  }

  function buildSnapshot(): CanonicalNodeStateSnapshot {
    const nodes: Record<string, CanonicalNodeState> = {}
    for (const [id, rt] of entries) {
      nodes[id] = rt.state
    }
    return {
      v: CANONICAL_NODE_STATE_VERSION,
      rev: globalRev,
      generatedAt: nowFn(),
      nodes
    }
  }

  function schedulePersist(): void {
    dirty = true
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = undefined
      void flush()
    }, persistMs)
    persistTimer.unref?.()
  }

  function emitPatch(updated: CanonicalNodeState[], removed: string[]): void {
    if (updated.length === 0 && removed.length === 0) return
    schedulePersist()
    try {
      deps.onPatch?.({
        v: CANONICAL_NODE_STATE_VERSION,
        rev: globalRev,
        updated,
        removed
      })
    } catch (err) {
      console.warn('[node-state] patch subscriber threw', err)
    }
  }

  function commitNode(rt: NodeRuntime, candidate: CanonicalNodeState): CanonicalNodeState | null {
    // Hydrate `seenTurnId` once from legacy `lastSeenAt` so upgrading does not mark old read cards unread.
    let next = candidate
    if (
      rt.legacyLastSeenAt !== undefined &&
      next.attention.seenTurnId === undefined &&
      next.attention.pinnedUnreadTurnId === undefined &&
      next.turn.state === 'ended' &&
      next.turn.id &&
      typeof next.turn.endedAt === 'number'
    ) {
      if (rt.legacyLastSeenAt >= next.turn.endedAt - 2_000) {
        next = applyMarkSeen(next, next.turn.id, rt.legacyLastSeenAt)
      }
      rt.legacyLastSeenAt = undefined
    }
    if (canonicalStatesEqual(rt.state, next)) {
      // Keep the latest observation heartbeat timestamp in memory without churning subscribers.
      if (rt.state.observation.observedAt !== next.observation.observedAt) {
        rt.state = { ...rt.state, observation: next.observation }
      }
      return null
    }
    globalRev += 1
    const stamped: CanonicalNodeState = { ...next, rev: globalRev }
    rt.state = stamped
    return stamped
  }

  function overlaysFor(rt: NodeRuntime, now: number): ReconciliationOverlays {
    const prevInc = rt.state.process.incarnation
    if (rt.pendingTurnHint && now - rt.pendingTurnHint.at > OPTIMISTIC_TURN_TTL_MS) {
      rt.pendingTurnHint = undefined
    }
    return {
      cleanExitForPrevIncarnation:
        prevInc !== undefined && sameIncarnation(rt.cleanExitIncarnation, prevInc),
      pendingTurnHint: rt.pendingTurnHint,
      inputOverlay: rt.inputOverlay,
      lastProgrammaticSendAt: rt.lastProgrammaticSendAt,
      schedules: rt.schedules,
      fallbackHookState: rt.fallbackHookState
    }
  }

  function scheduleWake(): void {
    if (!started || wakeTimer) return
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined
      void refreshNow()
    }, hookWakeMs)
    wakeTimer.unref?.()
  }

  async function runRefreshPass(): Promise<void> {
    const now = nowFn()
    let panes: LocalPaneDescriptor[]
    try {
      panes = await deps.listPanes()
    } catch (err) {
      // Failed tmux probe is never evidence that panes died; mark currently tracked nodes unreadable.
      const detail = err instanceof Error ? err.message : 'tmux list-panes failed'
      const updated: CanonicalNodeState[] = []
      for (const rt of entries.values()) {
        if (rt.state.process.status !== 'running') continue
        const next = reconcilePaneObservation(
          rt.state,
          { probeStatus: 'unreadable', detail },
          overlaysFor(rt, now),
          now
        )
        const committed = commitNode(rt, next)
        if (committed) updated.push(committed)
      }
      emitPatch(updated, [])
      return
    }

    const paneById = new Map<string, LocalPaneDescriptor>()
    for (const pane of panes) {
      if (!paneById.has(pane.nodeId)) paneById.set(pane.nodeId, pane)
    }

    const targetIds = new Set<string>([...entries.keys(), ...paneById.keys()])
    if (deps.knownNodeIds) {
      for (const id of deps.knownNodeIds()) targetIds.add(id)
    }

    const observations = await Promise.all(
      [...targetIds].map(async (nodeId): Promise<[string, PaneObservation]> => {
        const pane = paneById.get(nodeId)
        if (!pane) return [nodeId, { probeStatus: 'ok', pane: 'missing' }]
        try {
          return [nodeId, await deps.observePane(pane)]
        } catch (err) {
          const detail = err instanceof Error ? err.message : 'pane observation failed'
          return [nodeId, { probeStatus: 'unreadable', detail }]
        }
      })
    )

    const updated: CanonicalNodeState[] = []
    const removed: string[] = []
    const known = deps.knownNodeIds ? new Set(deps.knownNodeIds()) : null
    for (const [nodeId, obs] of observations) {
      const rt = entries.get(nodeId)
      if (!rt && obs.probeStatus === 'ok' && (obs.pane === 'missing' || obs.pane === 'shell')) {
        // Avoid allocating inert empty records for plain shells that have never hosted an agent.
        continue
      }
      const runtime = rt ?? ensureRuntime(nodeId)
      if (obs.probeStatus === 'ok' && obs.pane === 'agent') {
        if (obs.logStatus === 'ok') {
          if (
            runtime.inputOverlay &&
            runtime.inputOverlay.inputSource === 'main' &&
            obs.logFingerprint !== runtime.inputOverlay.logFingerprint &&
            (obs.turn.id !== runtime.inputOverlay.turnId || obs.turn.state === 'ended')
          ) {
            runtime.inputOverlay = undefined
          }
          if (
            runtime.pendingTurnHint &&
            (obs.turn.id !== runtime.pendingTurnHint.afterTurnId || obs.turn.state === 'working')
          ) {
            runtime.pendingTurnHint = undefined
          }
          runtime.lastLogFingerprint = obs.logFingerprint
        }
        if (
          runtime.inputOverlay &&
          !sameIncarnation(runtime.inputOverlay.incarnation, obs.incarnation)
        ) {
          runtime.inputOverlay = undefined
        }
        if (
          runtime.pendingTurnHint &&
          !sameIncarnation(runtime.pendingTurnHint.incarnation, obs.incarnation)
        ) {
          runtime.pendingTurnHint = undefined
        }
        if (
          runtime.cleanExitIncarnation &&
          !sameIncarnation(runtime.cleanExitIncarnation, obs.incarnation)
        ) {
          runtime.cleanExitIncarnation = undefined
        }
      } else if (obs.probeStatus === 'ok') {
        runtime.inputOverlay = undefined
        runtime.pendingTurnHint = undefined
      }

      const next = reconcilePaneObservation(runtime.state, obs, overlaysFor(runtime, now), now)
      const committed = commitNode(runtime, next)
      if (committed) updated.push(committed)

      if (
        !paneById.has(nodeId) &&
        (!known || !known.has(nodeId)) &&
        now - lastTouchMs(runtime.state) > NODE_STATE_RETENTION_MS
      ) {
        entries.delete(nodeId)
        removed.push(nodeId)
      }
    }

    if (removed.length > 0 && updated.length === 0) {
      globalRev += 1
    }
    emitPatch(updated, removed)
  }

  async function refreshNow(): Promise<void> {
    if (inFlight) {
      rerunRequested = true
      await inFlight
      return
    }
    inFlight = (async () => {
      try {
        do {
          rerunRequested = false
          await runRefreshPass()
        } while (rerunRequested)
      } finally {
        inFlight = null
      }
    })()
    await inFlight
  }

  async function flush(): Promise<void> {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = undefined
    }
    if (!dirty) {
      await writeChain
      return
    }
    dirty = false
    const payload = JSON.stringify(buildSnapshot())
    writeChain = writeChain
      .then(async () => {
        await fs.promises.mkdir(deps.dataDir, { recursive: true })
        await writeFileAtomic(filePath, payload)
      })
      .catch((err) => {
        console.warn('[node-state] failed to persist snapshot', err)
      })
    await writeChain
  }

  function mutateAttention(
    nodeId: string,
    fn: (state: CanonicalNodeState) => CanonicalNodeState
  ): CanonicalNodeState | undefined {
    if (!nodeId) return undefined
    const rt = ensureRuntime(nodeId)
    const committed = commitNode(rt, fn(rt.state))
    if (committed) emitPatch([committed], [])
    return rt.state
  }

  loadInitial()

  return {
    start() {
      if (started) return
      started = true
      void refreshNow()
      sweepTimer = setInterval(() => {
        void refreshNow()
      }, sweepMs)
      sweepTimer.unref?.()
    },
    stop() {
      started = false
      if (sweepTimer) {
        clearInterval(sweepTimer)
        sweepTimer = undefined
      }
      if (wakeTimer) {
        clearTimeout(wakeTimer)
        wakeTimer = undefined
      }
    },
    flush,
    refreshNow,
    snapshot: buildSnapshot,
    get: (nodeId) => entries.get(nodeId)?.state,
    codexBindingFor: (nodeId) => entries.get(nodeId)?.codexBinding,
    claudeTranscriptHintFor: (nodeId, sessionId) =>
      entries.get(nodeId)?.claudeTranscriptHints.get(sessionId),
    observeTranscriptBinding(agentId, nodeId, sessionId, transcriptPath) {
      if (!nodeId || !sessionId || !transcriptPath) return
      const rt = ensureRuntime(nodeId)
      if (agentId === 'codex') {
        const changed =
          rt.codexBinding?.sessionId !== sessionId ||
          rt.codexBinding?.transcriptPath !== transcriptPath
        rt.codexBinding = { sessionId, transcriptPath }
        if (changed) scheduleWake()
      } else if (agentId === 'claude') {
        rt.claudeTranscriptHints.set(sessionId, transcriptPath)
        if (rt.claudeTranscriptHints.size > 8) {
          const oldest = rt.claudeTranscriptHints.keys().next().value
          if (oldest !== undefined) rt.claudeTranscriptHints.delete(oldest)
        }
      }
    },
    observeHookEvent(event, transcriptPath) {
      if (!event.nodeId) return
      const now = nowFn()
      const rt = ensureRuntime(event.nodeId)
      if (transcriptPath && event.sessionId) {
        if (event.agentId === 'codex') {
          rt.codexBinding = { sessionId: event.sessionId, transcriptPath }
        } else if (event.agentId === 'claude') {
          rt.claudeTranscriptHints.set(event.sessionId, transcriptPath)
        }
      }

      if (event.kind === 'recurring') {
        rt.schedules = event.recurringEnd ? Math.max(0, rt.schedules - 1) : rt.schedules + 1
      }

      const incarnation = rt.state.process.incarnation
      const currentProvider = rt.state.process.provider
      const currentSessionId = rt.state.session?.sessionId

      // Drop cross-provider or foreign nested-session hooks when a disk-backed owner is already bound.
      if (
        currentProvider &&
        DISK_BACKED_PROVIDERS.has(currentProvider) &&
        rt.state.process.status === 'running' &&
        (currentProvider !== event.agentId ||
          (currentSessionId &&
            event.sessionId &&
            event.sessionId !== currentSessionId &&
            event.kind !== 'session'))
      ) {
        return
      }

      if (!DISK_BACKED_PROVIDERS.has(event.agentId)) {
        rt.fallbackHookState = nextFallbackHookState(rt.fallbackHookState, event, incarnation, now)
        const committed = commitNode(rt, {
          ...rt.state,
          process:
            rt.state.process.status === 'running'
              ? rt.state.process
              : { status: 'running', provider: event.agentId, startedAt: now },
          ...(rt.fallbackHookState.session ? { session: rt.fallbackHookState.session } : {}),
          turn: rt.fallbackHookState.turn,
          background: { ...rt.state.background, schedules: rt.schedules },
          observation: { status: 'ok', observedAt: now }
        })
        if (committed) emitPatch([committed], [])
        return
      }

      if (incarnation && rt.state.process.status === 'running') {
        if (event.kind === 'session' && event.sessionPhase === 'end') {
          if (event.sessionEnded === true || !currentSessionId || event.sessionId === currentSessionId) {
            rt.cleanExitIncarnation = incarnation
            rt.inputOverlay = undefined
            rt.pendingTurnHint = undefined
            if (rt.state.process.provider === event.agentId) {
              rt.schedules = 0
            }
          }
        } else if (event.kind === 'state' && event.state) {
          if (event.newTurn && !event.child) {
            const recentHuman =
              rt.state.attention.lastUserInputAt !== undefined &&
              now - rt.state.attention.lastUserInputAt <= 15_000
            const recentAgent =
              rt.lastProgrammaticSendAt !== undefined && now - rt.lastProgrammaticSendAt <= 15_000
            const initiatedBy =
              recentHuman && recentAgent
                ? (rt.state.attention.lastUserInputAt as number) >= (rt.lastProgrammaticSendAt as number)
                  ? 'human'
                  : 'agent'
                : recentHuman
                  ? 'human'
                  : recentAgent
                    ? 'agent'
                    : 'unknown'
            rt.pendingTurnHint = {
              incarnation,
              afterTurnId: rt.state.turn.id,
              at: now,
              initiatedBy
            }
            rt.inputOverlay = undefined
            const immediate = reconcilePaneObservation(
              rt.state,
              {
                probeStatus: 'ok',
                pane: 'agent',
                provider: rt.state.process.provider ?? event.agentId,
                incarnation,
                configDir: rt.state.process.configDir,
                processStartedAt: rt.state.process.startedAt,
                logStatus: rt.state.session ? 'ok' : 'unbound',
                logFingerprint: rt.lastLogFingerprint,
                ...(rt.state.session ? { session: rt.state.session, turn: rt.state.turn } : {})
              } as PaneObservation,
              overlaysFor(rt, now),
              now
            )
            const committed = commitNode(rt, immediate)
            if (committed) emitPatch([committed], [])
          } else if (event.state === 'blocked' || event.state === 'waiting') {
            const isApproval = event.state === 'blocked' && event.askKind !== 'question'
            rt.inputOverlay = {
              incarnation,
              turnId: rt.state.turn.id,
              logFingerprint: rt.lastLogFingerprint,
              inputKind: isApproval ? 'approval' : 'question',
              inputSource: event.child ? 'subagent' : 'main',
              ...(event.child ? { subagentId: event.child } : {}),
              ...(isApproval && event.pendingId ? { pendingId: event.pendingId } : {}),
              ...(event.lastMessage ? { reason: event.lastMessage } : {}),
              at: now
            }
            const immediate = reconcilePaneObservation(
              rt.state,
              {
                probeStatus: 'ok',
                pane: 'agent',
                provider: rt.state.process.provider ?? event.agentId,
                incarnation,
                configDir: rt.state.process.configDir,
                processStartedAt: rt.state.process.startedAt,
                logStatus: rt.state.session ? 'ok' : 'unbound',
                logFingerprint: rt.lastLogFingerprint,
                ...(rt.state.session ? { session: rt.state.session, turn: rt.state.turn } : {})
              } as PaneObservation,
              overlaysFor(rt, now),
              now
            )
            const committed = commitNode(rt, immediate)
            if (committed) emitPatch([committed], [])
          } else if (event.state === 'working') {
            if (!event.child) {
              rt.inputOverlay = undefined
            } else if (
              rt.inputOverlay?.inputSource === 'subagent' &&
              rt.inputOverlay.subagentId === event.child
            ) {
              rt.inputOverlay = undefined
            }
          } else if (event.state === 'done' && !event.child) {
            if (rt.inputOverlay?.inputSource === 'main' && event.interrupted) {
              rt.inputOverlay = undefined
            }
            rt.pendingTurnHint = undefined
          }
        }
      }

      scheduleWake()
    },
    markSeen: (nodeId, turnId) => {
      const rt = ensureRuntime(nodeId)
      rt.legacyLastSeenAt = undefined
      return mutateAttention(nodeId, (s) => applyMarkSeen(s, turnId, nowFn()))
    },
    pinUnread: (nodeId, turnId) => {
      const rt = ensureRuntime(nodeId)
      rt.legacyLastSeenAt = undefined
      return mutateAttention(nodeId, (s) => applyPinUnread(s, turnId))
    },
    setUrgent: (nodeId, urgent) => mutateAttention(nodeId, (s) => applySetUrgent(s, urgent)),
    recordUserInput: (nodeId) => {
      mutateAttention(nodeId, (s) => applyRecordUserInput(s, nowFn()))
    },
    recordProgrammaticSend(nodeId) {
      if (!nodeId) return
      ensureRuntime(nodeId).lastProgrammaticSendAt = nowFn()
    },
    recordHibernated(nodeId, sessionId) {
      if (!nodeId) return
      const rt = ensureRuntime(nodeId)
      const target = sessionId ?? rt.state.session?.sessionId
      if (!target || rt.state.hibernatedSessionId === target) return
      const committed = commitNode(rt, { ...rt.state, hibernatedSessionId: target })
      if (committed) emitPatch([committed], [])
    },
    clearPendingApproval(nodeId, pendingId) {
      const rt = entries.get(nodeId)
      if (!rt) return
      if (rt.inputOverlay?.pendingId === pendingId) {
        rt.inputOverlay = undefined
      }
      if (rt.state.turn.pendingId === pendingId) {
        const nextTurn = { ...rt.state.turn }
        delete nextTurn.pendingId
        const committed = commitNode(rt, {
          ...rt.state,
          turn: { ...nextTurn, state: 'working', updatedAt: nowFn() }
        })
        if (committed) emitPatch([committed], [])
      }
      scheduleWake()
    }
  }
}
