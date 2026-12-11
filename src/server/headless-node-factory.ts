import { creationAdmission, creationFlags, creationFromArgs, type AssistantCreation } from '../shared/assistant-creation'
import { organizationDimension, organizationId, organizationKey, organizationLabel, type OrganizationMetadata } from '../shared/kanban-organization'
import { planningAtCreation } from '../shared/task-planning'
import type { AssistantCreationReceipts } from './assistant-creation-receipts'
import { planOrganization, placeNode } from '../core/kanban-organization'
import { addBoardColumn, assignBoardCard, parseCreateFlag, resolveBoardColumn } from './board-assign'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'

import { publishCanvasMutation } from '../core/canvas-sync'
import { isCanvasMutation } from '../shared/canvas-mutations'
import { gateProjectTarget, GRANT_CAP } from '../core/project-grants'
import {
  alignPositions,
  arrangePositions,
  commonContainerOf,
  isAlignEdge,
  isArrangeLayout,
  type AlignEdge,
  type ArrangeLayout,
  type ArrangeSubject
} from '../shared/canvas-arrange'
import { planBridges, type LinkEndpoint } from '../shared/canvas-link'
import {
  invalidNodeColorMessage,
  isNodeColor,
  NODE_COLORS,
  type NodeColor
} from '../shared/node-colors'
import {
  controlNodeSizeError,
  resolveControlNodeSize,
  resolveControlNodeSizeName
} from '../shared/control-node-size'
import {
  workerNodeTitle,
  workerTaskSummary
} from '../shared/worker-frame'
import { applyStickyWrite, parseStickyArgs, resolveStickyRef } from '../shared/sticky-write'
import type { WorkspaceStore } from '../core/workspace-store'
import {
  AGENT_CONFIG,
  canContextLink,
  canControlCanvas,
  gatePermissionMode,
  hasHooks,
  resolvePermissionMode,
  supportsSessionIdFlag,
  type AgentId,
  type BuiltinAgentId
} from '../shared/agents/config'
import { assembleLaunchCommand } from '../shared/agents/launch'
import type { AgentState, NormalizedAgentEvent } from '../shared/agents/normalize'
import { oneLine } from '../shared/one-line'
import { CODEX_SANDBOX_MODES, isCodexSandboxMode } from '../core/codex-session-name'
import { OPS_OPERATOR_SOURCE_ID } from '../shared/ops-operator-identity'
import type {
  BridgeLink,
  CanvasNodeState,
  ClaudeCliCaps,
  Project,
  PtyCreateOptions,
  PtyCreateResult,
  Settings,
  Workspace
} from '../shared/types'
import {
  boardCardTitle,
  buildBoardView,
  formatBoardMessage,
  formatListMessage,
  inventoryEntries
} from './canvas-inventory'
import { SpawnHandlerState, type SpawnHandlerSnapshot } from './spawn-handler-state'
import { WorkspaceMutationQueue } from './workspace-mutation-queue'

export interface ServerControlReply {
  ok: boolean
  message?: string
  result?: unknown
  error?: string
}

interface PreparedCreation {
  args: Record<string, string>
  creation: AssistantCreation
  organization: OrganizationMetadata
}

const creationKeyHelp = 'use 8–128 letters, digits, dots, underscores or hyphens'
const creationDimensionHelp = 'use 1–80 letters, digits, dots, underscores or hyphens'

/** The PtyManager surface the headless factory uses, kept narrow for deterministic tests. */
export interface HeadlessPty {
  createHeadless(options: PtyCreateOptions): Promise<PtyCreateResult>
  /** Probe only. Boot reconciliation must never turn absence into a fresh session. */
  sessionExists(persistKey: string): Promise<boolean>
  /** Strict recovery probe. Only `alive` may restore a card missing from the workspace. */
  sessionPresence?(persistKey: string): Promise<'alive' | 'dead' | 'unknown'>
  /**
   * Does a UI client still hold this node's pane? Give its save a short head start before
   * publishing original observed presentation through the serialized recovery path.
   */
  hasAttachedClient?(persistKey: string): boolean
  sendText(nodeId: string, text: string, opts?: { enter?: boolean }): Promise<boolean>
  destroySession(
    clientId: number | null,
    persistKey: string,
    opts?: { everySocket?: boolean; afterPending?: boolean }
  ): Promise<void>
}

/** WorkspaceStore's mutation surface, also narrow so tests can use the real store or a fake. */
export type HeadlessWorkspace = Pick<WorkspaceStore, 'load' | 'save'>

export interface HeadlessNodeFactoryDeps {
  workspaceStore: HeadlessWorkspace
  ptyManager: HeadlessPty
  settings(): Settings
  cliCaps(): Promise<ClaudeCliCaps>
  /** Whether this host's Codex launcher + shared app-server identity spine are ready. */
  codexSharedIdentity(): Promise<boolean>
  /** Hook-mirror lookups. A stored agentId wins; these cover a plain terminal running an agent. */
  stateOf(nodeId: string): AgentState | undefined
  idleOf?(nodeId: string): boolean
  agentIdOf?(nodeId: string): string | undefined
  sessionTitleOf?(nodeId: string): string | undefined
  /** Current-run pane provenance recorded at the pane's genuine spawn. Never file-derived. */
  paneProjectOf?(nodeId: string): string | undefined
  env?: Record<string, string | undefined>
  now?: () => number
  publishNode?: (projectId: string, node: CanvasNodeState) => void
  publishRemoval?: (projectId: string, nodeId: string) => void
  publishProject?: (project: Project) => void
  schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearSchedule?: (timer: ReturnType<typeof setTimeout>) => void
  /** Test seam for the bounded CLI-capability preflight. Production uses 5 seconds. */
  capabilityTimeoutMs?: number
  /** Test seam for the bounded PTY + initial-command launch. Production uses 15 seconds. */
  launchTimeoutMs?: number
  /** Shared health observer. Omitted in unit tests that do not inspect handler liveness. */
  spawnHandlerState?: SpawnHandlerState
  /** Shared with operator mutations so two stale workspace snapshots cannot overwrite each other. */
  mutationQueue?: WorkspaceMutationQueue
  /** Injectable so tests can seed creator facts and so the Server shell can supply the DURABLE
   *  ledger (`createPersistentHeadlessNodeOwnership`); the default is the in-memory one. */
  creationReceipts?: AssistantCreationReceipts
  ownership?: HeadlessNodeOwnership
}

export interface HeadlessNodeOwner {
  sourceNodeId: string
  projectId: string
  /** Server-observed explicit opt-in at NEW creation. Never read from project content. */
  assistantCreationId?: string
  /** Parent supplied to the authenticated operator at creation. Grants a context link only. */
  contextParentNodeId?: string
}

export interface HeadlessNodeOwnership {
  ownerOf(nodeId: string): HeadlessNodeOwner | undefined
  record(nodeId: string, owner: HeadlessNodeOwner): void
  forget(nodeId: string): void
  clear(): void
}

/**
 * Creator proof for Server Edition canvas mutations, held in memory for this process only.
 *
 * The rule this encodes is unchanged and still absolute: ownership may never be rebuilt from
 * CANVAS state — a git-shared/hand-editable project file, a node title, hook history or a
 * surviving tmux name are all writable or stale, so none of them can reassert who created a node.
 * Unknown ownership fails closed.
 *
 * What that rule never said is that ownership may not be WRITTEN DOWN by the server itself.
 * `createPersistentHeadlessNodeOwnership` (node-ownership-store.ts) does exactly that, in a 0600
 * file in the Server's own data dir — the same trust class as `node-tokens/` and
 * `node-auth-key.bin`, which already carry identity across restarts — and that is what the Server
 * shell wires up, so a director loop keeps its grants over a restart.
 *
 * This in-memory version remains the default for tests and for any desktop-less path with no data
 * directory to own: same interface, same fail-closed semantics, nothing durable.
 */
export function createHeadlessNodeOwnership(): HeadlessNodeOwnership {
  const owners = new Map<string, HeadlessNodeOwner>()
  return {
    ownerOf: (nodeId) => owners.get(nodeId),
    record: (nodeId, owner) => owners.set(nodeId, owner),
    forget: (nodeId) => owners.delete(nodeId),
    clear: () => owners.clear()
  }
}

const TERMINAL_LIMIT = 8
const AGENT_LIMIT = 5
const TERMINAL_COLS = 120
const TERMINAL_ROWS = 36
const TERMINAL_SIZE = { width: 640, height: 440 }
const STICKY_SIZE = { width: 240, height: 200 }
const H_GAP = 80
const V_GAP = 36
const GROUP_PAD = 28
const GROUP_HEADER = 34
const AFTER_RETRY_MS = 500
const AFTER_RETRY_LIMIT = 5
export const SERVER_CAPABILITY_TIMEOUT_MS = 5_000
export const SERVER_LAUNCH_TIMEOUT_MS = 15_000
const SERVER_AGENTS: ReadonlySet<string> = new Set(['claude', 'codex', 'gemini'])

type DeadlineResult<T> =
  | { kind: 'settled'; value: T }
  | { kind: 'rejected' }
  | { kind: 'timeout' }

interface PreparedNodeLaunch {
  project: Project
  created: CanvasNodeState[]
  commands: Map<string, string>
  after: string[]
  verb: 'open-terminal' | 'open-agent'
  agentId?: BuiltinAgentId
}

/**
 * Observe a promise behind a bounded deadline without abandoning its rejection handler. The
 * underlying PTY operation is not cancellable, so a timeout reports uncertainty while this
 * observer keeps consuming a late resolve/reject; otherwise a late rejection would become an
 * unhandled process error after the control request had already answered.
 */
function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<DeadlineResult<T>> {
  return new Promise((resolve) => {
    let answered = false
    const timer = setTimeout(() => {
      if (answered) return
      answered = true
      resolve({ kind: 'timeout' })
    }, Math.max(1, timeoutMs))
    void promise.then(
      (value) => {
        if (answered) return
        answered = true
        clearTimeout(timer)
        resolve({ kind: 'settled', value })
      },
      () => {
        if (answered) return
        answered = true
        clearTimeout(timer)
        resolve({ kind: 'rejected' })
      }
    )
  })
}

function token(): string {
  return randomBytes(4).toString('hex')
}

function nextId(prefix: 'term' | 'sticky' | 'group'): string {
  return `${prefix}-${Date.now().toString(36)}-${token()}`
}

function edgeId(prefix: string, source: string, target: string): string {
  return `${prefix}-${source}-${target}-${token()}`
}

function parseCount(raw: string | undefined, max: number): number {
  return Math.max(1, Math.min(max, Number.parseInt(raw || '1', 10) || 1))
}

function terminalSize(settings: Settings): { width: number; height: number } {
  const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback
    return Math.min(max, Math.max(min, n))
  }
  return {
    width: clamp(settings.defaultNodeWidth, 280, 2400, TERMINAL_SIZE.width),
    height: clamp(settings.defaultNodeHeight, 160, 1600, TERMINAL_SIZE.height)
  }
}

function unsupportedFlags(
  args: Record<string, string>,
  allowed: ReadonlySet<string>
): string | undefined {
  const unknown = Object.keys(args).find((key) => !allowed.has(key))
  return unknown ? `--${unknown} is not supported by Server Edition canvas control` : undefined
}

function sourceProjects(
  workspace: Workspace,
  nodeId: string
): Array<{ project: Project; node: CanvasNodeState }> {
  const matches: Array<{ project: Project; node: CanvasNodeState }> = []
  for (const project of workspace.projects) {
    const node = project.nodes.find((candidate) => candidate.id === nodeId)
    if (node) matches.push({ project, node })
  }
  return matches
}

function effectiveAgentId(
  node: CanvasNodeState,
  runtimeAgentId: ((nodeId: string) => string | undefined) | undefined
): AgentId | undefined {
  const id = node.agentId || runtimeAgentId?.(node.id)
  return id ? (id as AgentId) : undefined
}

function sourceCanControl(
  node: CanvasNodeState,
  runtimeAgentId: ((nodeId: string) => string | undefined) | undefined
): boolean {
  const agentId = effectiveAgentId(node, runtimeAgentId)
  return !!agentId && canControlCanvas(agentId)
}

function absolutePosition(project: Project, node: CanvasNodeState): { x: number; y: number } {
  let x = node.position.x
  let y = node.position.y
  let parent = node.parentId
  const seen = new Set<string>()
  while (parent && !seen.has(parent)) {
    seen.add(parent)
    const p = project.nodes.find((candidate) => candidate.id === parent)
    if (!p) break
    x += p.position.x
    y += p.position.y
    parent = p.parentId
  }
  return { x, y }
}

function placeRight(
  project: Project,
  source: CanvasNodeState,
  size: { width: number; height: number },
  reserved: readonly CanvasNodeState[] = []
): { x: number; y: number } {
  const origin = absolutePosition(project, source)
  const sourceWidth = source.size?.width || TERMINAL_SIZE.width
  const occupied = [...project.nodes, ...reserved].map((node) => {
    const position = absolutePosition(project, node)
    return {
      x: position.x,
      y: position.y,
      width: Math.max(1, node.size?.width || TERMINAL_SIZE.width),
      height: Math.max(1, node.size?.height || TERMINAL_SIZE.height)
    }
  })

  // Keep the existing compact three-row grid, but scan it rather than assuming this request's
  // local index is globally free. Repeated requests therefore continue into the first available
  // row/column instead of returning to slot zero and stacking nodes on top of one another.
  for (let slot = 0; ; slot++) {
    const column = Math.floor(slot / 3)
    const row = slot % 3
    const candidate = {
      x: origin.x + sourceWidth + H_GAP + column * (size.width + H_GAP),
      y: origin.y + row * (size.height + V_GAP),
      width: size.width,
      height: size.height
    }
    const collides = occupied.some((rect) =>
      candidate.x < rect.x + rect.width &&
      candidate.x + candidate.width > rect.x &&
      candidate.y < rect.y + rect.height &&
      candidate.y + candidate.height > rect.y
    )
    if (!collides) return { x: candidate.x, y: candidate.y }
  }
}

function addEdge(list: BridgeLink[], source: string, target: string, prefix: string): void {
  if (source === target) return
  if (list.some((edge) =>
    (edge.source === source && edge.target === target) ||
    (edge.source === target && edge.target === source))) return
  list.push({ id: edgeId(prefix, source, target), source, target })
}

function nodeProjects(workspace: Workspace, nodeId: string): Project[] {
  return workspace.projects.filter((project) => project.nodes.some((node) => node.id === nodeId))
}

function headlessLinkEndpoint(
  node: CanvasNodeState,
  runtimeAgentId: ((nodeId: string) => string | undefined) | undefined
): LinkEndpoint {
  const agentId = node.kind === 'terminal' ? node.agentId ?? runtimeAgentId?.(node.id) : undefined
  return {
    kind: node.kind,
    contextCapable: !!agentId && canContextLink(agentId as AgentId)
  }
}

