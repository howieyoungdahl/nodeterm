// Authoritative server-side runtime store for Canonical NodeState (v2).
//
// Owns atomic persistence at `<dataDir>/node-state-v2.json` (7-day retention), one-time seen/input
// timestamp hydration from legacy `agent-status.json`, single-flight pane observation (5 s sweep,
// coalesced 120 ms hook wake-ups), incarnation-scoped hook hints, and monotonic patch emission.

import { randomUUID } from 'node:crypto'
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
  canonicalStatesEqual,
  createEmptyNodeState,
  finalizeNodeState,
  reconcilePaneObservation,
  resolveTurnInitiator,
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
  legacyLastSeenAt?: number
}

export interface CanonicalNodeStateServiceDeps {
  dataDir: string
  /** Lists active panes on the local tmux socket. Rejects on probe failure (never fakes `[]`). */
  listPanes(): Promise<LocalPaneDescriptor[]>
  observePane(pane: LocalPaneDescriptor): Promise<PaneObservation>
  beginPass?(): void
  endPass?(): void
  knownNodeIds?(): Iterable<string>
  onPatch?(patch: CanonicalNodeStatePatch): void
  /** Invoked after each successful refresh pass with all tracked node states. */
  onSweep?(states: readonly CanonicalNodeState[]): void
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
  recordUserInput(nodeId: string): void
  recordProgrammaticSend(nodeId: string): void
  removeNodes(nodeIds: readonly string[]): void
  clearPendingApproval(nodeId: string, pendingId: string): void
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const finiteNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function validLoadedState(raw: unknown, fallbackId: string, now: number): CanonicalNodeState | null {
  if (!isRecord(raw) || !isRecord(raw.process) || !isRecord(raw.turn) || !isRecord(raw.attention)) return null
  const rawProc = raw.process.status
  const status = rawProc === 'exited' ? 'shell' : rawProc
  if (status !== 'none' && status !== 'shell' && status !== 'running' && status !== 'dead') return null
  const turnState = raw.turn.state
  if (turnState !== 'none' && turnState !== 'working' && turnState !== 'needs_input' && turnState !== 'ended') return null
  const nodeId = typeof raw.nodeId === 'string' && raw.nodeId ? raw.nodeId : fallbackId
  const bg = isRecord(raw.background) ? raw.background : {}
  const obs = isRecord(raw.observation) ? raw.observation : {}
  const turn = { ...EMPTY_TURN, ...(raw.turn as unknown as CanonicalNodeState['turn']) }
  if (turn.initiatedBy !== 'human' && turn.initiatedBy !== 'agent') turn.initiatedBy = 'unknown'
  // Ephemeral held approval tickets never survive a process restart.
  delete turn.pendingId
  return finalizeNodeState({
    nodeId,
    rev: finiteNum(raw.rev) ?? 0,
    process: { ...(raw.process as unknown as CanonicalNodeState['process']), status },
    session:
      isRecord(raw.session) && typeof raw.session.provider === 'string' && typeof raw.session.sessionId === 'string'
        ? { ...(raw.session as unknown as NonNullable<CanonicalNodeState['session']>) }
        : undefined,
    turn,
    background: {
      shells: Math.max(0, finiteNum(bg.shells) ?? 0),
      schedules: Math.max(0, finiteNum(bg.schedules) ?? 0)
    },
    attention: {
      seenTurnId: typeof raw.attention.seenTurnId === 'string' ? raw.attention.seenTurnId : undefined,
      seenAt: finiteNum(raw.attention.seenAt),
      pinnedUnreadTurnId: typeof raw.attention.pinnedUnreadTurnId === 'string' ? raw.attention.pinnedUnreadTurnId : undefined,
      lastUserInputAt: finiteNum(raw.attention.lastUserInputAt)
    },
    observation: {
      status: obs.status === 'unreadable' ? 'unreadable' : 'ok',
      observedAt: finiteNum(obs.observedAt) ?? now,
      detail: typeof obs.detail === 'string' ? obs.detail : undefined
    }
  })
}

function lastTouchMs(s: CanonicalNodeState): number {
  const activity = Math.max(
    finiteNum(s.process.startedAt) ?? 0,
    finiteNum(s.process.endedAt) ?? 0,
    finiteNum(s.turn.startedAt) ?? 0,
    finiteNum(s.turn.updatedAt) ?? 0,
    finiteNum(s.turn.endedAt) ?? 0,
    finiteNum(s.attention.seenAt) ?? 0,
    finiteNum(s.attention.lastUserInputAt) ?? 0
  )
  return activity > 0 ? activity : finiteNum(s.observation.observedAt) ?? 0
}

function nextFallbackHookState(
  prev: FallbackHookState | undefined,
  event: NormalizedAgentEvent,
  incarnation: ProcessIncarnation | undefined,
  now: number
): FallbackHookState {
  const sessionId = event.sessionId ?? prev?.session?.sessionId ?? `${event.agentId}:${event.nodeId}`
  const same = prev?.session?.provider === event.agentId && prev?.session?.sessionId === sessionId
  const title = event.sessionTitle ?? (same ? prev?.session?.title : undefined)
  const session = { provider: event.agentId, sessionId, ...(title ? { title } : {}) }
  const prevTurn = same && prev ? prev.turn : { ...EMPTY_TURN }
  let turn = prevTurn
  if (event.kind === 'state' && event.state) {
    if (event.idle && prevTurn.state !== 'working') return { incarnation, session, turn: prevTurn }
    if (event.state === 'working') {
      turn = {
        ...prevTurn,
        id: event.newTurn || !prevTurn.id ? `${sessionId}:${now}` : prevTurn.id,
        state: 'working',
        startedAt: event.newTurn || !prevTurn.startedAt ? now : prevTurn.startedAt,
        updatedAt: now
      }
    } else if (event.state === 'blocked' || event.state === 'waiting') {
      const approval = event.state === 'blocked' && event.askKind !== 'question'
      turn = {
        ...prevTurn,
        id: prevTurn.id ?? `${sessionId}:${now}`,
        state: 'needs_input',
        inputKind: approval ? 'approval' : 'question',
        inputSource: event.child ? 'subagent' : 'main',
        pendingId: approval ? event.pendingId : undefined,
        reason: event.lastMessage,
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
        lastReplyPreview: event.lastMessage ? event.lastMessage.slice(0, 240) : undefined
      }
    }
  } else if (event.kind === 'session' && event.sessionSource !== 'compact') {
    if (event.sessionPhase === 'start' && !same) turn = { ...EMPTY_TURN }
  }
  return { incarnation, session, turn }
}

export function createCanonicalNodeStateService(deps: CanonicalNodeStateServiceDeps): CanonicalNodeStateService {
  const nowFn = deps.now ?? (() => Date.now())
  const sweepMs = deps.sweepMs ?? DEFAULT_SWEEP_MS
  const hookWakeMs = deps.hookWakeMs ?? HOOK_WAKE_DEBOUNCE_MS
  const persistMs = deps.persistMs ?? PERSIST_DEBOUNCE_MS
  const bootId = randomUUID()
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
        globalRev = finiteNum(raw.rev) ?? 0
        for (const [id, nodeRaw] of Object.entries(raw.nodes)) {
          const loaded = validLoadedState(nodeRaw, id, now)
          if (!loaded || now - lastTouchMs(loaded) > NODE_STATE_RETENTION_MS) continue
          entries.set(id, { state: loaded, schedules: loaded.background.schedules, claudeTranscriptHints: new Map() })
        }
        return
      }
    } catch { /* fresh install or corrupt v2 file; fall through to legacy seed */ }

    try {
      const raw = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as unknown
      if (!isRecord(raw) || !isRecord(raw.nodes)) return
      for (const [id, nodeRaw] of Object.entries(raw.nodes)) {
        if (!isRecord(nodeRaw)) continue
        const seenAt = finiteNum(nodeRaw.lastSeenAt)
        const lastUserInputAt = finiteNum(nodeRaw.lastUserInputAt)
        if (seenAt === undefined && lastUserInputAt === undefined) continue
        const state = finalizeNodeState({ ...createEmptyNodeState(id, now), attention: { seenAt, lastUserInputAt } })
        entries.set(id, { state, schedules: 0, claudeTranscriptHints: new Map(), legacyLastSeenAt: seenAt })
      }
    } catch { /* no legacy mirror present */ }
  }

  function ensureRuntime(nodeId: string): NodeRuntime {
    let rt = entries.get(nodeId)
    if (!rt) {
      rt = { state: createEmptyNodeState(nodeId, nowFn()), schedules: 0, claudeTranscriptHints: new Map() }
      entries.set(nodeId, rt)
    }
    return rt
  }

  function buildSnapshot(): CanonicalNodeStateSnapshot {
    const nodes: Record<string, CanonicalNodeState> = {}
    for (const [id, rt] of entries) nodes[id] = rt.state
    return { v: CANONICAL_NODE_STATE_VERSION, bootId, rev: globalRev, generatedAt: nowFn(), nodes }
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
      deps.onPatch?.({ v: CANONICAL_NODE_STATE_VERSION, bootId, rev: globalRev, updated, removed })
    } catch (err) {
      console.warn('[node-state] patch subscriber threw', err)
    }
  }

  function commitNode(rt: NodeRuntime, candidate: CanonicalNodeState): CanonicalNodeState | null {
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
      if (rt.state.process.status !== 'dead' && rt.state.observation.observedAt !== next.observation.observedAt) {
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
      cleanExitForPrevIncarnation: prevInc !== undefined && sameIncarnation(rt.cleanExitIncarnation, prevInc),
      pendingTurnHint: rt.pendingTurnHint,
      inputOverlay: rt.inputOverlay,
      lastProgrammaticSendAt: rt.lastProgrammaticSendAt,
      schedules: rt.schedules,
      fallbackHookState: rt.fallbackHookState
    }
  }

  function reconcileImmediate(rt: NodeRuntime, fallbackProvider: NormalizedAgentEvent['agentId'], now: number): void {
    const incarnation = rt.state.process.incarnation
    if (!incarnation) return
    const obs: PaneObservation = rt.state.session
      ? {
          probeStatus: 'ok',
          pane: 'agent',
          provider: rt.state.process.provider ?? fallbackProvider,
          incarnation,
          configDir: rt.state.process.configDir,
          processStartedAt: rt.state.process.startedAt,
          logStatus: 'ok',
          logFingerprint: rt.lastLogFingerprint,
          session: rt.state.session,
          turn: rt.state.turn,
          background: rt.state.background
        }
      : {
          probeStatus: 'ok',
          pane: 'agent',
          provider: rt.state.process.provider ?? fallbackProvider,
          incarnation,
          configDir: rt.state.process.configDir,
          processStartedAt: rt.state.process.startedAt,
          logStatus: 'unbound'
        }
    const committed = commitNode(rt, reconcilePaneObservation(rt.state, obs, overlaysFor(rt, now), now))
    if (committed) emitPatch([committed], [])
  }

  function scheduleWake(): void {
    if (!started || wakeTimer) return
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined
      void refreshNow()
    }, hookWakeMs)
    wakeTimer.unref?.()
  }

  function observeTranscriptBinding(agentId: string, nodeId: string, sessionId: string, transcriptPath: string): void {
    if (!nodeId || !sessionId || !transcriptPath) return
    const rt = ensureRuntime(nodeId)
    if (agentId === 'codex') {
      const changed = rt.codexBinding?.sessionId !== sessionId || rt.codexBinding?.transcriptPath !== transcriptPath
      rt.codexBinding = { sessionId, transcriptPath }
      if (changed) scheduleWake()
    } else if (agentId === 'claude') {
      rt.claudeTranscriptHints.set(sessionId, transcriptPath)
      if (rt.claudeTranscriptHints.size > 8) {
        const oldest = rt.claudeTranscriptHints.keys().next().value
        if (oldest !== undefined) rt.claudeTranscriptHints.delete(oldest)
      }
    }
  }

  async function runRefreshPass(): Promise<void> {
    const now = nowFn()
    let panes: LocalPaneDescriptor[]
    try {
      panes = await deps.listPanes()
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'tmux list-panes failed'
      const updated: CanonicalNodeState[] = []
      for (const rt of entries.values()) {
        if (rt.state.process.status !== 'running') continue
        const committed = commitNode(rt, reconcilePaneObservation(rt.state, { probeStatus: 'unreadable', detail }, overlaysFor(rt, now), now))
        if (committed) updated.push(committed)
      }
      emitPatch(updated, [])
      return
    }

    const paneById = new Map<string, LocalPaneDescriptor>()
    for (const pane of panes) if (!paneById.has(pane.nodeId)) paneById.set(pane.nodeId, pane)

    const known = deps.knownNodeIds ? new Set(deps.knownNodeIds()) : null
    const targetIds = new Set<string>([...entries.keys(), ...paneById.keys(), ...(known ?? [])])

    deps.beginPass?.()
    let observations: Array<[string, PaneObservation]>
    try {
      observations = await Promise.all(
        [...targetIds].map(async (nodeId): Promise<[string, PaneObservation]> => {
          const pane = paneById.get(nodeId)
          if (!pane) return [nodeId, { probeStatus: 'ok', pane: 'missing' }]
          try {
            return [nodeId, await deps.observePane(pane)]
          } catch (err) {
            return [nodeId, { probeStatus: 'unreadable', detail: err instanceof Error ? err.message : 'pane observation failed' }]
          }
        })
      )
    } finally {
      deps.endPass?.()
    }

    const updated: CanonicalNodeState[] = []
    const removed: string[] = []
    for (const [nodeId, obs] of observations) {
      const existing = entries.get(nodeId)
      if (!existing && obs.probeStatus === 'ok' && (obs.pane === 'missing' || obs.pane === 'shell')) continue
      const rt = existing ?? ensureRuntime(nodeId)
      if (obs.probeStatus === 'ok' && obs.pane === 'agent') {
        if (obs.logStatus === 'ok') {
          if (
            rt.inputOverlay?.inputSource === 'main' &&
            obs.logFingerprint !== rt.inputOverlay.logFingerprint &&
            (obs.turn.id !== rt.inputOverlay.turnId || obs.turn.state === 'ended')
          ) {
            rt.inputOverlay = undefined
          }
          if (rt.pendingTurnHint && (obs.turn.id !== rt.pendingTurnHint.afterTurnId || obs.turn.state === 'working')) {
            rt.pendingTurnHint = undefined
          }
          rt.lastLogFingerprint = obs.logFingerprint
        }
        if (rt.inputOverlay && !sameIncarnation(rt.inputOverlay.incarnation, obs.incarnation)) rt.inputOverlay = undefined
        if (rt.pendingTurnHint && !sameIncarnation(rt.pendingTurnHint.incarnation, obs.incarnation)) rt.pendingTurnHint = undefined
        if (rt.cleanExitIncarnation && !sameIncarnation(rt.cleanExitIncarnation, obs.incarnation)) rt.cleanExitIncarnation = undefined
        if (
          rt.fallbackHookState &&
          ((rt.fallbackHookState.session && rt.fallbackHookState.session.provider !== obs.provider) ||
            (rt.fallbackHookState.incarnation && !sameIncarnation(rt.fallbackHookState.incarnation, obs.incarnation)))
        ) {
          rt.fallbackHookState = undefined
        }
      } else if (obs.probeStatus === 'ok') {
        rt.inputOverlay = undefined
        rt.pendingTurnHint = undefined
        rt.fallbackHookState = undefined
        if (rt.state.process.status === 'running') rt.codexBinding = undefined
      }

      const committed = commitNode(rt, reconcilePaneObservation(rt.state, obs, overlaysFor(rt, now), now))
      if (committed) updated.push(committed)

      if (!paneById.has(nodeId) && (!known || !known.has(nodeId)) && now - lastTouchMs(rt.state) > NODE_STATE_RETENTION_MS) {
        entries.delete(nodeId)
        removed.push(nodeId)
      }
    }

    if (removed.length > 0 && updated.length === 0) globalRev += 1
    emitPatch(updated, removed)
    try {
      deps.onSweep?.([...entries.values()].map((rt) => rt.state))
    } catch (err) {
      console.warn('[node-state] sweep subscriber threw', err)
    }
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
      .catch((err) => console.warn('[node-state] failed to persist snapshot', err))
    await writeChain
  }

  function mutateAttention(nodeId: string, fn: (s: CanonicalNodeState) => CanonicalNodeState): CanonicalNodeState | undefined {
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
      sweepTimer = setInterval(() => void refreshNow(), sweepMs)
      sweepTimer.unref?.()
    },
    stop() {
      started = false
      if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = undefined }
      if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = undefined }
    },
    flush,
    refreshNow,
    snapshot: buildSnapshot,
    get: (nodeId) => entries.get(nodeId)?.state,
    codexBindingFor: (nodeId) => entries.get(nodeId)?.codexBinding,
    claudeTranscriptHintFor: (nodeId, sessionId) => entries.get(nodeId)?.claudeTranscriptHints.get(sessionId),
    observeTranscriptBinding,
    observeHookEvent(event, transcriptPath) {
      if (!event.nodeId) return
      const now = nowFn()
      if (transcriptPath && event.sessionId) {
        observeTranscriptBinding(event.agentId, event.nodeId, event.sessionId, transcriptPath)
      }
      const rt = ensureRuntime(event.nodeId)
      if (event.kind === 'recurring') {
        rt.schedules = event.recurringEnd ? Math.max(0, rt.schedules - 1) : rt.schedules + 1
      }
      const { incarnation, provider: currentProvider, status } = rt.state.process
      const currentSessionId = rt.state.session?.sessionId
      if (
        currentProvider &&
        DISK_BACKED_PROVIDERS.has(currentProvider) &&
        status === 'running' &&
        (currentProvider !== event.agentId ||
          (currentSessionId && event.sessionId && event.sessionId !== currentSessionId && event.kind !== 'session'))
      ) {
        return
      }
      if (!DISK_BACKED_PROVIDERS.has(event.agentId)) {
        rt.fallbackHookState = nextFallbackHookState(rt.fallbackHookState, event, incarnation, now)
        const committed = commitNode(
          rt,
          finalizeNodeState({
            ...rt.state,
            process: status === 'running' ? rt.state.process : { status: 'running', provider: event.agentId, startedAt: now },
            session: rt.fallbackHookState.session,
            turn: rt.fallbackHookState.turn,
            background: { ...rt.state.background, schedules: rt.schedules },
            observation: { status: 'ok', observedAt: now }
          })
        )
        if (committed) emitPatch([committed], [])
        return
      }
      if (incarnation && status === 'running') {
        if (event.kind === 'session' && event.sessionPhase === 'end') {
          if (event.sessionEnded === true || !currentSessionId || event.sessionId === currentSessionId) {
            rt.cleanExitIncarnation = incarnation
            rt.inputOverlay = undefined
            rt.pendingTurnHint = undefined
            if (currentProvider === event.agentId) rt.schedules = 0
          }
        } else if (event.kind === 'state' && event.state) {
          if (event.newTurn && !event.child) {
            rt.pendingTurnHint = {
              incarnation,
              afterTurnId: rt.state.turn.id,
              at: now,
              initiatedBy: resolveTurnInitiator(now, rt.state.attention.lastUserInputAt, rt.lastProgrammaticSendAt)
            }
            rt.inputOverlay = undefined
            reconcileImmediate(rt, event.agentId, now)
          } else if (event.state === 'blocked' || event.state === 'waiting') {
            const approval = event.state === 'blocked' && event.askKind !== 'question'
            rt.inputOverlay = {
              incarnation,
              turnId: rt.state.turn.id,
              logFingerprint: rt.lastLogFingerprint,
              inputKind: approval ? 'approval' : 'question',
              inputSource: event.child ? 'subagent' : 'main',
              subagentId: event.child,
              pendingId: approval ? event.pendingId : undefined,
              reason: event.lastMessage,
              at: now
            }
            reconcileImmediate(rt, event.agentId, now)
          } else if (event.state === 'working') {
            if (!event.child || (rt.inputOverlay?.inputSource === 'subagent' && rt.inputOverlay.subagentId === event.child)) {
              rt.inputOverlay = undefined
            }
          } else if (event.state === 'done' && !event.child) {
            if (rt.inputOverlay?.inputSource === 'main') rt.inputOverlay = undefined
            rt.pendingTurnHint = undefined
          }
        }
      }
      scheduleWake()
    },
    markSeen(nodeId, turnId) {
      if (!nodeId) return undefined
      const rt = ensureRuntime(nodeId)
      rt.legacyLastSeenAt = undefined
      return mutateAttention(nodeId, (s) => applyMarkSeen(s, turnId, nowFn()))
    },
    pinUnread(nodeId, turnId) {
      if (!nodeId) return undefined
      const rt = ensureRuntime(nodeId)
      rt.legacyLastSeenAt = undefined
      return mutateAttention(nodeId, (s) => applyPinUnread(s, turnId))
    },
    recordUserInput: (nodeId) => void mutateAttention(nodeId, (s) => applyRecordUserInput(s, nowFn())),
    recordProgrammaticSend(nodeId) {
      if (nodeId) ensureRuntime(nodeId).lastProgrammaticSendAt = nowFn()
    },
    removeNodes(nodeIds) {
      const removed: string[] = []
      for (const id of nodeIds) {
        if (entries.delete(id)) removed.push(id)
      }
      if (removed.length > 0) {
        globalRev += 1
        emitPatch([], removed)
      }
    },
    clearPendingApproval(nodeId, pendingId) {
      const rt = entries.get(nodeId)
      if (!rt) return
      if (rt.inputOverlay?.pendingId === pendingId) rt.inputOverlay = undefined
      if (rt.state.turn.pendingId === pendingId) {
        const committed = commitNode(
          rt,
          finalizeNodeState({ ...rt.state, turn: { ...rt.state.turn, pendingId: undefined, state: 'working', updatedAt: nowFn() } })
        )
        if (committed) emitPatch([committed], [])
      }
      scheduleWake()
    }
  }
}