function isDescendant(
  nodes: readonly CanvasNodeState[],
  candidateId: string,
  ancestorId: string
): boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const seen = new Set<string>()
  let current = byId.get(candidateId)
  while (current?.parentId && !seen.has(current.parentId)) {
    if (current.parentId === ancestorId) return true
    seen.add(current.parentId)
    current = byId.get(current.parentId)
  }
  return false
}

/** Persist frames before their descendants, matching React Flow's hydration requirement. */
function groupsFirst(nodes: CanvasNodeState[]): CanvasNodeState[] {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const emitted = new Set<string>()
  const visiting = new Set<string>()
  const groups: CanvasNodeState[] = []
  const emit = (node: CanvasNodeState): void => {
    if (emitted.has(node.id) || node.kind !== 'group') return
    if (visiting.has(node.id)) return
    visiting.add(node.id)
    const parent = node.parentId ? byId.get(node.parentId) : undefined
    if (parent?.kind === 'group') emit(parent)
    visiting.delete(node.id)
    if (!emitted.has(node.id)) {
      emitted.add(node.id)
      groups.push(node)
    }
  }
  nodes.forEach(emit)
  return [...groups, ...nodes.filter((node) => node.kind !== 'group')]
}

/** Re-fit one persisted group around its direct children without moving them in parent space. */
function fitGroupToChildren(
  nodes: CanvasNodeState[],
  groupId: string
): CanvasNodeState[] {
  const group = nodes.find((node) => node.id === groupId)
  if (!group || group.kind !== 'group') return nodes
  const children = nodes.filter((node) => node.parentId === groupId)
  if (!children.length) return nodes
  const absoluteX = (child: CanvasNodeState): number => group.position.x + child.position.x
  const absoluteY = (child: CanvasNodeState): number => group.position.y + child.position.y
  const minX = Math.min(...children.map(absoluteX))
  const minY = Math.min(...children.map(absoluteY))
  const maxX = Math.max(...children.map((child) => absoluteX(child) + child.size.width))
  const maxY = Math.max(...children.map((child) => absoluteY(child) + child.size.height))
  const x = minX - GROUP_PAD
  const y = minY - GROUP_PAD - GROUP_HEADER
  const size = {
    width: maxX - minX + GROUP_PAD * 2,
    height: maxY - minY + GROUP_PAD * 2 + GROUP_HEADER
  }
  return nodes.map((node) => {
    if (node.id === groupId) return { ...node, position: { x, y }, size }
    if (node.parentId === groupId) {
      return {
        ...node,
        position: { x: absoluteX(node) - x, y: absoluteY(node) - y }
      }
    }
    return node
  })
}

function fitAncestorChain(
  nodes: CanvasNodeState[],
  groupId: string | undefined
): CanvasNodeState[] {
  let next = nodes
  let currentId = groupId
  const seen = new Set<string>()
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId)
    next = fitGroupToChildren(next, currentId)
    currentId = next.find((node) => node.id === currentId)?.parentId
  }
  return next
}

function groupPersistedNodes(
  nodes: CanvasNodeState[],
  ids: string[],
  groupIndex: number,
  label: string | undefined,
  color: NodeColor | undefined
): { nodes: CanvasNodeState[]; groupId: string; changed: CanvasNodeState[] } | null {
  const selected = new Set(ids)
  const members = nodes.filter((node) => selected.has(node.id))
  if (!members.length || new Set(members.map((node) => node.parentId ?? null)).size !== 1) {
    return null
  }
  if (
    members.some((member) =>
      members.some(
        (other) => other.id !== member.id && isDescendant(nodes, other.id, member.id)
      )
    )
  ) {
    return null
  }

  const minX = Math.min(...members.map((node) => node.position.x))
  const minY = Math.min(...members.map((node) => node.position.y))
  const maxX = Math.max(...members.map((node) => node.position.x + node.size.width))
  const maxY = Math.max(...members.map((node) => node.position.y + node.size.height))
  const x = minX - GROUP_PAD
  const y = minY - GROUP_PAD - GROUP_HEADER
  const parentId = members[0].parentId
  const group: CanvasNodeState = {
    id: nextId('group'),
    kind: 'group',
    position: { x, y },
    size: {
      width: maxX - minX + GROUP_PAD * 2,
      height: maxY - minY + GROUP_PAD * 2 + GROUP_HEADER
    },
    title: label || `Group ${groupIndex + 1}`,
    color: color ?? NODE_COLORS[groupIndex % NODE_COLORS.length],
    group: null,
    ...(parentId ? { parentId } : {})
  }
  const before = new Map(nodes.map((node) => [node.id, node]))
  const updated = nodes.map((node) =>
    selected.has(node.id)
      ? {
          ...node,
          parentId: group.id,
          position: { x: node.position.x - x, y: node.position.y - y }
        }
      : node
  )
  const next = groupsFirst(fitAncestorChain(groupsFirst([group, ...updated]), parentId))
  return {
    nodes: next,
    groupId: group.id,
    changed: next.filter((node) => !before.has(node.id) || before.get(node.id) !== node)
  }
}

function rootPosition(
  nodes: readonly CanvasNodeState[],
  node: CanvasNodeState
): { x: number; y: number } {
  const byId = new Map(nodes.map((candidate) => [candidate.id, candidate]))
  const seen = new Set<string>([node.id])
  let x = node.position.x
  let y = node.position.y
  let parentId = node.parentId
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const parent = byId.get(parentId)
    if (!parent) break
    x += parent.position.x
    y += parent.position.y
    parentId = parent.parentId
  }
  return { x, y }
}

/** Desktop `ungroupNodes` semantics over persisted nodes: direct children move up one level. */
function ungroupPersistedNodes(
  nodes: CanvasNodeState[],
  groupId: string
): { nodes: CanvasNodeState[]; promoted: CanvasNodeState[] } {
  const frame = nodes.find((node) => node.id === groupId)
  if (!frame || frame.kind !== 'group') return { nodes, promoted: [] }
  const parentId = frame.parentId
  const parent = parentId ? nodes.find((node) => node.id === parentId && node.kind === 'group') : undefined
  const parentRoot = parent ? rootPosition(nodes, parent) : { x: 0, y: 0 }
  const promoted: CanvasNodeState[] = []
  const moved = nodes.map((node) => {
    if (node.parentId !== groupId) return node
    const root = rootPosition(nodes, node)
    const next: CanvasNodeState = {
      ...node,
      position: { x: root.x - parentRoot.x, y: root.y - parentRoot.y }
    }
    if (parent) next.parentId = parent.id
    else delete next.parentId
    promoted.push(next)
    return next
  })
  return {
    nodes: groupsFirst(moved.filter((node) => node.id !== groupId)),
    promoted
  }
}

/** Why one requested id of a `move` did not travel. Mirrors desktop's three skip reasons. */
type ReparentSkip = { id: string; why: 'unknown id' | 'already there' | 'would nest a frame in itself' }

/**
 * Move `ids` INTO an existing frame — or, with `groupId` null, OUT to the top level — keeping every
 * root-space position exactly where it is and growing the destination (and its own ancestors)
 * around them. The mirror of `groupPersistedNodes` for the case where the container already exists,
 * and the persisted twin of the renderer's `reparentNode`: a node that is an ancestor of the
 * destination is skipped rather than creating a cycle.
 *
 * `refitSources` is OPT-IN because the two callers want different things. The `move` VERB wants it
 * (a frame the nodes left is now sized around cards that are gone — desktop re-hugs it), while the
 * spawn tray's join deliberately does not: leaving that path byte-identical is why its behaviour is
 * unchanged by this option existing.
 */
function reparentPersistedNodes(
  nodes: CanvasNodeState[],
  ids: readonly string[],
  groupId: string | null,
  opts?: { refitSources?: boolean }
): { nodes: CanvasNodeState[]; changed: CanvasNodeState[]; moved: string[]; skipped: ReparentSkip[] } {
  const frame = groupId ? nodes.find((node) => node.id === groupId) : undefined
  if (groupId && frame?.kind !== 'group') {
    return { nodes, changed: [], moved: [], skipped: ids.map((id) => ({ id, why: 'unknown id' })) }
  }
  const frameRoot = frame ? rootPosition(nodes, frame) : { x: 0, y: 0 }
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const movable = new Set<string>()
  const skipped: ReparentSkip[] = []
  for (const id of ids) {
    const node = byId.get(id)
    if (!node) {
      skipped.push({ id, why: 'unknown id' })
    } else if (groupId && (id === groupId || isDescendant(nodes, groupId, id))) {
      skipped.push({ id, why: 'would nest a frame in itself' })
    } else if ((node.parentId ?? null) === groupId) {
      skipped.push({ id, why: 'already there' })
    } else {
      movable.add(id)
    }
  }
  if (!movable.size) return { nodes, changed: [], moved: [], skipped }
  const before = new Map(nodes.map((node) => [node.id, node]))
  // The frames the nodes are LEAVING, captured before the move rewrites their parentage.
  const sources = new Set(
    [...movable].map((id) => byId.get(id)?.parentId).filter((id): id is string => !!id)
  )
  const moved = nodes.map((node) => {
    if (!movable.has(node.id)) return node
    const root = rootPosition(nodes, node)
    const next: CanvasNodeState = {
      ...node,
      position: { x: root.x - frameRoot.x, y: root.y - frameRoot.y }
    }
    if (groupId) next.parentId = groupId
    else delete next.parentId
    return next
  })
  let next = groupId ? fitAncestorChain(moved, groupId) : moved
  if (opts?.refitSources) {
    for (const sourceId of sources) {
      if (sourceId !== groupId) next = fitAncestorChain(next, sourceId)
    }
  }
  next = groupsFirst(next)
  return {
    nodes: next,
    changed: next.filter((node) => before.get(node.id) !== node),
    moved: [...movable],
    skipped
  }
}

/** Persisted records as layout subjects: the size is the stored rect, never a measured one. */
function arrangeSubjects(nodes: readonly CanvasNodeState[]): ArrangeSubject[] {
  return nodes.map((node) => ({
    id: node.id,
    parentId: node.parentId,
    position: node.position,
    width: node.size.width,
    height: node.size.height
  }))
}

/**
 * Apply a shared layout position map to persisted records, then re-hug the container frame (and
 * its ancestors) around the tidied result — the same follow-up the renderer does, and the reason
 * `arrange` is the fix for a freshly grouped frame being too wide.
 */
function applyPersistedPositions(
  nodes: CanvasNodeState[],
  positions: Map<string, { x: number; y: number }>,
  container: string | null
): CanvasNodeState[] {
  if (!positions.size) return nodes
  const laid = nodes.map((node) =>
    positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node
  )
  return groupsFirst(container ? fitAncestorChain(laid, container) : laid)
}

/**
 * Did this record actually change? Compared by VALUE, not object identity: `fitGroupToChildren`
 * rebuilds every child of a frame it touches even when the numbers come out the same, and an
 * ownership gate built on identity would then refuse a caller over a node nothing moved.
 */
function structurallyChanged(before: CanvasNodeState, after: CanvasNodeState): boolean {
  return (
    before.position.x !== after.position.x ||
    before.position.y !== after.position.y ||
    before.size.width !== after.size.width ||
    before.size.height !== after.size.height ||
    (before.parentId ?? null) !== (after.parentId ?? null)
  )
}

/**
 * Every record a structural transform would rewrite — and the exact set `move`, `ungroup`,
 * `arrange` and `align` hand to the creator-ownership gate.
 *
 * Those four reach further than any other v1 verb: re-hugging a frame moves the frame AND re-bases
 * every remaining child of it, and dissolving one rewrites each member it promotes. So the plan is
 * computed against the loaded snapshot first and the ledger is asked about the collateral too. An
 * unowned member anywhere in the set refuses the WHOLE request; nothing is applied, exactly like
 * `close`. The honest consequence is stated in the agent-facing skill text: a frame the caller did
 * not open cannot be a `move` destination, because growing it is a write to somebody else's node.
 *
 * A removed record never appears here (it is not in `after`), so `ungroup` asks about its frame by
 * name in addition to this set.
 */
function writtenRecords(
  before: readonly CanvasNodeState[],
  after: readonly CanvasNodeState[]
): CanvasNodeState[] {
  const was = new Map(before.map((node) => [node.id, node]))
  return after.filter((node) => {
    const previous = was.get(node.id)
    return !previous || structurallyChanged(previous, node)
  })
}

function ptyOptions(project: Project, node: CanvasNodeState): PtyCreateOptions {
  return {
    cwd: node.cwd || project.cwd,
    cols: TERMINAL_COLS,
    rows: TERMINAL_ROWS,
    persistKey: node.id,
    ownerProjectId: project.id,
    ...(node.agentId ? { agentId: node.agentId } : {}),
    ...(node.agentModel ? { agentModel: node.agentModel } : {}),
    ...(node.accountId ? { accountId: node.accountId } : {})
  }
}

class CreationReceiptRefusal extends Error {}

/**
 * Server-side canvas authoring and launch scheduler.
 *
 * Every workspace read/modify/save transaction is serialized. That is important even on one
 * Node event loop: WorkspaceStore.load/save both await filesystem operations, so two simultaneous
 * `/control/open-agent` calls would otherwise read the same snapshot and the later save would
 * erase the earlier node. PTY creation happens after the node is durable AND outside that
 * transaction queue, matching the renderer's recoverable failure direction: a spawn error leaves
 * a visible, reopenable node instead of an invisible tmux session, while a stalled backend cannot
 * prevent an unrelated workspace transaction from starting.
 */
export class HeadlessNodeFactory {
  private readonly spawnHandlerState: SpawnHandlerState
  private readonly mutationQueue: WorkspaceMutationQueue
  private attached = new Set<string>()
  /** Process-local proof that a caller created a node during THIS Server Edition run. */
  private ownership: HeadlessNodeOwnership
  /** Fresh server-spawned agents that have not emitted their first real working turn yet. */
  private awaitingFirstWorking = new Set<string>()
  /** Agent launches now outside the workspace lock; remember a working hook that wins that race. */
  private launchingAgents = new Set<string>()
  private workingSeenDuringLaunch = new Set<string>()
  /** Durable cards whose external PTY/command phase has not conclusively ended. */
  private launchesInFlight = new Set<string>()
  /** A close/stop that wins the race: a late backend must be killed, never orphaned. */
  private cancelledLaunches = new Set<string>()
  /** Verified hook identity learned at runtime, including agents started inside plain terminals. */
  private runtimeAgents = new Map<string, AgentId>()
  /** Plain/missing terminal records promoted by a verified hand launch. */
  private handLaunchedNodes = new Set<string>()
  /** Current-run terminal snapshots used only to reconstruct a live pane lost by a stale save. */
  private runtimeNodes = new Map<string, { projectId: string; node: CanvasNodeState; board?: Project['kanban'] }>()
  /** Bounded browser presentation cache. Never supplies creator or pane/project authority. */
  private clientNodes = new Map<string, { projectId: string; senderId: number; node: CanvasNodeState; absolutePosition: { x: number; y: number }; board?: Project['kanban'] }>()
  private clientRecoveryTimer?: ReturnType<typeof setTimeout>
  /** Keep the missing-card recovery warning to one line once per source. */
  private warnedRecoveredSources = new Set<string>()
  /** Nodes already noted as "open in an attached client, not yet saved" — its own set, so a later
   *  genuine recovery of the same node (client gone) still gets its restored-card warning. */
  private notedUnsavedSources = new Set<string>()
  /**
   * Server-local `open-project` grants. The browser shell's grant ledger is process-local too,
   * but Server Edition has its own process and handler. A service restart deliberately clears
   * this map; `openProject()` can re-establish a grant only for an exact, already-saved local
   * project path, so a surviving agent session is never stranded after that restart.
   */
  private projectGrants = new Map<string, Set<string>>()
  private retryCount = new Map<string, number>()
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private stopped = false

  constructor(private readonly deps: HeadlessNodeFactoryDeps) {
    this.ownership = deps.ownership ?? createHeadlessNodeOwnership()
    this.spawnHandlerState = deps.spawnHandlerState ?? new SpawnHandlerState({ now: deps.now })
    this.mutationQueue = deps.mutationQueue ?? new WorkspaceMutationQueue()
  }

  private async prepareCreation(source: { node: CanvasNodeState; project: Project }, project: Project,
    input: Record<string, string>, verified: boolean): Promise<PreparedCreation | { error: string }> {
    if (!verified) return { error: 'assistant_creation_verified_source_required' }
    const receipts = this.deps.creationReceipts
    if (!receipts) return { error: 'assistant_creation_evidence_unavailable' }
    const sourceNodeId = source.node.id
    const args = { ...input }

    if (args['task-id'] !== undefined && !organizationKey(args['task-id'])) {
      return { error: `assistant_creation_invalid_task: pass --task-id <stable task key>; ${creationKeyHelp}` }
    }
    if (args['creation-id'] !== undefined && !organizationKey(args['creation-id'])) {
      return { error: `assistant_creation_invalid_key: pass --creation-id <unique request key>; ${creationKeyHelp}` }
    }
    if (args.owner !== undefined && !organizationLabel(args.owner)) {
      return { error: 'assistant_creation_invalid_owner: pass --owner "<owner name>" (1–160 printable characters)' }
    }
    for (const flag of ['workstream', 'functional-role']) {
      if (args[flag] !== undefined && !organizationDimension(args[flag])) {
        return { error: `assistant_creation_invalid_organization: pass --${flag} <name>; ${creationDimensionHelp}` }
      }
    }
    if (!organizationId(project.id)) {
      return { error: 'assistant_creation_invalid_project: pass --project <valid project id> granted by open-project' }
    }
    if (args['organization-project'] !== undefined && args['organization-project'] !== project.id) {
      return { error: `assistant_creation_project_mismatch: omit --organization-project or pass --organization-project ${project.id}` }
    }

    // Resolve descriptive defaults only for the verified source. The saved creation key is a
    // locator; an exact match in the private creator ledger and acknowledged receipt proves it.
    // Legacy/manual agents may open ad-hoc work under their own session label.
    const creator = this.ownership.ownerOf(sourceNodeId)
    if (creator?.assistantCreationId && (args.owner === undefined || args['task-id'] === undefined || args.workstream === undefined)) {
      const key = source.node.assistantCreation?.creationId
      let inherited: OrganizationMetadata | undefined
      try {
        if (creator.projectId === source.project.id && organizationKey(key)) {
          const receipt = await receipts.find({
            principal: creator.sourceNodeId === OPS_OPERATOR_SOURCE_ID ? 'ops-bearer' : 'verified-node',
            sourceNodeId: creator.sourceNodeId, projectId: source.project.id
          }, key)
          if (receipt?.id === creator.assistantCreationId) {
            inherited = receipt.nodes.find((node) => node.nodeId === sourceNodeId)?.organization
            if (inherited) args['task-id'] ??= receipt.creation.taskId
          }
        }
      } catch {
        // An unreadable receipt cannot supply defaults.
      }
      if (!inherited && (args.owner === undefined || args['task-id'] === undefined)) {
        const missing = [args.owner === undefined ? '--owner "<owner name>"' : '',
          args['task-id'] === undefined ? '--task-id <stable task key>' : ''].filter(Boolean).join(' and ')
        return { error: `assistant_creation_caller_metadata_unavailable: caller receipt could not be verified; pass ${missing}` }
      }
      if (inherited) {
        args.owner ??= inherited.owner
        args.workstream ??= inherited.workstream
      }
    }

    args.owner ??= `Session ${sourceNodeId}`
    args['task-id'] ??= `ad-hoc-${randomUUID()}`
    args['creation-id'] ??= randomUUID()
    args['organization-project'] ??= project.id
    args.workstream ??= 'ad-hoc'
    args['functional-role'] ??= 'worker'

    const { creation, organization } = creationFromArgs(args)
    if (!creation && args['task-planning'] !== undefined) {
      return { error: 'assistant_creation_invalid_planning: pass --task-planning with valid JSON whose taskId matches --task-id' }
    }
    const refusal = creationAdmission(creation, organization, project.id, args['creation-id'])
    if (refusal) return { error: refusal }
    try {
      const held = await receipts.find({ principal: 'verified-node', sourceNodeId, projectId: project.id }, args['creation-id'])
      if (held) return { error: 'assistant_creation_receipt_exists_inspect_do_not_repeat' }
    } catch { return { error: 'assistant_creation_receipt_unconfirmed_inspect_do_not_repeat' } }
    return { args, creation: creation!, organization: organization! }
  }

  private async recordCreation(sourceNodeId: string, project: Project, prepared: PreparedCreation, nodes: CanvasNodeState[]) {
    const { args, creation, organization } = prepared
    if (creationAdmission(creation, organization, project.id, args['creation-id']) || !this.deps.creationReceipts) throw new Error('assistant_creation_admission_failed')
    const fingerprint = createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))))).digest('hex')
    let receipt
    try {
      receipt = await this.deps.creationReceipts.record({ principal: 'verified-node', sourceNodeId, projectId: project.id },
        creation, nodes.map(n => ({ nodeId: n.id, organization })), fingerprint)
    } catch (error) { throw new CreationReceiptRefusal('assistant_creation_receipt_unconfirmed_inspect_do_not_repeat', { cause: error }) }
    for (const node of nodes) {
      node.assistantCreation = creation
      node.taskPlanning = planningAtCreation(creation.taskId, organization.functionalRole, creation.planning)
      // Structural nodes carry the same immutable ownership intent, but are not terminal
      // organization targets. Receipt admission must not depend on Kanban eligibility.
      if (node.kind !== 'terminal') {
        node.organization = { version: 1, mode: 'manual', metadata: organization, columnId: null,
          sequence: 1, receiptId: receipt.id }
        continue
      }
      const plan = planOrganization(project, node, organization, { attested: true, creating: true })
      if (!plan.organization) throw new Error('assistant_creation_organization_failed')
      node.organization = { ...plan.organization, receiptId: receipt.id }
      project.kanban = placeNode(project.kanban, node.id, { columnId: plan.to, index: -1, previous: null, next: null })
    }
    return receipt
  }

  private async runCreationExclusive<T>(operation: string, work: () => Promise<T>): Promise<T | ServerControlReply> {
    try { return await this.runExclusive(operation, work) }
    catch (error) {
      if (error instanceof CreationReceiptRefusal) return { ok: false, error: error.message }
      throw error
    }
  }

  private runExclusive<T>(operation: string, work: () => Promise<T>): Promise<T> {
    const ticket = this.spawnHandlerState.enqueue(operation)
    const tracked = async (): Promise<T> => {
      ticket.start()
      try {
        const value = await work()
        ticket.finish()
        return value
      } catch (error) {
        ticket.finish(error)
        throw error
      }
    }
    return this.mutationQueue.run(tracked)
  }

  /** Synchronous, non-blocking snapshot used by `/opsapi/health`. */
  spawnHandlerSnapshot(): SpawnHandlerSnapshot {
    return this.spawnHandlerState.snapshot()
  }

  private runtimeAgentId = (nodeId: string): string | undefined =>
    this.runtimeAgents.get(nodeId) ?? this.deps.agentIdOf?.(nodeId)

  private recoveryBoard(project: Project, nodeId: string): Project['kanban'] | null {
    const board = project.kanban
    if (board === undefined) return undefined
    if (!board || !Array.isArray(board.columns) || !Array.isArray(board.assignments)) return null
    const columns = new Set<string>(), assigned = new Set<string>()
    for (const c of board.columns) {
      if (!c || typeof c.id !== 'string' || !c.id.trim() || columns.has(c.id) ||
          typeof c.title !== 'string' || !c.title.trim()) return null
      columns.add(c.id)
    }
    for (const a of board.assignments) {
      if (!a || typeof a.nodeId !== 'string' || !a.nodeId.trim() || assigned.has(a.nodeId) ||
          typeof a.columnId !== 'string' || !columns.has(a.columnId)) return null
      assigned.add(a.nodeId)
    }
    const assignments = board.assignments.filter(a => a.nodeId === nodeId)
    return structuredClone({ columns: board.columns.filter(c => assignments.some(a => a.columnId === c.id)), assignments,
      meta: Array.isArray(board.meta) ? board.meta.filter(m => m.nodeId === nodeId) : undefined,
      manualAssignments: board.manualAssignments?.[nodeId] ? { [nodeId]: true as const } : undefined,
      manualAssignmentVersions: board.manualAssignmentVersions?.[nodeId] ? { [nodeId]: board.manualAssignmentVersions[nodeId] } : undefined })
  }

  private rememberRuntimeNode(project: Project, node: CanvasNodeState): void {
    if (node.kind !== 'terminal') return
    const board = this.recoveryBoard(project, node.id)
    if (board === null) { this.runtimeNodes.delete(node.id); return }
    this.runtimeNodes.set(node.id, { projectId: project.id, node: structuredClone(node), board })
  }

  /** A refused whole-workspace save still tells us how the user placed/named a fresh card.
   * Remember only presentation for a pane whose current-run project is already proven. */
  observeClientWorkspace(workspace: Workspace, source = { senderId: 0, accepted: false }): void {
    if (this.stopped || !workspace || !/^[a-f0-9]{64}$/.test(workspace.revision ?? '') || !Array.isArray(workspace.projects)) return
    for (const project of workspace.projects) {
      if (!project || project.ssh || !Array.isArray(project.nodes)) continue
      const byId = new Map(project.nodes.filter(n => n && isCanvasMutation({ op: 'upsert', node: n })).map(n => [n.id, n]))
      for (const node of byId.values()) {
        const board = this.recoveryBoard(project, node.id)
        if (board === null) continue
        if (node.kind !== 'terminal' || this.deps.paneProjectOf?.(node.id) !== project.id ||
          typeof node.title !== 'string' || typeof node.color !== 'string' ||
          !node.size || !Number.isFinite(node.size.width) || !Number.isFinite(node.size.height)) continue
        const prior = this.clientNodes.get(node.id)
        // A stale peer's refused snapshot must not rename/relocate the reporting tab's card.
        // Only a completed save can switch reporters. This is presentation, never ownership.
        if (prior?.projectId === project.id && prior.senderId !== source.senderId && !source.accepted) continue
        const absolutePosition = { ...node.position }, seen = new Set([node.id])
        let parent = node.parentId ? byId.get(node.parentId) : undefined
        while (parent && !seen.has(parent.id)) {
          seen.add(parent.id)
          absolutePosition.x += parent.position.x
          absolutePosition.y += parent.position.y
          parent = parent.parentId ? byId.get(parent.parentId) : undefined
        }
        if (!Number.isFinite(absolutePosition.x) || !Number.isFinite(absolutePosition.y)) continue
        // Whitelist presentation: client shell/cwd, agent identity, creator receipts and launch
        // commands cannot become part of a recovered card through a rejected save.
        const presentation: CanvasNodeState = {
          id: node.id, kind: 'terminal', title: oneLine(node.title).slice(0, 4096), color: node.color,
          position: { ...node.position }, size: { ...node.size },
          group: typeof node.group === 'string' ? node.group : null,
          ...(typeof node.parentId === 'string' ? { parentId: node.parentId } : {}),
          tags: Array.isArray(node.tags) ? node.tags.filter(t => typeof t === 'string').slice(0, 64).map(t => oneLine(t).slice(0, 256)) : [],
          ...(typeof node.titleAuto === 'boolean' ? { titleAuto: node.titleAuto } : {}),
          ...(typeof node.pinned === 'boolean' ? { pinned: node.pinned } : {}),
          ...(typeof node.manualPlacement === 'boolean' ? { manualPlacement: node.manualPlacement } : {}),
          ...(typeof node.collapsed === 'boolean' ? { collapsed: node.collapsed } : {})
        }
        this.clientNodes.delete(node.id)
        if (this.clientNodes.size >= 1024) this.clientNodes.delete(this.clientNodes.keys().next().value!)
        this.clientNodes.set(node.id, { projectId: project.id, senderId: source.senderId, node: presentation, absolutePosition, board })
      }
    }
    // Do not let repeated refused saves reset the deadline. Quiet shells need this path too:
    // their current-run pane provenance supplies identity without an agent hook.
    if (this.clientNodes.size && this.clientRecoveryTimer === undefined) {
      this.clientRecoveryTimer = (this.deps.schedule ?? setTimeout)(() => {
        this.clientRecoveryTimer = undefined
        void this.runExclusive('client-card-recovery', async () => {
          if (this.stopped) return
          const current = await this.deps.workspaceStore.load({ sideline: false })
          for (const [nodeId] of this.clientNodes) {
            if (sourceProjects(current, nodeId).length) continue
            await this.recoverMissingSource(current, nodeId, this.runtimeAgentId(nodeId) as AgentId | undefined, true)
          }
        }).catch(error => console.warn('[server-canvas-control] could not persist observed browser cards', error))
      }, 10_000) as ReturnType<typeof setTimeout>
      this.clientRecoveryTimer?.unref?.()
    }
  }

  private sourceProjectError(nodeId: string, ambiguous = false): ServerControlReply {
    return {
      ok: false,
      error: ambiguous
        ? `source-node-project-ambiguous: ${nodeId} is saved in multiple projects; ` +
          'open the terminal from the canvas inside the target project'
        : `source-node-project-unavailable: ${nodeId} has no saved project; ` +
          'open the terminal from the canvas inside the target project'
    }
  }

  /** The card exists on an attached client's canvas; only that client's own save can publish it. */
  private sourceUnsavedError(nodeId: string): ServerControlReply {
    return {
      ok: false,
      error:
        `source-node-unsaved: ${nodeId} is open in a browser tab that has not saved ` +
        'the canvas yet; retry in a few seconds'
    }
  }

  private async paneIsAlive(nodeId: string): Promise<boolean> {
    try {
      if (this.deps.ptyManager.sessionPresence) {
        return (await this.deps.ptyManager.sessionPresence(nodeId)) === 'alive'
      }
      return await this.deps.ptyManager.sessionExists(nodeId)
    } catch {
      return false
    }
  }

  /**
   * Recover only with original observed presentation, a live pane, and current-run spawn
   * provenance naming one loaded local project. Hooks can also request this recovery. The
   * project file alone can prove none of those facts, so it never participates in this decision.
   *
   * Give attached clients ten seconds to save. After that, original observed presentation can
   * be published without minting a replacement identity, title or board placement.
   */
  private async recoverMissingSource(
    workspace: Workspace,
    nodeId: string,
    agentId?: AgentId,
    allowAttached = false
  ): Promise<{ project: Project; node: CanvasNodeState } | 'attached' | null> {
    // Before anything is built, including the remembered-runtime-node branch: a live tab's state
    // beats any memory of ours.
    if (!allowAttached && this.deps.ptyManager.hasAttachedClient?.(nodeId)) {
      if (!this.notedUnsavedSources.has(nodeId)) {
        this.notedUnsavedSources.add(nodeId)
        console.info(
          `[server-canvas-control] source ${nodeId} is open in an attached client ` +
            'but not yet saved; awaiting its save'
        )
      }
      return 'attached'
    }
    const projectId = this.deps.paneProjectOf?.(nodeId)
    const project = projectId
      ? workspace.projects.find((candidate) => candidate.id === projectId && !candidate.ssh)
      : undefined
    if (!project || project.deletedEntities?.nodes?.includes(nodeId) || !(await this.paneIsAlive(nodeId))) return null

    const remembered = this.runtimeNodes.get(nodeId)
    const client = this.clientNodes.get(nodeId)
    const presentation = client?.projectId === project.id ? client : undefined
    // Pane identity proves which process survived, not how the operator named or filed its card.
    // With no presentation evidence, leave recovery pending instead of fabricating an ungrouped
    // replacement that background filing could treat as new work.
    const prior = presentation ?? (remembered?.projectId === project.id ? remembered : undefined)
    if (!prior) return null
    const board = prior.board
    const assignment = board?.assignments.find(a => a.nodeId === nodeId)
    if (!project.kanban && board?.columns.length) project.kanban = { columns: structuredClone(board.columns), assignments: [] }
    const hasCurrentPlacement = !!project.kanban?.manualAssignments?.[nodeId] ||
      !!project.kanban?.assignments.some(a => a.nodeId === nodeId)
    if (assignment && !hasCurrentPlacement && project.kanban?.columns.filter(c => c.id === assignment.columnId).length !== 1) return null
    const node: CanvasNodeState = remembered?.projectId === project.id
      ? { ...structuredClone(remembered.node), agentId }
      : { ...structuredClone(prior.node), ...(project.cwd ? { cwd: project.cwd } : {}), agentId }
    if (presentation) {
      // Omission in the latest browser presentation clears an old parent or override too.
      for (const key of ['parentId', 'titleAuto', 'pinned', 'manualPlacement', 'collapsed'] as const) delete node[key]
      Object.assign(node, structuredClone(presentation.node), { agentId })
      if (node.parentId && !project.nodes.some(n => n.id === node.parentId && n.kind === 'group')) {
        delete node.parentId
        node.group = null
        node.position = { ...presentation.absolutePosition }
      }
    }
    // Restore only this card's board content. Other cards and current columns remain authoritative.
    // Existing manual intent is newer than a missing-card snapshot and must never be replaced.
    if (project.kanban && !project.kanban.manualAssignments?.[nodeId] &&
        !project.kanban.assignments.some(a => a.nodeId === nodeId)) {
      if (assignment) project.kanban.assignments.push(structuredClone(assignment))
      if (board?.manualAssignments?.[nodeId]) {
        project.kanban.manualAssignments ??= {}
        project.kanban.manualAssignments[nodeId] = true
      }
      const manualVersion = board?.manualAssignmentVersions?.[nodeId]
      if (manualVersion) {
        project.kanban.manualAssignmentVersions ??= {}
        project.kanban.manualAssignmentVersions[nodeId] = manualVersion
      }
      const meta = board?.meta?.find(m => m.nodeId === nodeId)
      if (meta && !project.kanban.meta?.some(m => m.nodeId === nodeId)) {
        project.kanban.meta ??= []
        project.kanban.meta.push(structuredClone(meta))
      }
    }
    project.nodes.push(node)
    if (agentId) this.handLaunchedNodes.add(nodeId)
    await this.deps.workspaceStore.save(workspace)
    this.publish(project, [node])
    if (!this.warnedRecoveredSources.has(nodeId)) {
      this.warnedRecoveredSources.add(nodeId)
      console.warn(
        `[server-canvas-control] source ${nodeId} was missing from the workspace; ` +
          `restored it to project ${project.id} from live pane provenance`
      )
    }
    return { project, node }
  }

  /**
   * `OPS_OPERATOR_SOURCE_ID` is refused as a caller identity here, at the entry point every
   * mutating (`resolveSource`) and read-only (`readOnlySource`) verb resolves its source through —
   * before any lookup, mutation or `ownership.record` call. `ownsSpawn`'s refusal (see its own doc
   * comment) only stops a poisoned `ops-operator` node from CONTROLLING what the `/opsapi/nodes`
   * plane already created; a verified caller can still reach this far and open/spawn children,
   * which would then be recorded owned by that same sentinel and inherit its ops-plane-created
   * treatment (auto-force DELETE, `operatorCreated: true`, no-force PATCH). Refusing here closes
   * that off too: such a node can neither mutate an existing node nor spawn a new one.
   */
  private reservedCallerRefusal(sourceNodeId: string): ServerControlReply | undefined {
    if (sourceNodeId !== OPS_OPERATOR_SOURCE_ID) return undefined
    return {
      ok: false,
      error:
        `reserved-caller-identity: ${OPS_OPERATOR_SOURCE_ID} is the /opsapi/nodes operator ` +
        'plane\'s own ledger identity and may never act as a control-plane caller'
    }
  }

  private async resolveSource(
    workspace: Workspace,
    nodeId: string
  ): Promise<{ project: Project; node: CanvasNodeState } | ServerControlReply> {
    const reserved = this.reservedCallerRefusal(nodeId)
    if (reserved) return reserved
    const matches = sourceProjects(workspace, nodeId)
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) return this.sourceProjectError(nodeId, true)
    const agentId = this.runtimeAgents.get(nodeId)
    if (agentId) {
      const recovered = await this.recoverMissingSource(workspace, nodeId, agentId)
      if (recovered === 'attached') return this.sourceUnsavedError(nodeId)
      if (recovered) return recovered
    }
    return this.sourceProjectError(nodeId)
  }

  /**
   * A verified hook is the registration event for an agent started by hand in a terminal. Promote
   * only an existing plain terminal, or recover the strict live-pane/provenance case above. This
   * never records creator ownership: children already keyed to this source id stay keyed to it,
   * and unrelated nodes remain unrelated.
   */
  onHookRegistration(agentId: string, nodeId: string, verified: boolean): Promise<void> {
    if (this.stopped || !verified || !agentId || !nodeId) return Promise.resolve()
    const runtimeAgent = agentId as AgentId
    if (!canControlCanvas(runtimeAgent)) return Promise.resolve()
    return this.runExclusive('hook-registration', async () => {
      if (this.stopped) return
      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const matches = sourceProjects(workspace, nodeId)
      if (matches.length === 0) {
        const recovered = await this.recoverMissingSource(workspace, nodeId, runtimeAgent)
        // 'attached' skipped the card entirely, but the agent identity is still real: remember it
        // so the node is controllable the moment the client's own save lands.
        if (recovered) this.runtimeAgents.set(nodeId, runtimeAgent)
        return
      }
      if (matches.length !== 1) return
      const source = matches[0]
      if (source.node.kind !== 'terminal') return
      this.runtimeAgents.set(nodeId, runtimeAgent)
      this.rememberRuntimeNode(source.project, source.node)
      if (source.node.agentId) return
      source.node.agentId = runtimeAgent
      this.handLaunchedNodes.add(nodeId)
      await this.deps.workspaceStore.save(workspace)
      this.publish(source.project, [source.node])
    }).catch((error) => {
      console.warn(`[server-canvas-control] could not register hand-launched agent ${nodeId}`, error)
    })
  }

  /** Clear process-local state for cards the operator management plane removed. */
  forgetNodes(nodeIds: readonly string[]): void {
    for (const id of nodeIds) {
      // Operator removal can win the same race as agent close: its pre-persist destroy may observe
      // no backend while a non-cancellable create is still in flight. Preserve the cancellation
      // marker until launch cleanup can destroy any backend that appears late.
      if (this.launchesInFlight.has(id)) this.cancelledLaunches.add(id)
      this.ownership.forget(id)
      this.attached.delete(id)
      this.awaitingFirstWorking.delete(id)
      this.runtimeAgents.delete(id)
      this.handLaunchedNodes.delete(id)
      this.runtimeNodes.delete(id)
      this.clientNodes.delete(id)
      this.warnedRecoveredSources.delete(id)
      this.notedUnsavedSources.delete(id)
      this.retryCount.delete(id)
      const timer = this.retryTimers.get(id)
      if (timer) (this.deps.clearSchedule ?? clearTimeout)(timer)
      this.retryTimers.delete(id)
    }
  }

  private publishChangeSet(
    project: Project,
    nodes: readonly CanvasNodeState[],
    removedIds: readonly string[]
  ): void {
    this.deps.publishProject?.(project)
    const publishNode = this.deps.publishNode ?? ((projectId: string, node: CanvasNodeState) => {
      publishCanvasMutation(projectId, { op: 'upsert', node }, project.workspaceChange?.after)
    })
    const publishRemoval = this.deps.publishRemoval ?? ((projectId: string, nodeId: string) => {
      publishCanvasMutation(projectId, { op: 'remove', id: nodeId }, project.workspaceChange?.after)
    })
    for (const node of nodes) {
      this.rememberRuntimeNode(project, node)
      publishNode(project.id, node)
    }
    for (const nodeId of removedIds) {
      this.runtimeNodes.delete(nodeId)
      publishRemoval(project.id, nodeId)
    }
  }

  private publish(project: Project, nodes: readonly CanvasNodeState[]): void {
    this.publishChangeSet(project, nodes, [])
  }

  /**
   * Literal creator ownership: a caller may act only on nodes it freshly spawned this run.
   *
   * `OPS_OPERATOR_SOURCE_ID` is refused as a CALLER identity here unconditionally. It is the
   * `/opsapi/nodes` operator plane's own ledger stamp, but it is also, by construction, a
   * syntactically valid node id (`isSafeNodeId`), so a node whose own id happens to equal it — via
   * a hand-edited git-shared `.nodeterm/project.json` or a browser-side upsert (orphan-adopting a
   * hand-made `nt-ops-operator` tmux session is refused separately, before it ever gets a card, in
   * `core/orphan-adoption.ts`) — would otherwise get a real per-node token and, calling any verb as
   * `sourceNodeId: 'ops-operator'`, "own" every node the operator plane ever created.
   *
   * This closes the CONTROL direction: the one choke point every ownership check (`ownsMutation`,
   * `list`'s `openedByCaller`) already routes through. It does NOT by itself stop such a node from
   * spawning new children (which `ownership.record` would then stamp `sourceNodeId: 'ops-operator'`
   * too, inheriting the ops-plane-created treatment — auto-force DELETE, `operatorCreated: true`,
   * no-force PATCH) — that half is closed separately, at `resolveSource`/`readOnlySource`
   * (`reservedCallerRefusal`), the entry point every verb resolves its caller through before
   * reaching here at all. Together the two refusals mean such a node can neither control an
   * existing node nor spawn a new one.
   */
  ownsSpawn(sourceNodeId: string, nodeId: string): boolean {
    if (sourceNodeId === OPS_OPERATOR_SOURCE_ID) return false
    return this.ownership.ownerOf(nodeId)?.sourceNodeId === sourceNodeId
  }

  /**
   * A verified caller may mutate only a node it freshly created during this server run. A terminal
   * promoted from a verified hand launch gets one narrow addition: its own card metadata. This is
   * not creator ownership and never changes `ownerOf`, so the original director and every sibling
   * retain exactly their prior provenance.
   */
  private ownsMutation(sourceNodeId: string, nodeId: string): boolean {
    return (
      this.ownsSpawn(sourceNodeId, nodeId) ||
      (sourceNodeId === nodeId && this.handLaunchedNodes.has(sourceNodeId))
    )
  }

  /** All-or-nothing ownership gate: validate every id before any canvas or session mutation. */
  private unownedMutation(sourceNodeId: string, nodeIds: readonly string[]): string | undefined {
    return nodeIds.find((nodeId) => !this.ownsMutation(sourceNodeId, nodeId))
  }

  private ownershipRefusal(verb: string, sourceNodeId: string, nodeId: string): ServerControlReply {
    return {
      ok: false,
      error:
        `${verb}-not-owner: ${sourceNodeId} may modify only nodes it spawned during this server ` +
        `run; ${nodeId} was not spawned by this caller`
    }
  }

  private projectGranted(sourceNodeId: string, projectId: string): boolean {
    return this.projectGrants.get(sourceNodeId)?.has(projectId) ?? false
  }

  private grantProject(sourceNodeId: string, projectId: string): boolean {
    const grants = this.projectGrants.get(sourceNodeId) ?? new Set<string>()
    if (!grants.has(projectId) && grants.size >= GRANT_CAP) return false
    grants.add(projectId)
    this.projectGrants.set(sourceNodeId, grants)
    return true
  }

  private async attach(project: Project, node: CanvasNodeState): Promise<PtyCreateResult> {
    if (this.attached.has(node.id)) {
      return { sessionId: node.id, fresh: false }
    }
    const result = await this.deps.ptyManager.createHeadless(ptyOptions(project, node))
    if (result.sessionId) this.attached.add(node.id)
    return result
  }

  private resolveTarget(
    workspace: Workspace,
    source: { project: Project; node: CanvasNodeState },
    verb: string,
    args: Record<string, string>,
    verified: boolean
  ): Project | ServerControlReply {
    const targetId = args.project || source.project.id
    const target = workspace.projects.find((project) => project.id === targetId)
    const gate = gateProjectTarget({
      verified,
      verb,
      targetProjectId: args.project || undefined,
      callerProjectId: source.project.id,
      targetIsSsh: target ? !!target.ssh : undefined,
      granted: this.projectGranted(source.node.id, targetId)
    })
    if (gate !== 'allow') return { ok: false, error: gate.refuse }
    if (!target) return { ok: false, error: 'project-target-refused: target project is unavailable' }
    if (target.ssh) {
      return {
        ok: false,
        error: 'project-target-ssh-unsupported: Server Edition v1 only creates local sessions'
      }
    }
    return target
  }

  private resolveAfter(
    project: Project,
    raw: string | undefined,
    verb: string
  ): string[] | ServerControlReply {
    if (!raw) return []
    const ids = [...new Set(raw.split(',').map((id) => id.trim()).filter(Boolean))]
    for (const id of ids) {
      const node = project.nodes.find((candidate) => candidate.id === id)
      if (!node) return { ok: false, error: `${verb}: --after names no existing node (${id})` }
      const agentId = effectiveAgentId(node, this.runtimeAgentId)
      if (!agentId || !hasHooks(agentId)) {
        return {
          ok: false,
          error: `${verb}: --after ${id} is not an agent session that reports when it is done`
        }
      }
    }
    return ids
  }

  /**
   * Resolve the read-only verbs' one subject: the project that owns the CALLING node.
   *
   * Deliberately NOT inside `runExclusive`. Every other verb takes the workspace mutation lock
   * because it writes; a read that queued behind a 15-second agent launch would make the cheapest
   * verb in the surface the slowest one, and `list` is what an agent runs to orient itself when it
   * suspects something is stuck. `WorkspaceStore.load` returns a fresh snapshot, so a read
   * concurrent with a write sees either the before or the after state — never a torn one.
   */
  private async readOnlySource(
    verb: string,
    sourceNodeId: string,
    args: Record<string, string>
  ): Promise<{ project: Project; node: CanvasNodeState } | ServerControlReply> {
    const reserved = this.reservedCallerRefusal(sourceNodeId)
    if (reserved) return reserved
    const flagError = unsupportedFlags(args, new Set())
    if (flagError) return { ok: false, error: `${verb}: ${flagError}` }
    const workspace = await this.deps.workspaceStore.load({ sideline: false })
    const matches = sourceProjects(workspace, sourceNodeId)
    if (matches.length !== 1) return this.sourceProjectError(sourceNodeId, matches.length > 1)
    const source = matches[0]
    if (!sourceCanControl(source.node, this.runtimeAgentId)) {
      return { ok: false, error: 'source node is not a control-capable agent' }
    }
    return source
  }

  /**
   * Every node of the caller's project. READ-ONLY, so the creator ledger is REPORTED
   * (`opened-by-you`) rather than enforced: refusing to show a caller the nodes it did not open
   * would leave an orchestrator that restarted unable to see the canvas it is standing on, for a
   * disclosure the same caller could already get from `--after` refusals and its own project file.
   * Verified node identity is still required — that gate is at the control-handler boundary and
   * this verb takes it like every other one.
   */
  async list(sourceNodeId: string, args: Record<string, string>): Promise<ServerControlReply> {
    const source = await this.readOnlySource('list', sourceNodeId, args)
    if ('ok' in source) return source
    const entries = inventoryEntries(source.project, {
      stateOf: (nodeId) => this.deps.stateOf(nodeId),
      idleOf: this.deps.idleOf,
      agentIdOf: this.runtimeAgentId,
      openedByCaller: (nodeId) => this.ownsSpawn(sourceNodeId, nodeId)
    })
    return {
      ok: true,
      message: formatListMessage(source.project, sourceNodeId, entries),
      result: {
        project: { id: source.project.id, name: source.project.name },
        caller: sourceNodeId,
        nodes: entries
      }
    }
  }

  /**
   * The caller's project as a kanban board. The board file stores only column ASSIGNMENTS — the
   * cards are the canvas session nodes, derived live — so this reads `project.kanban` (which the
   * Server's own workspace files already round-trip) and never writes it; `assign` is the verb
   * that writes it. A project with no board on disk gets the virtual Ungrouped column and a line
   * saying so (columns appear once `assign --create` or the browser UI adds one), rather than the
   * renderer's lazy default columns, whose ids would exist nowhere.
   */
  async board(sourceNodeId: string, args: Record<string, string>): Promise<ServerControlReply> {
    const source = await this.readOnlySource('board', sourceNodeId, args)
    if ('ok' in source) return source
    const view = buildBoardView(source.project)
    return {
      ok: true,
      message: formatBoardMessage(source.project, sourceNodeId, view),
      result: {
        project: { id: source.project.id, name: source.project.name },
        columns: view.columns,
        ungrouped: view.ungrouped
      }
    }
  }

  /**
   * File one session card under a kanban column of the caller's project (desktop's `assign`).
   *
   * Deliberately NOT creator-ownership gated: this writes board metadata only. It never touches the
   * node, its group, or its session, and desktop classifies it non-destructive
   * (`isDestructiveVerb('assign') === false`), so a director may file a card it did not open.
   * Ownership still applies to every destructive verb. The verified-identity gate and the
   * control-capable-agent check are the same as the structural verbs'.
   *
   * `--column` is required, so an omitted flag can never silently unassign a card; `ungrouped`
   * unassigns on purpose. An unknown column is an error that lists the real ones, unless `--create`
   * is passed, which appends it (to a project with no board, a one-column board).
   */
  assign(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('assign', async () => {
      const flagError = unsupportedFlags(args, new Set(['node', 'column', 'before', 'create']))
      if (flagError) return { ok: false, error: `assign: ${flagError}` }
      const create = parseCreateFlag(args.create)
      if (create === undefined) {
        return { ok: false, error: 'assign: --create takes no value (or yes); got a different value' }
      }
      const source = await this.structuralSource('assign', sourceNodeId, verified)
      if ('ok' in source) return source
      const { workspace, project } = source

      const nodeId = (args.node ?? '').trim()
      const target = project.nodes.find((node) => node.id === nodeId)
      const cardTitle = target ? boardCardTitle(target) : null
      if (!target || cardTitle === null) {
        return { ok: false, error: `assign: --node names no session card (${nodeId || 'missing'})` }
      }
      const columnRef = (args.column ?? '').trim()
      if (!columnRef) return { ok: false, error: 'assign requires --column <id|title|ungrouped>' }
      const beforeId = (args.before ?? '').trim() || null

      let board = project.kanban
      let columnId = resolveBoardColumn(board, columnRef)
      let created = false
      if (columnId === undefined) {
        if (!create) {
          const titles = board?.columns.map((column) => column.title).join(', ') || '(none)'
          return {
            ok: false,
            error:
              `assign: no column "${columnRef}" - columns: ${titles}` +
              (board?.github ? '' : '; pass --create to add it')
          }
        }
        const added = addBoardColumn(board, columnRef)
        if (!added.ok) return { ok: false, error: added.error }
        board = added.board
        columnId = added.column.id
        created = true
      }

      // Ungrouped on a project with no board: the card is already there, and writing an empty
      // `kanban` would replace the browser's lazy default columns with none.
      if (columnId === null && !board) {
        return {
          ok: true,
          message: `moved ${cardTitle} to Ungrouped`,
          result: { node: nodeId, column: null, created: false }
        }
      }

      const next = assignBoardCard(board ?? { columns: [], assignments: [] }, nodeId, columnId, beforeId)
      project.kanban = next
      await this.deps.workspaceStore.save(workspace)
      this.publishChangeSet(project, [], [])
      const where = columnId
        ? next.columns.find((column) => column.id === columnId)?.title ?? columnId
        : 'Ungrouped'
      return {
        ok: true,
        message: `moved ${cardTitle} to ${where}`,
        result: { node: nodeId, column: columnId, created }
      }
    })
  }

  async openTerminal(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.open(sourceNodeId, 'open-terminal', args, verified)
  }

  /**
   * Re-open one exact local project that is already present in the Server workspace and mint a
   * process-local targeting grant for this verified caller. Server Edition still cannot create,
   * add, rename, recolor, or focus projects: those operations require the browser UI's explicit
   * confirmation. This narrow existing-only form is the restart recovery path for long-lived
   * agent nodes whose tmux sessions survive the Server process.
   */
  openProject(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('open-project', async () => {
      const flagError = unsupportedFlags(args, new Set(['cwd']))
      if (flagError) return { ok: false, error: `open-project: ${flagError}` }
      if (!verified) {
        return {
          ok: false,
          error: 'open-project-identity-refused: Server Edition open-project requires verified node identity'
        }
      }

      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }
      if (source.project.ssh) {
        return {
          ok: false,
          error: 'open-project-local-only: open-project is not available from an SSH project — do not retry'
        }
      }

      const rawCwd = args.cwd ?? ''
      if (!path.isAbsolute(rawCwd)) {
        return {
          ok: false,
          error: 'open-project-cwd-invalid: --cwd must be an absolute path to an existing saved local project'
        }
      }
      const cwd = path.resolve(rawCwd)
      const target = workspace.projects.find(
        (project) => !project.ssh && !!project.cwd && path.resolve(project.cwd) === cwd
      )
      if (!target) {
        return {
          ok: false,
          error:
            'open-project-server-existing-only: Server Edition can only re-open an exact saved ' +
            'local project path; add the project in the UI first — do not retry this path'
        }
      }
      if (!this.grantProject(sourceNodeId, target.id)) {
        return {
          ok: false,
          error: 'open-project-grant-cap: this session already holds the maximum number of project grants'
        }
      }

      return {
        ok: true,
        message: `re-opened saved local project ${target.id}; cross-project grant restored`,
        result: {
          projectId: target.id,
          name: target.name,
          cwd,
          created: false,
          serverExistingOnly: true
        }
      }
    })
  }

  async openAgent(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.open(sourceNodeId, 'open-agent', args, verified)
  }

  close(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('close', async () => {
      const flagError = unsupportedFlags(args, new Set(['node']))
      if (flagError) return { ok: false, error: `close: ${flagError}` }
      if (!verified) {
        return {
          ok: false,
          error: 'close-identity-refused: Server Edition close requires verified node identity'
        }
      }

      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }

      const ids = [...new Set((args.node ?? '').split(',').map((id) => id.trim()).filter(Boolean))]
      if (!ids.length) return { ok: false, error: 'close requires --node <id>' }

      // Validate the WHOLE list before killing anything. A mixed owned/unowned request is one
      // refusal, never a partial destructive success whose surviving ids the caller must guess.
      const frameIds = new Set<string>()
      for (const id of ids) {
        // Route through `ownsSpawn` rather than reading `this.ownership.ownerOf` directly: it is
        // the one choke point that also refuses `sourceNodeId === OPS_OPERATOR_SOURCE_ID` as a
        // caller identity (see its own doc comment) — a duplicated inline check here bypassed that.
        if (!this.ownsSpawn(sourceNodeId, id)) {
          return {
            ok: false,
            error: `close-not-owner: ${sourceNodeId} did not spawn ${id} during this server run`
          }
        }
        const ownership = this.ownership.ownerOf(id)!
        const project = workspace.projects.find((candidate) => candidate.id === ownership.projectId)
        const target = project?.nodes.find((node) => node.id === id)
        if (target?.kind === 'group') {
          const unownedChild = this.unownedMutation(
            sourceNodeId,
            project!.nodes.filter((node) => node.parentId === id).map((node) => node.id)
          )
          if (unownedChild) return this.ownershipRefusal('close', sourceNodeId, unownedChild)
          frameIds.add(id)
        }
      }

      // Kill terminal panes first: the durable canvas must never lose a session whose outcome is
      // unknown. Frames have no PTY; closing one is the desktop `ungroup` transform followed by
      // removal of the frame alone, regardless of who owns its members.
      for (const id of ids) {
        if (!frameIds.has(id) && this.launchesInFlight.has(id)) this.cancelledLaunches.add(id)
      }
      await Promise.all(
        ids
          .filter((id) => !frameIds.has(id))
          .map((id) => this.deps.ptyManager.destroySession(null, id, { everySocket: true }))
      )

      const removedByProject = new Map<Project, string[]>()
      const changedByProject = new Map<Project, Map<string, CanvasNodeState>>()
      for (const id of ids) {
        const projectId = this.ownership.ownerOf(id)!.projectId
        const project = workspace.projects.find((candidate) => candidate.id === projectId)
        const target = project?.nodes.find((node) => node.id === id)
        if (!project || !target) continue
        if (target.kind === 'group') {
          const ungrouped = ungroupPersistedNodes(project.nodes, id)
          project.nodes = ungrouped.nodes
          const changed = changedByProject.get(project) ?? new Map<string, CanvasNodeState>()
          for (const node of ungrouped.promoted) changed.set(node.id, node)
          changedByProject.set(project, changed)
        } else {
          project.nodes = project.nodes.filter((node) => node.id !== id)
        }
        if (project.ropes) {
          project.ropes = project.ropes.filter((edge) => edge.source !== id && edge.target !== id)
        }
        if (project.bridges) {
          project.bridges = project.bridges.filter((edge) => edge.source !== id && edge.target !== id)
        }
        const removed = removedByProject.get(project) ?? []
        removed.push(id)
        removedByProject.set(project, removed)
      }

      if (removedByProject.size) {
        await this.deps.workspaceStore.save(workspace)
        for (const [project, removed] of removedByProject) {
          const surviving = project.nodes.map((node) => node.id)
          const changed = [...(changedByProject.get(project)?.values() ?? [])].filter((node) =>
            surviving.includes(node.id)
          )
          this.publishChangeSet(project, changed, removed)
        }
      }

      this.forgetNodes(ids)
      return {
        ok: true,
        message: `closed ${ids.length} owned node(s): ${ids.join(', ')}`,
        result: { ids, id: ids[0] }
      }
    })
  }

  link(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('link', async () => {
      const flagError = unsupportedFlags(args, new Set(['from', 'to']))
      if (flagError) return { ok: false, error: `link: ${flagError}` }
      if (!verified) {
        return {
          ok: false,
          error: 'link-identity-refused: Server Edition link requires verified node identity'
        }
      }

      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }

      const from = (args.from ?? sourceNodeId).trim()
      const targets = (args.to ?? '').split(',').map((id) => id.trim()).filter(Boolean)
      if (!targets.length) return { ok: false, error: 'link requires --to <id,id>' }

      // An arbitrary `--from` is allowed, but every endpoint still belongs to the caller's one
      // project. Refuse the whole request before appending anything if a named id resolves across
      // that boundary (or ambiguously in more than one saved project).
      for (const id of [from, ...targets]) {
        const projects = nodeProjects(workspace, id)
        if (projects.length && (projects.length !== 1 || projects[0].id !== source.project.id)) {
          return {
            ok: false,
            error: `link-project-refused: ${id} is not exclusively in the caller's project`
          }
        }
      }
      const byId = new Map(source.project.nodes.map((node) => [node.id, node]))
      const operatorChild = (id: string): boolean => {
        if (from !== sourceNodeId || byId.get(id)?.kind !== 'terminal') return false
        const owner = this.ownership.ownerOf(id)
        return owner?.sourceNodeId === OPS_OPERATOR_SOURCE_ID && !!owner.assistantCreationId &&
          owner.projectId === source.project.id && owner.contextParentNodeId === sourceNodeId
      }
      if (!this.ownsMutation(sourceNodeId, from) && !targets.every(operatorChild)) {
        return this.ownershipRefusal('link', sourceNodeId, from)
      }
      const unowned = targets.find((id) => !this.ownsMutation(sourceNodeId, id) && !operatorChild(id))
      if (unowned) return this.ownershipRefusal('link', sourceNodeId, unowned)

      if (!byId.has(from)) {
        return { ok: false, error: `link: --from names no existing node (${from})` }
      }
      const existing = [...(source.project.bridges ?? [])]
      const plan = planBridges(
        from,
        targets,
        (id) => {
          const node = byId.get(id)
          return node ? headlessLinkEndpoint(node, this.runtimeAgentId) : null
        },
        existing
      )
      if (!plan.edges.length) {
        return {
          ok: false,
          error: `link: nothing linked — ${plan.skipped
            .map((skipped) => `${skipped.id}: ${skipped.why}`)
            .join('; ')}`
        }
      }

      source.project.bridges = [...existing, ...plan.edges]
      await this.deps.workspaceStore.save(workspace)
      // An edge-only change has no node mutation to publish; the full-project event is the fanout.
      this.publish(source.project, [])
      const note = plan.skipped.length
        ? ` (skipped ${plan.skipped.map((skipped) => `${skipped.id}: ${skipped.why}`).join('; ')})`
        : ''
      return {
        ok: true,
        message: `linked ${from} ↔ ${plan.linked.join(', ')}${note}`,
        result: { from, linked: plan.linked, skipped: plan.skipped }
      }
    })
  }

  group(sourceNodeId: string, args: Record<string, string>, verified = false): Promise<ServerControlReply> {
    return this.runCreationExclusive('group', async () => {
      const flagError = unsupportedFlags(args, new Set(['nodes', 'label', 'color', ...creationFlags]))
      if (flagError) return { ok: false, error: `group: ${flagError}` }
      let color: NodeColor | undefined
      if (args.color !== undefined) {
        if (!isNodeColor(args.color)) return { ok: false, error: invalidNodeColorMessage() }
        color = args.color
      }
      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }

      const creation = await this.prepareCreation(source, source.project, args, verified)
      if ('error' in creation) return { ok: false, error: creation.error }
      const ids = (args.nodes ?? '').split(',').map((id) => id.trim()).filter(Boolean)
      const unowned = this.unownedMutation(sourceNodeId, ids)
      if (unowned) return this.ownershipRefusal('group', sourceNodeId, unowned)
      const resolvable = ids.filter((id) => source.project.nodes.some((node) => node.id === id))
      if (!resolvable.length) {
        return { ok: false, error: 'group: none of the given node ids exist' }
      }
      const grouped = groupPersistedNodes(
        source.project.nodes,
        resolvable,
        source.project.nodes.filter((node) => node.kind === 'group').length,
        args.label ? oneLine(args.label) : undefined,
        color
      )
      if (!grouped) {
        return {
          ok: false,
          error:
            'group: nodes must be siblings in one container and may not include an ancestor with its descendant'
        }
      }

      source.project.nodes = grouped.nodes
      const receipt = await this.recordCreation(sourceNodeId, source.project, creation, source.project.nodes.filter(n => n.id === grouped.groupId))
      await this.deps.workspaceStore.save(workspace)
      this.ownership.record(grouped.groupId, {
        sourceNodeId,
        projectId: source.project.id, assistantCreationId: receipt.id
      })
      this.publish(source.project, grouped.changed)
      const skipped = ids.length - resolvable.length
      const note = skipped ? ` (${skipped} unknown id(s) skipped)` : ''
      return {
        ok: true,
        message: `grouped ${resolvable.length} node(s) into ${grouped.groupId}${note}`,
        result: { groupId: grouped.groupId, grouped: resolvable, skipped }
      }
    })
  }

  rename(sourceNodeId: string, args: Record<string, string>): Promise<ServerControlReply> {
    return this.runExclusive('rename', async () => {
      const flagError = unsupportedFlags(args, new Set(['node', 'title']))
      if (flagError) return { ok: false, error: `rename: ${flagError}` }
      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }

      const id = (args.node ?? '').trim()
      const projects = nodeProjects(workspace, id)
      if (projects.length && (projects.length !== 1 || projects[0].id !== source.project.id)) {
        return {
          ok: false,
          error: `rename-project-refused: ${id} is not exclusively in the caller's project`
        }
      }
      const target = source.project.nodes.find((node) => node.id === id)
      if (!target) return { ok: false, error: `rename: no node with id ${id}` }
      if (!this.ownsMutation(sourceNodeId, id)) {
        return this.ownershipRefusal('rename', sourceNodeId, id)
      }

      const title = oneLine(args.title ?? '')
      const renamed = { ...target, title, titleAuto: false }
      source.project.nodes = source.project.nodes.map((node) =>
        node.id === id ? renamed : node
      )
      await this.deps.workspaceStore.save(workspace)
      // Metadata only. In particular, Server Edition never mirrors `/rename` into the pane.
      this.publish(source.project, [renamed])
      return { ok: true, message: `renamed ${id} to "${title}"` }
    })
  }

  resize(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('resize', async () => {
      const flagError = unsupportedFlags(args, new Set(['node', 'size']))
      if (flagError) return { ok: false, error: `resize: ${flagError}` }
      if (!verified) {
        return {
          ok: false,
          error: 'resize-identity-refused: Server Edition resize requires verified node identity'
        }
      }
      if (args.size === undefined) {
        return { ok: false, error: 'resize requires --size compact|normal' }
      }
      const sizeName = resolveControlNodeSizeName(args.size)
      const size = resolveControlNodeSize(args.size, terminalSize(this.deps.settings()))
      if (!sizeName || !size) return { ok: false, error: controlNodeSizeError('resize') }

      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }

      const id = (args.node ?? '').trim()
      const projects = nodeProjects(workspace, id)
      if (projects.length && (projects.length !== 1 || projects[0].id !== source.project.id)) {
        return {
          ok: false,
          error: `resize-project-refused: ${id} is not exclusively in the caller's project`
        }
      }
      const target = source.project.nodes.find((node) => node.id === id)
      if (!target) return { ok: false, error: `resize: no node with id ${id}` }
      if (!this.ownsMutation(sourceNodeId, id)) {
        return this.ownershipRefusal('resize', sourceNodeId, id)
      }
      if (target.kind !== 'terminal') {
        return { ok: false, error: 'resize: target must be a terminal node' }
      }

      const resized = { ...target, size, controlSize: sizeName }
      source.project.nodes = source.project.nodes.map((node) =>
        node.id === id ? resized : node
      )
      await this.deps.workspaceStore.save(workspace)
      this.publish(source.project, [resized])
      return {
        ok: true,
        message: `resized ${id} to ${sizeName} (${size.width}×${size.height})`,
        result: { id, size }
      }
    })
  }

  color(sourceNodeId: string, args: Record<string, string>): Promise<ServerControlReply> {
    return this.runExclusive('color', async () => {
      const flagError = unsupportedFlags(args, new Set(['node', 'color']))
      if (flagError) return { ok: false, error: `color: ${flagError}` }
      if (!isNodeColor(args.color)) return { ok: false, error: invalidNodeColorMessage() }

      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }

      const ids = [...new Set((args.node ?? '').split(',').map((id) => id.trim()).filter(Boolean))]
      const unowned = this.unownedMutation(sourceNodeId, ids)
      if (unowned) return this.ownershipRefusal('color', sourceNodeId, unowned)
      const changed = ids
        .map((id) => source.project.nodes.find((node) => node.id === id))
        .filter((node): node is CanvasNodeState => !!node)
        .map((node) => ({ ...node, color: args.color }))
      if (!changed.length) {
        return { ok: false, error: 'color: none of the given node ids exist in the caller project' }
      }
      const byId = new Map(changed.map((node) => [node.id, node]))
      source.project.nodes = source.project.nodes.map((node) => byId.get(node.id) ?? node)
      await this.deps.workspaceStore.save(workspace)
      this.publish(source.project, changed)
      const skipped = ids.length - changed.length
      const note = skipped ? ` (${skipped} unknown id(s) skipped)` : ''
      return {
        ok: true,
        message: `colored ${changed.length} node(s) ${args.color}${note}`,
        result: { colored: changed.map((node) => node.id), skipped, color: args.color }
      }
    })
  }

  /**
   * The preamble every structural verb (`move`, `ungroup`, `arrange`, `align`) shares: the second
   * verified gate, the caller's project, and the control-capability check. The handler already
   * refuses an unverified request for the whole edition; this repeats it at the factory because
   * these four rewrite OTHER nodes' parentage and geometry, and a gate that exists in one place
   * only is a gate one refactor away from being gone.
   */
  private async structuralSource(
    verb: string,
    sourceNodeId: string,
    verified: boolean
  ): Promise<
    { workspace: Workspace; project: Project; node: CanvasNodeState } | ServerControlReply
  > {
    if (!verified) {
      return {
        ok: false,
        error: `${verb}-identity-refused: Server Edition ${verb} requires verified node identity`
      }
    }
    const workspace = await this.deps.workspaceStore.load({ sideline: false })
    const source = await this.resolveSource(workspace, sourceNodeId)
    if ('ok' in source) return source
    if (!sourceCanControl(source.node, this.runtimeAgentId)) {
      return { ok: false, error: 'source node is not a control-capable agent' }
    }
    return { workspace, project: source.project, node: source.node }
  }

  /**
   * Reparent nodes — or whole frame subtrees — INTO an existing frame, or out to the top level.
   * The one way to take a card OUT of a frame: `group` deliberately only wraps loose siblings, so
   * without this a canvas the spawn tray collected could only ever get more grouped.
   */
  move(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('move', async () => {
      const flagError = unsupportedFlags(args, new Set(['nodes', 'group']))
      if (flagError) return { ok: false, error: `move: ${flagError}` }
      const source = await this.structuralSource('move', sourceNodeId, verified)
      if ('ok' in source) return source
      const { workspace, project } = source

      const ids = [...new Set((args.nodes ?? '').split(',').map((id) => id.trim()).filter(Boolean))]
      if (!ids.length) return { ok: false, error: 'move requires --nodes <id,id>' }
      const raw = (args.group ?? '').trim()
      const toTop = !raw || ['top', 'none', 'ungrouped'].includes(raw.toLowerCase())
      const targetGroup = toTop ? null : raw

      for (const id of targetGroup ? [...ids, targetGroup] : ids) {
        const projects = nodeProjects(workspace, id)
        if (projects.length && (projects.length !== 1 || projects[0].id !== project.id)) {
          return {
            ok: false,
            error: `move-project-refused: ${id} is not exclusively in the caller's project`
          }
        }
      }
      if (targetGroup && !project.nodes.some((node) => node.id === targetGroup && node.kind === 'group')) {
        return { ok: false, error: `move: --group names no group frame (${targetGroup})` }
      }
      // Named ids first, so the caller is told about the node it asked for rather than about a
      // frame it never mentioned.
      const named = ids.filter((id) => project.nodes.some((node) => node.id === id))
      const unownedNamed = this.unownedMutation(
        sourceNodeId,
        targetGroup ? [...named, targetGroup] : named
      )
      if (unownedNamed) return this.ownershipRefusal('move', sourceNodeId, unownedNamed)

      const before = project.nodes
      const plan = reparentPersistedNodes(before, ids, targetGroup, { refitSources: true })
      if (!plan.moved.length) {
        return {
          ok: false,
          error: `move: nothing moved — ${plan.skipped
            .map((skip) => `${skip.id}: ${skip.why}`)
            .join('; ')}`
        }
      }
      const changed = writtenRecords(before, plan.nodes)
      const unowned = this.unownedMutation(sourceNodeId, changed.map((node) => node.id))
      if (unowned) return this.ownershipRefusal('move', sourceNodeId, unowned)

      project.nodes = plan.nodes
      await this.deps.workspaceStore.save(workspace)
      this.publish(project, changed)
      const where = targetGroup ? `into ${targetGroup}` : 'to the top level'
      const note = plan.skipped.length
        ? ` (skipped ${plan.skipped.map((skip) => `${skip.id}: ${skip.why}`).join('; ')})`
        : ''
      return {
        ok: true,
        message: `moved ${plan.moved.length} node(s) ${where}${note}`,
        result: { moved: plan.moved, group: targetGroup, skipped: plan.skipped }
      }
    })
  }

  /**
   * Dissolve a frame, promoting its direct children into the frame's OWN parent — not to the root,
   * which would move them by the whole ancestor offset. The nodes stay exactly where they look;
   * only the frame is removed.
   */
  ungroup(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('ungroup', async () => {
      const flagError = unsupportedFlags(args, new Set(['group']))
      if (flagError) return { ok: false, error: `ungroup: ${flagError}` }
      const source = await this.structuralSource('ungroup', sourceNodeId, verified)
      if ('ok' in source) return source
      const { workspace, project } = source

      const groupId = (args.group ?? '').trim()
      const projects = nodeProjects(workspace, groupId)
      if (projects.length && (projects.length !== 1 || projects[0].id !== project.id)) {
        return {
          ok: false,
          error: `ungroup-project-refused: ${groupId} is not exclusively in the caller's project`
        }
      }
      const frame = project.nodes.find((node) => node.id === groupId && node.kind === 'group')
      if (!frame) {
        return {
          ok: false,
          error: `ungroup: --group names no group frame (${groupId || 'missing'})`
        }
      }
      // The frame is REMOVED, so it never appears in the write-set diff — ask about it by name.
      if (!this.ownsMutation(sourceNodeId, groupId)) {
        return this.ownershipRefusal('ungroup', sourceNodeId, groupId)
      }

      const before = project.nodes
      const dissolved = ungroupPersistedNodes(before, groupId)
      const unowned = this.unownedMutation(
        sourceNodeId,
        writtenRecords(before, dissolved.nodes).map((node) => node.id)
      )
      if (unowned) return this.ownershipRefusal('ungroup', sourceNodeId, unowned)

      project.nodes = dissolved.nodes
      // A frame carries no session, but it can carry edges; a removed node must never leave one.
      if (project.ropes) {
        project.ropes = project.ropes.filter(
          (edge) => edge.source !== groupId && edge.target !== groupId
        )
      }
      if (project.bridges) {
        project.bridges = project.bridges.filter(
          (edge) => edge.source !== groupId && edge.target !== groupId
        )
      }
      await this.deps.workspaceStore.save(workspace)
      this.publishChangeSet(project, dissolved.promoted, [groupId])
      this.forgetNodes([groupId])
      return {
        ok: true,
        message: `ungrouped ${groupId}, freed ${dissolved.promoted.length} node(s)`,
        result: { freed: dissolved.promoted.map((node) => node.id), group: groupId }
      }
    })
  }

  /** Tidy a set into a non-overlapping grid/row/column, then re-hug its frame. */
  arrange(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('arrange', async () => {
      const flagError = unsupportedFlags(args, new Set(['nodes', 'layout', 'cols']))
      if (flagError) return { ok: false, error: `arrange: ${flagError}` }
      if (args.layout !== undefined && !isArrangeLayout(args.layout)) {
        return { ok: false, error: 'arrange requires --layout grid|row|column' }
      }
      const layout: ArrangeLayout = isArrangeLayout(args.layout) ? args.layout : 'grid'
      const cols = args.cols ? parseInt(args.cols, 10) || undefined : undefined
      return this.layout('arrange', sourceNodeId, args, verified, `as ${layout}`, (subjects, ids) =>
        arrangePositions(subjects, ids, { layout, cols })
      )
    })
  }

  /** Snap a set to a shared edge or centre line, then re-hug its frame. */
  align(
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    return this.runExclusive('align', async () => {
      const flagError = unsupportedFlags(args, new Set(['nodes', 'edge']))
      if (flagError) return { ok: false, error: `align: ${flagError}` }
      if (!isAlignEdge(args.edge)) {
        return { ok: false, error: 'align requires --edge left|right|top|bottom|hcenter|vcenter' }
      }
      const edge: AlignEdge = args.edge
      return this.layout('align', sourceNodeId, args, verified, `to ${edge}`, (subjects, ids) =>
        alignPositions(subjects, ids, edge)
      )
    })
  }

  /**
   * The half `arrange` and `align` share: one coordinate space, one ownership gate over the whole
   * write set, one save. Both verbs run inside their own `runExclusive`, so this must NOT take the
   * lock again.
   */
  private async layout(
    verb: 'arrange' | 'align',
    sourceNodeId: string,
    args: Record<string, string>,
    verified: boolean,
    how: string,
    positionsOf: (
      subjects: ArrangeSubject[],
      ids: string[]
    ) => Map<string, { x: number; y: number }>
  ): Promise<ServerControlReply> {
    const source = await this.structuralSource(verb, sourceNodeId, verified)
    if ('ok' in source) return source
    const { workspace, project } = source

    const ids = [...new Set((args.nodes ?? '').split(',').map((id) => id.trim()).filter(Boolean))]
    if (!ids.length) return { ok: false, error: `${verb} requires --nodes <id,id>` }
    const subjects = arrangeSubjects(project.nodes)
    const container = commonContainerOf(subjects, ids)
    if (container === undefined) {
      const known = ids.filter((id) => project.nodes.some((node) => node.id === id))
      return {
        ok: false,
        error: known.length
          ? `${verb}: the nodes are in different containers — arrange the children of one frame (or top-level nodes) at a time`
          : `${verb}: none of the given node ids exist`
      }
    }
    const named = ids.filter((id) => project.nodes.some((node) => node.id === id))
    const unownedNamed = this.unownedMutation(sourceNodeId, named)
    if (unownedNamed) return this.ownershipRefusal(verb, sourceNodeId, unownedNamed)

    const before = project.nodes
    const next = applyPersistedPositions(before, positionsOf(subjects, ids), container)
    const changed = writtenRecords(before, next)
    const done = {
      ok: true as const,
      message: `${verb === 'arrange' ? 'arranged' : 'aligned'} ${named.length} node(s) ${how}`,
      result: { count: named.length, container }
    }
    // Already in that layout: an idempotent verb writes nothing rather than churning the file.
    if (!changed.length) return done
    const unowned = this.unownedMutation(sourceNodeId, changed.map((node) => node.id))
    if (unowned) return this.ownershipRefusal(verb, sourceNodeId, unowned)

    project.nodes = next
    await this.deps.workspaceStore.save(workspace)
    this.publish(project, changed)
    return done
  }

  private async open(
    sourceNodeId: string,
    verb: 'open-terminal' | 'open-agent',
    args: Record<string, string>,
    verified: boolean
  ): Promise<ServerControlReply> {
    const prepare = async (): Promise<ServerControlReply | PreparedNodeLaunch> => {
      const flagError = unsupportedFlags(
        args,
        verb === 'open-terminal'
          ? new Set(['count', 'cwd', 'cmd', 'after', 'project', ...creationFlags])
          : new Set([
              'agent',
              'count',
              'cwd',
              'prompt',
              'after',
              'project',
              'model',
              'remote-control',
              'size',
              'title',
              'sandbox',
              ...creationFlags
            ])
      )
      if (flagError) return { ok: false, error: `${verb}: ${flagError}` }
      if (!verified) {
        return {
          ok: false,
          error: `${verb}-identity-refused: Server Edition ${verb} requires verified node identity`
        }
      }

      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }
      const target = this.resolveTarget(workspace, source, verb, args, verified)
      if ('ok' in target) return target
      const after = this.resolveAfter(target, args.after, verb)
      if (!Array.isArray(after)) return after
      const unownedAfter = this.unownedMutation(sourceNodeId, after)
      if (unownedAfter) return this.ownershipRefusal(verb, sourceNodeId, unownedAfter)

      const creation = await this.prepareCreation(source, target, args, verified)
      if ('error' in creation) return { ok: false, error: creation.error }
      const settings = this.deps.settings()
      const normalNodeSize = terminalSize(settings)
      const nodeSizeName = verb === 'open-agent'
        ? resolveControlNodeSizeName(args.size)
        : undefined
      const nodeSize = verb === 'open-agent'
        ? resolveControlNodeSize(args.size, normalNodeSize)
        : normalNodeSize
      if (!nodeSize || (verb === 'open-agent' && !nodeSizeName)) {
        return { ok: false, error: controlNodeSizeError(verb) }
      }
      const capabilityTimeout =
        this.deps.capabilityTimeoutMs ?? SERVER_CAPABILITY_TIMEOUT_MS
      const capsAttempt =
        verb === 'open-agent'
          ? await settleWithin(
              Promise.resolve().then(() => this.deps.cliCaps()),
              capabilityTimeout
            )
          : null
      // Optional flags always degrade to absent. A stalled CLI probe may cost this bounded wait,
      // but can neither kill the launch with a guessed flag nor monopolize the transaction queue.
      const caps = capsAttempt?.kind === 'settled' ? capsAttempt.value : null
      const agentId = args.agent as BuiltinAgentId | undefined
      if (verb === 'open-agent' && (!agentId || !SERVER_AGENTS.has(agentId))) {
        return {
          ok: false,
          error: 'open-agent: Server Edition v1 supports --agent claude|codex|gemini'
        }
      }
      const remoteControl = args['remote-control']
      if (remoteControl !== undefined && agentId !== 'claude') {
        return {
          ok: false,
          error: 'remote-control-agent-refused: --remote-control requires --agent claude'
        }
      }
      const sandbox = args.sandbox
      if (sandbox !== undefined && agentId !== 'codex') {
        return { ok: false, error: 'sandbox-agent-refused: --sandbox requires --agent codex' }
      }
      if (sandbox !== undefined && !isCodexSandboxMode(sandbox)) {
        return {
          ok: false,
          error: `sandbox-mode-refused: --sandbox must be one of ${CODEX_SANDBOX_MODES.join('|')}`
        }
      }
      const explicitTitle = args.title === undefined ? undefined : oneLine(args.title)
      if (explicitTitle !== undefined && !explicitTitle) {
        return { ok: false, error: 'open-agent: --title must not be empty' }
      }
      if (remoteControl !== undefined && caps?.remoteControlFlag !== true) {
        return {
          ok: false,
          error:
            'remote-control-unsupported: the installed Claude CLI does not advertise ' +
            '`--remote-control`; open Claude normally and run `/rc [name]` inside the session'
        }
      }
      // The Server shell owns the same shared Codex app-server spine as desktop. Ask its boot-time
      // capability probe at the launch boundary: true routes through `nodeterm-codex`; every
      // unavailable/failed case stays on the safe bare command supplied by the shared assembler.
      const codexSharedIdentity =
        verb === 'open-agent' && agentId === 'codex'
          ? await settleWithin(
              Promise.resolve().then(() => this.deps.codexSharedIdentity()),
              capabilityTimeout
            ).then((result) => result.kind === 'settled' && result.value)
          : false

      const count = parseCount(args.count, verb === 'open-terminal' ? TERMINAL_LIMIT : AGENT_LIMIT)
      const created: CanvasNodeState[] = []
      const commands = new Map<string, string>()
      const ropes = [...(target.ropes ?? [])]
      const bridges = [...(target.bridges ?? [])]
      const startIndex = target.nodes.length
      const cwd = args.cwd || (target.id === source.project.id ? source.node.cwd : undefined) || target.cwd
      // Snapshot dependency state at the arm boundary. A `working` state is already positive
      // evidence that this fresh process made it through its boot composer; a later `done` may
      // release it. An unknown/waiting fresh spawn needs a working event after this snapshot.
      const afterStates = new Map(after.map((depId) => [depId, this.deps.stateOf(depId)]))
      for (const [depId, state] of afterStates) {
        if (state === 'working') this.awaitingFirstWorking.delete(depId)
      }
      const mustWait = after.some((depId) => afterStates.get(depId) !== 'done')
      // Where this fan-out's numbering continues from: how many nodes this spawner has already
      // opened in this project, read off the lineage ropes the control plane already writes. Two
      // separate `open-agent` calls therefore do not both produce a "Claude 1".
      const priorOpenedCount = ropes.filter(
        (rope) =>
          rope.source === source.node.id &&
          target.nodes.some((node) => node.id === rope.target)
      ).length
      const ownerTitle = source.node.title
      const awaitWorking = after.filter((depId) =>
        afterStates.get(depId) !== 'done' &&
        afterStates.get(depId) !== 'working' &&
        this.awaitingFirstWorking.has(depId)
      )

      for (let i = 0; i < count; i++) {
        let command = args.cmd
        // Generated cards say who opened them and what they run — "Terminal 13" and a bare
        // "Claude" named neither. `titleAuto` still lets the agent's own session name replace
        // this the moment there is one; the owner+task line lives in `taskSummary`, which that
        // retitle does not touch.
        let title = workerNodeTitle(ownerTitle, 'Terminal', priorOpenedCount + i + 1)
        let color: string = NODE_COLORS[(startIndex + i) % NODE_COLORS.length]
        let mintedSessionId: string | undefined
        let permissionMode
        if (verb === 'open-agent') {
          const config = AGENT_CONFIG[agentId as BuiltinAgentId]
          title = explicitTitle
            ? (count > 1 ? `${explicitTitle} ${i + 1}` : explicitTitle)
            : workerNodeTitle(ownerTitle, config.label, priorOpenedCount + i + 1)
          color = config.color
          const resolvedMode = resolvePermissionMode(target, settings)
          permissionMode = agentId === 'claude'
            ? gatePermissionMode(resolvedMode, caps?.autoPermissionMode === true)
            : resolvedMode
          const sessionIdFlagSupported = supportsSessionIdFlag(
            agentId as AgentId,
            caps?.sessionIdFlag === true
          )
          mintedSessionId = sessionIdFlagSupported ? randomUUID() : undefined
          command = assembleLaunchCommand(
            {
              agentId: agentId as AgentId,
              initialPrompt: args.prompt,
              permissionMode,
              sessionId: mintedSessionId,
              sessionIdFlagSupported,
              launchCmdOverride: settings.agentLaunchCommands?.[agentId as BuiltinAgentId],
              sharedIdentity: codexSharedIdentity,
              model: args.model,
              remoteControl,
              sandbox
            },
            this.deps.env ?? process.env
          ).command
        }

        const id = nextId('term')
        // Match the desktop's `armAfter`: if every dependency is already done, launch now rather
        // than persisting a wait that has no future edge left to wake it.
        const pendingLaunch = command && mustWait
          ? {
              after,
              command,
              executor: 'server' as const,
              ...(awaitWorking.length ? { awaitWorking: [...awaitWorking] } : {})
            }
          : undefined
        const node: CanvasNodeState = {
          id,
          kind: 'terminal',
          position: placeRight(target, source.node, nodeSize, created),
          size: { ...nodeSize },
          ...(nodeSizeName ? { controlSize: nodeSizeName } : {}),
          title,
          // An explicit --title is the caller naming the card; the session must not rename it.
          ...(verb === 'open-agent' ? { titleAuto: explicitTitle === undefined } : {}),
          // Every node the control plane opens is a delegated WORKER: the only kind automatic
          // placement is allowed to arrange. Manual UI opens carry no role and read as `primary`.
          role: 'worker' as const,
          taskSummary: workerTaskSummary(ownerTitle, verb === 'open-agent' ? args.prompt : args.cmd),
          color,
          group: null,
          tags: [],
          cwd,
          ...(verb === 'open-agent' ? { agentId: agentId as AgentId } : {}),
          ...(args.model && verb === 'open-agent' ? { agentModel: args.model } : {}),
          ...(mintedSessionId ? { agentSessionId: mintedSessionId } : {}),
          ...(source.node.accountId && verb === 'open-agent' &&
          (agentId === 'claude' || agentId === 'codex')
            ? { accountId: source.node.accountId }
            : {}),
          ...(pendingLaunch ? { pendingLaunch } : {})
        }
        created.push(node)
        if (command && !pendingLaunch) commands.set(id, command)
        addEdge(ropes, source.node.id, id, 'ctrl')

        if (verb === 'open-agent') {
          const sourceAgent = effectiveAgentId(source.node, this.runtimeAgentId)
          if (sourceAgent && canContextLink(sourceAgent) && canContextLink(agentId as AgentId)) {
            addEdge(bridges, source.node.id, id, 'link')
          }
          for (const depId of after) {
            const dep = target.nodes.find((candidate) => candidate.id === depId)
            const depAgent = dep ? effectiveAgentId(dep, this.runtimeAgentId) : undefined
            if (depAgent && canContextLink(depAgent) && canContextLink(agentId as AgentId))
              addEdge(bridges, id, depId, 'link')
          }
        }
      }

      target.nodes.push(...created)
      target.ropes = ropes
      target.bridges = bridges
      // Creation places only the new cards. Grouping existing cards requires an explicit command.
      const receipt = await this.recordCreation(sourceNodeId, target, creation, created)
      await this.deps.workspaceStore.save(workspace)
      for (const node of created) {
        this.ownership.record(node.id, { sourceNodeId, projectId: target.id, assistantCreationId: receipt.id })
        this.launchesInFlight.add(node.id)
      }
      this.publish(target, created)
      // The launch reads cwd/agent/account off these, never geometry — but returning the FINAL
      // objects keeps "what we persisted" and "what we launch" one thing.
      const finalById = new Map(target.nodes.map((node) => [node.id, node]))
      return {
        project: target,
        created: created.map((node) => finalById.get(node.id) ?? node),
        commands,
        after,
        verb,
        agentId
      }
    }
    const prepared = await this.runCreationExclusive(verb, prepare)

    if ('ok' in prepared) return prepared
    return this.launchPrepared(prepared)
  }

  /**
   * Start durable nodes OUTSIDE the workspace transaction queue. PTY creation and command
   * delivery cross process boundaries and are not cancellable; putting either behind `serial`
   * meant one lost callback wedged every later canvas mutation for the life of the Server. The
   * node is already persisted and published here, so a timeout can answer honestly without
   * rolling back a backend whose eventual outcome is unknowable.
   */
  private async launchPrepared(plan: PreparedNodeLaunch): Promise<ServerControlReply> {
    const ids = plan.created.map((node) => node.id)
    const failed = new Set<string>()
    const completed = new Set<string>()
    const started = new Set<string>()
    let expired = false

    const launch = async (): Promise<void> => {
      for (const node of plan.created) {
        if (expired) break
        if (this.cancelledLaunches.has(node.id)) {
          failed.add(node.id)
          completed.add(node.id)
          this.cancelledLaunches.delete(node.id)
          this.launchesInFlight.delete(node.id)
          continue
        }
        started.add(node.id)
        if (plan.verb === 'open-agent') this.launchingAgents.add(node.id)
        try {
          const result = await this.attach(plan.project, node)
          // The deadline cannot cancel a tmux/session-host request already in flight. If it later
          // answers, keep the attached index honest but never type a command after reporting an
          // unknown launch outcome to the caller.
          if (expired) break
          // Close/stop may have won while attach was pending. Final cleanup is too late to
          // prevent a command's effects, so suppress both agent registration and command send.
          if (this.cancelledLaunches.has(node.id)) {
            failed.add(node.id)
            completed.add(node.id)
            continue
          }
          if (!result.sessionId) {
            failed.add(node.id)
            completed.add(node.id)
            continue
          }
          if (
            plan.verb === 'open-agent' &&
            result.fresh &&
            !this.workingSeenDuringLaunch.has(node.id)
          ) {
            this.awaitingFirstWorking.add(node.id)
          }
          const command = plan.commands.get(node.id)
          if (command && !(await this.deps.ptyManager.sendText(node.id, command))) {
            failed.add(node.id)
          }
          completed.add(node.id)
        } catch {
          failed.add(node.id)
          completed.add(node.id)
        } finally {
          // A close/stop can race either the attach or command await. Its first destroy may have
          // run before this non-cancellable create established a backend, so request a new exact-id
          // destroy pass after any pending destroy settles; sharing its old acknowledgement can
          // miss the backend that appeared after its local kill.
          if (this.cancelledLaunches.has(node.id)) {
            await this.deps.ptyManager
              .destroySession(null, node.id, { everySocket: true, afterPending: true })
              .catch(() => undefined)
            failed.add(node.id)
            this.attached.delete(node.id)
            this.cancelledLaunches.delete(node.id)
          }
          this.launchesInFlight.delete(node.id)
          this.launchingAgents.delete(node.id)
          this.workingSeenDuringLaunch.delete(node.id)
        }
      }
    }

    const timeoutMs = this.deps.launchTimeoutMs ?? SERVER_LAUNCH_TIMEOUT_MS
    // The serialized preparation ticket ends before this external phase starts. Keep the actual
    // non-cancellable launch observable until its underlying promise settles, even if the caller
    // has already received `launch-timeout`. Parallel opens produce parallel tickets; the health
    // snapshot reports the oldest one without waiting on any of them.
    const launchTicket = this.spawnHandlerState.enqueue(`${plan.verb}:launch`)
    launchTicket.start()
    const launchPromise = launch()
    void launchPromise.then(
      () => launchTicket.finish(),
      (error) => launchTicket.finish(error)
    )
    const outcome = await settleWithin(launchPromise, timeoutMs)
    if (outcome.kind === 'timeout') {
      expired = true
      const timedOut = ids.filter((id) => !completed.has(id))
      for (const id of timedOut) {
        // The one operation already started may still settle and needs its late-close guard. Nodes
        // not yet reached by the sequential loop have no backend future and need no reservation.
        if (!started.has(id)) this.launchesInFlight.delete(id)
        this.launchingAgents.delete(id)
        this.workingSeenDuringLaunch.delete(id)
      }
      return {
        ok: false,
        error:
          `launch-timeout: node(s) ${timedOut.join(', ')} were persisted, but their PTY or ` +
          `initial command did not settle within ${timeoutMs}ms; later creations remain ` +
          'available, but this launch may still finish — do not repeat the open request',
        result: {
          ids,
          id: ids[0],
          after: plan.after,
          failed: [...new Set([...failed, ...timedOut])],
          timedOut
        }
      }
    }

    // `launch` catches per-node failures. This is only a defensive guard around a future edit
    // that throws outside that loop; it must still answer by name rather than reject the socket.
    if (outcome.kind === 'rejected') {
      for (const id of ids) if (!started.has(id)) this.launchesInFlight.delete(id)
      return {
        ok: false,
        error:
          `launch-failed: node(s) ${ids.join(', ')} were persisted but their launch handler ` +
          'failed; do not repeat the open request',
        result: { ids, id: ids[0], after: plan.after, failed: ids }
      }
    }

    if (failed.size) {
      return {
        ok: false,
        error:
          `launch-failed: node(s) ${[...failed].join(', ')} were persisted but their PTY or ` +
          'initial command could not be started; do not repeat the open request',
        result: { ids, id: ids[0], after: plan.after, failed: [...failed] }
      }
    }
    return {
      ok: true,
      message:
        `opened ${ids.length} ${
          plan.verb === 'open-agent' ? `${plan.agentId} session` : 'terminal'
        }(s): ` +
        ids.join(', ') +
        (plan.after.length ? `; waiting for ${plan.after.join(', ')} before running` : ''),
      result: { ids, id: ids[0], after: plan.after }
    }
  }

  sticky(sourceNodeId: string, args: Record<string, string>, verified = false): Promise<ServerControlReply> {
    return this.runCreationExclusive('sticky', async () => {
      const parsed = parseStickyArgs(Object.fromEntries(Object.entries(args).filter(([key]) => !creationFlags.includes(key))))
      if ('error' in parsed) return { ok: false, error: `sticky: ${parsed.error}` }
      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const source = await this.resolveSource(workspace, sourceNodeId)
      if ('ok' in source) return source
      if (!sourceCanControl(source.node, this.runtimeAgentId)) {
        return { ok: false, error: 'source node is not a control-capable agent' }
      }

      const candidates = source.project.nodes.map((node) => ({
        id: node.id,
        sticky: node.kind === 'sticky',
        title: node.title
      }))
      const resolved = resolveStickyRef(candidates, parsed.ref)
      if ('error' in resolved) return { ok: false, error: `sticky: ${resolved.error}` }

      let node: CanvasNodeState | undefined
      let creation: PreparedCreation | undefined
      if ('id' in resolved) node = source.project.nodes.find((candidate) => candidate.id === resolved.id)
      else if (parsed.create) {
        const prepared = await this.prepareCreation(source, source.project, args, verified)
        if ('error' in prepared) return { ok: false, error: prepared.error }
        creation = prepared
        node = {
          id: nextId('sticky'),
          kind: 'sticky',
          position: placeRight(source.project, source.node, STICKY_SIZE),
          size: { ...STICKY_SIZE },
          title: oneLine(parsed.ref) || 'Note',
          color: '#ffd60a',
          group: null,
          text: ''
        }
        source.project.nodes.push(node)
        const ropes = [...(source.project.ropes ?? [])]
        addEdge(ropes, source.node.id, node.id, 'ctrl')
        source.project.ropes = ropes
      } else {
        return {
          ok: false,
          error: `sticky: no note named "${parsed.ref}"; pass --create yes to create it`
        }
      }
      if (!node) return { ok: false, error: 'sticky: note disappeared while resolving it' }
      if (!creation && !this.ownsMutation(sourceNodeId, node.id)) {
        return this.ownershipRefusal('sticky', sourceNodeId, node.id)
      }

      const write = applyStickyWrite(node.text ?? '', parsed.write)
      if ('error' in write) return { ok: false, error: `sticky: ${write.error}` }
      node.text = write.text
      node.textUpdatedAt = (this.deps.now ?? Date.now)()
      node.textUpdatedBy = source.node.title || source.node.id
      const receipt = creation ? await this.recordCreation(sourceNodeId, source.project, creation, [node]) : undefined
      await this.deps.workspaceStore.save(workspace)
      if (receipt) {
        this.ownership.record(node.id, { sourceNodeId, projectId: source.project.id, assistantCreationId: receipt.id })
      }
      const created = !!receipt
      this.publish(source.project, [node])
      return {
        ok: true,
        message: `${created ? 'created' : 'updated'} sticky ${node.id} (${write.mode})`,
        result: { id: node.id, created, mode: write.mode }
      }
    })
  }

  /**
   * Boot is intentionally inert, and stays inert now that creator proof SURVIVES a restart
   * (node-ownership-store.ts). The ledger answers "who may act on this node", never "what should
   * run without anyone asking": a persisted `pendingLaunch` is canvas data, so replaying one at
   * boot would let a hand-edited project file drive a shell. Owner opens and browser views remain
   * the only cold-spawn authority; current-run agent events drive arms below.
   */
  start(): Promise<void> {
    return Promise.resolve()
  }

  onAgentEvent(event: Pick<NormalizedAgentEvent, 'nodeId' | 'state' | 'child'>): void {
    if (this.stopped || !event?.nodeId) return
    // A subagent's event says nothing about the node's own turn starting or ending.
    if (event.child !== undefined) return
    if (event.state === 'working') {
      if (this.launchingAgents.has(event.nodeId)) this.workingSeenDuringLaunch.add(event.nodeId)
      this.awaitingFirstWorking.delete(event.nodeId)
    }
    if (event.state === 'working' || event.state === 'done') void this.refreshArmed(event)
  }

  refreshArmed(observed?: Pick<NormalizedAgentEvent, 'nodeId' | 'state'>): Promise<void> {
    return this.runExclusive('refresh-armed', async () => {
      if (this.stopped) return
      const workspace = await this.deps.workspaceStore.load({ sideline: false })
      const changedByProject = new Map<Project, CanvasNodeState[]>()

      for (const project of workspace.projects) {
        for (const node of project.nodes) {
          const pending = node.pendingLaunch
          if (!pending || pending.executor !== 'server' || !pending.command) continue
          // A persisted arm surviving a restart is data, not creator proof. Only a node freshly
          // spawned for this caller during the current run may receive automatic input.
          if (!this.ownership.ownerOf(node.id)) continue
          const markChanged = (): void => {
            const list = changedByProject.get(project) ?? []
            if (!list.includes(node)) list.push(node)
            changedByProject.set(project, list)
          }
          if (observed?.state === 'working' && pending.awaitWorking?.includes(observed.nodeId)) {
            const remaining = pending.awaitWorking.filter((depId) => depId !== observed.nodeId)
            pending.awaitWorking = remaining.length ? remaining : undefined
            // Persist the evidence even if the dependent PTY is temporarily unavailable. Losing
            // this mutation would strand the arm when the next event is the legitimate `done`.
            markChanged()
          }
          for (const depId of pending.awaitWorking ?? []) {
            if (!(observed?.state === 'working' && observed.nodeId === depId))
              this.awaitingFirstWorking.add(depId)
          }
          const ready = pending.after.every((depId) => {
            const stillExists = project.nodes.some((candidate) => candidate.id === depId)
            if (!stillExists) return true
            if (pending.awaitWorking?.includes(depId)) return false
            return observed?.nodeId === depId
              ? observed.state === 'done'
              : this.deps.stateOf(depId) === 'done'
          })
          if (!ready) continue
          // `sessionExists` is a probe, whereas `createHeadless` is attach-or-create. Never call
          // the latter from boot/event reconciliation: a dead node stays dormant until its owner
          // explicitly opens it or a user views it. A probe failure also stays dormant because an
          // unreadable backend is not proof that delivery is safe.
          const live = this.attached.has(node.id) ||
            await this.deps.ptyManager.sessionExists(node.id).catch(() => false)
          if (!live) continue
          if (!(await this.deps.ptyManager.sendText(node.id, pending.command))) {
            this.scheduleRetry(node.id)
            continue
          }
          node.pendingLaunch = undefined
          this.retryCount.delete(node.id)
          const timer = this.retryTimers.get(node.id)
          if (timer) (this.deps.clearSchedule ?? clearTimeout)(timer)
          this.retryTimers.delete(node.id)
          markChanged()
        }
      }

      // A working event is definitive for every pending launch in this transaction. Keep the
      // process-local fresh-spawn index aligned even when several arms named the same dependency.
      if (observed?.state === 'working') this.awaitingFirstWorking.delete(observed.nodeId)

      if (changedByProject.size) {
        await this.deps.workspaceStore.save(workspace)
        for (const [project, nodes] of changedByProject) this.publish(project, nodes)
      }
    })
  }

  private scheduleRetry(nodeId: string): void {
    if (this.stopped || this.retryTimers.has(nodeId)) return
    const count = (this.retryCount.get(nodeId) ?? 0) + 1
    this.retryCount.set(nodeId, count)
    if (count > AFTER_RETRY_LIMIT) return
    const schedule = this.deps.schedule ?? ((cb: () => void, ms: number) => setTimeout(cb, ms))
    const timer = schedule(() => {
      this.retryTimers.delete(nodeId)
      void this.refreshArmed()
    }, AFTER_RETRY_MS)
    this.retryTimers.set(nodeId, timer)
  }

  /**
   * Shutdown, NOT revocation.
   *
   * Everything dropped here is process-local scratch — in-flight launch bookkeeping, retry timers,
   * and the per-run project grant cache. The creator ledger is deliberately NOT among them, and
   * `this.ownership.clear()` used to be: harmless while ownership lived only in a Map that died
   * with the process, and destructive the moment the Server shell started injecting the DURABLE
   * store (`createPersistentHeadlessNodeOwnership`). `server/index.ts` close() runs
   * `canvasControl?.stop()` — i.e. this method — and only then `nodeOwnership.flush()`, the call
   * that exists to "land the last grant"; a clear in between turned that flush into the write that
   * published `{"v":1,"owners":{}}`. Field symptom (2026-09-02): a service restart came back with
   * every `list` row reading `opened-by-you=no` while the nodes and their tmux backends were all
   * still alive, and the ledger's own mtime sat in the SIGTERM second, not the boot second.
   *
   * `HeadlessNodeOwnership.clear()` stays on the interface as the explicit "revoke every grant"
   * primitive (and stays covered in node-ownership-store.test.ts). Stopping is simply not one.
   */
  stop(): void {
    this.stopped = true
    if (this.clientRecoveryTimer !== undefined) (this.deps.clearSchedule ?? clearTimeout)(this.clientRecoveryTimer)
    this.clientRecoveryTimer = undefined
    for (const id of this.launchesInFlight) this.cancelledLaunches.add(id)
    for (const timer of this.retryTimers.values()) (this.deps.clearSchedule ?? clearTimeout)(timer)
    this.retryTimers.clear()
    this.projectGrants.clear()
    this.runtimeAgents.clear()
    this.handLaunchedNodes.clear()
    this.runtimeNodes.clear()
    this.clientNodes.clear()
    this.warnedRecoveredSources.clear()
    this.notedUnsavedSources.clear()
  }
}
