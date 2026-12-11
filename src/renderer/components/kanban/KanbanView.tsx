import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { KanbanLabel, ProjectKanban } from '@shared/types'
import { AGENT_CONFIG, BUILTIN_AGENT_IDS, type AgentId } from '@shared/agents/config'
import { canonicalTurnClockMs, deriveCanonicalLifecycle, hasBackgroundShells, isCanonicalNodeUnread } from '@shared/canonical-node-state'
import { useViewMode } from '../../state/viewMode'
import { useProjects } from '../../state/projects'
import { cardLinkHref, NO_BACKGROUND, taskBoardHref, taskDisplayTitle, useExternalBoard } from '../../state/externalTaskBoard'
import { useSettings } from '../../state/settings'
import {
  addColumn, assignNode, assignedTo, boardLabels, cardMatchesLabelFilter, cardMeta, clearCardUrgent, columnForNode,
  deleteColumn, labelsForCard, moveColumn, placeInUngrouped,
  nextColumnColor, pruneAssignments, recolorColumn, renameColumn, setCardPriority, unassigned
} from '../../lib/kanban'
import { effectivePriority, sortByPriority } from '../../lib/kanbanPriority'
import { labelSwatch } from '../../lib/kanbanLabelColors'
import { CardModal } from './CardModal'
import { PRIORITIES } from './CardMetaBar'
import { KanbanColumn, NewSessionMenu, type KanbanLane } from './KanbanColumn'
import { TaskBoardMatrix } from './TaskBoardMatrix'
import { SessionCard } from './SessionCard'
import { LaneLights } from './LaneLights'
import { isLaneUrgent } from '../../lib/laneUrgency'
import { NodeStatusBadge } from '../../nodes/NodeStatusBadge'
import { showsStatus } from '../../lib/nodeStatusView'
import { taskBoardVisibility } from '../../lib/taskBoardVisibility'
import { taskBoardMatrix } from '../../lib/taskBoardColumns'
import {
  LIVE_LANE_SUMMARY,
  NO_REASON,
  PLAIN_TERMINAL_SUMMARY,
  laneBoardColumns,
  laneCardSummary,
  liveLane,
  stabilizeLaneColumns,
  type LanePinEntry,
  type LaneSortMode,
  type LiveLane
} from '../../lib/laneBoardColumns'
import { classifyLaneOrigin, matchesLaneOrigin } from '../../lib/laneOrigin'
import { effectiveLaneRow, isLaneRowUnseen } from '../../lib/unseenStatus'
import { statusViewFor } from '../../lib/nodeStatusView'
import type { ExternalTask } from '@shared/external-task-board'
import { parseTaskPlanning, TASK_CATEGORIES, type TaskCategory } from '@shared/task-planning'
import { GitHubIssueCard } from './GitHubIssueCard'
import { kanbanSource, sourceVisible } from '../../lib/kanbanSources'
import type { ModalSpawn } from './ModalTerminal'
import { ContextMenu, type MenuItem } from '../ContextMenu'
import { IconAgent, IconExternal, IconNote, IconSwitch, IconTerminal, IconTrash, IconWeb } from '../icons'
import type { GitHubIssueCardView } from '@shared/github-issues'
import { useGitHubIssues } from '../../state/githubIssues'
import { useAgentStatus } from '../../state/agentStatus'
import { useContextWindow } from '../../state/contextWindow'
import { formatModelLabel } from '../../lib/usageFormat'
import { useShallow } from 'zustand/react/shallow'
import { useSession } from '../../session/session'
import { KanbanSourceFilter, type KanbanSource } from './KanbanSourceFilter'
import { GitHubIssueSummaryModal } from './GitHubIssueSummaryModal'
import { ConfirmDialog } from '../ConfirmDialog'
import {
  githubMoveConfirmation,
  githubMoveIntent,
  type GitHubMoveConfirmation
} from '../../lib/githubIssueMove'

/** One session node shown as a board card — derived LIVE from the canvas nodes; the board
 *  itself stores only column assignments. */
export interface KanbanSession {
  titleAuto?: boolean
  taskPlanning?: import('@shared/task-planning').TaskPlanning
  pinned?: boolean
  manualPlacement?: boolean
  parentNodeId?: string
  agentCreated?: boolean
  organization?: import('@shared/kanban-organization').NodeOrganization
  id: string
  title: string
  color: string
  kind: 'terminal' | 'sticky' | 'browser'
  agentId?: string
  agentModel?: string
  /** Sticky note body — shown in the expanded detail row. */
  text?: string
  /** Sticky-only: last canvas-control `sticky` write (cleared on hand edits) — the modal's stamp. */
  textUpdatedAt?: number
  textUpdatedBy?: string
  /** Browser node URL (kind 'browser' only) — shown on the card, opened in the modal webview. */
  url?: string
  /** Browser node session partition (kind 'browser' only) — threaded to the modal webview so it
   *  shares the canvas node's jar (`browser-partition-parity.test.tsx`). Absent = default session. */
  partition?: string
  /** The subset of the node's `data` the card modal's co-attach terminal needs to spawn/join the
   *  same session (kind 'terminal' only; sticky passes `{}`). */
  spawn: ModalSpawn
}

/** What the per-column "+ New" menu can create. */
export type KanbanCreateChoice =
  | { kind: 'terminal' }
  | { kind: 'sticky' }
  | { kind: 'browser' }
  | { kind: 'agent'; agentId: AgentId }

/** One "+ New" menu entry (label + the choice it fires). */
export interface KanbanCreateOption {
  key: string
  label: string
  choice: KanbanCreateChoice
  icon: JSX.Element
}

export interface KanbanViewProps {
  workspaceSessionId?: string
  board: ProjectKanban
  sessions: KanbanSession[]
  onChange: (next: ProjectKanban) => void
  /** Open a session from its card: switch back to canvas view and focus the node. */
  onOpenNode: (nodeId: string) => void
  /** Create in the selected column and return the ID when the node can be opened immediately. */
  onCreateNode: (choice: KanbanCreateChoice, columnId: string | null) => string | void
  /** Rename a node (same funnel as the sessions sidebar). */
  onRenameNode: (nodeId: string, title: string) => void
  /** Write-through a sticky node's body text (only fired for kind 'sticky'). */
  onEditSticky: (nodeId: string, text: string) => void
  /** Permanently delete a node (ends its session) — routed through the canvas confirm. */
  onDeleteNode: (nodeId: string) => void
  /** Reports which node's card modal is open (null = none) so the canvas can target it — e.g.
   *  the dictation shortcut dictates into the open card's session, not a canvas selection. */
  onModalNodeChange: (nodeId: string | null) => void
  /** Persist a browser card's navigation (url/title) from the modal webview to the node. */
  onBrowserNav: (nodeId: string, patch: { url?: string; title?: string }) => void
}

type Drag =
  | { kind: 'column'; id: string }
  | { kind: 'card'; sourceId: 'sessions'; id: string }
  | { kind: 'card'; sourceId: 'github'; issue: GitHubIssueCardView }
  | null

type CardDrag = Extract<Drag, { kind: 'card' }>

/** A dragged card whose column the PROVIDER owns: dropping it is the provider's write (which may
 *  confirm or refuse), never a board assignment. The branch is the registry's `placement`, not
 *  the source's name — the union only supplies the narrowing. */
const isProviderDrag = (drag: CardDrag): drag is Extract<CardDrag, { sourceId: 'github' }> =>
  kanbanSource(drag.sourceId).placement === 'provider'

/** Shared empty results — stable identities so memoized cards/columns see "no change". */
const NO_LABELS: KanbanLabel[] = []
const NO_CARDS: KanbanSession[] = []
const NO_TASKS = new Map<string, ExternalTask>()
const NO_HELD_READ = new Set<string>()
const NO_HELD_DEST = new Map<string, string>()
const EMPTY_LANE_PINS: ReadonlyMap<string, LanePinEntry> = new Map()
const LANE_SORT_LABELS: Record<LaneSortMode, string> = {
  unread: 'Unread first',
  newest: 'Newest first',
  oldest: 'Stalest first',
  title: 'Title A-Z'
}

/** Full-page session board OVER the canvas. The canvas stays mounted underneath (its
 *  agent-status listeners must keep running, and display:none would 0×0-resize every
 *  terminal into a tmux SIGWINCH) — this is an opaque overlay, nothing more.
 *  memo: Canvas re-renders on plenty the board doesn't care about (agent signatures, camera
 *  banners…); with every prop stable (Canvas useCallbacks + memoized board/sessions) those
 *  renders stop at this boundary. */
export const KanbanView = memo(function KanbanView({
  board, sessions, onChange, onOpenNode, onCreateNode, onRenameNode, onEditSticky, onDeleteNode,
  onModalNodeChange, onBrowserNav, workspaceSessionId = 'local'
}: KanbanViewProps) {
  const { api } = useSession()
  const dragRef = useRef<Drag>(null)
  const [linkDrop, setLinkDrop] = useState<{ node: string; target: string } | null>(null)
  // One card modal at a time; a deleted node closes it via the byId.has render guard.
  const [modalNodeId, setModalNodeId] = useState<string | null>(null)
  const [expandedSupport, setExpandedSupport] = useState<Set<string>>(new Set())
  const toggleSupport = useCallback((id: string) => setExpandedSupport(previous => {
    const next = new Set(previous)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  }), [])
  // Right-click card menu (open on canvas / move / delete).
  const [cardMenu, setCardMenu] = useState<{ x: number; y: number; nodeId: string } | null>(null)
  // Board label filter — transient (per board session; resets when you leave the board). Empty =
  // show everything; otherwise a card must carry at least one selected label (cardMatchesLabelFilter).
  const [labelFilter, setLabelFilter] = useState<string[]>([])
  const [categoryFilter, setCategoryFilter] = useState<TaskCategory | 'all'>('all')
  const [workflowFilter, setWorkflowFilter] = useState('')
  const [modelFilter, setModelFilter] = useState('')
  const [laneView, setLaneView] = useState<'columns' | 'lights'>('columns')
  const [laneSortMode, setLaneSortMode] = useState<LaneSortMode>('unread')
  const [laneSortRev, setLaneSortRev] = useState(0)
  const lanePinsRef = useRef<Map<string, LanePinEntry>>(new Map())
  const lanePinsScopeRef = useRef<string>('')
  const [backgroundMenu, setBackgroundMenu] = useState<{ x: number; y: number } | null>(null)
  const [filterOpen, setFilterOpen] = useState(false)
  const [source, setSource] = useState<KanbanSource>('all')
  const [modalIssue, setModalIssue] = useState<GitHubIssueCardView | null>(null)
  const [githubRetry, setGitHubRetry] = useState(0)
  // A move that would close or reopen the issue on GitHub waits here for an explicit confirmation.
  const [pendingGitHubMove, setPendingGitHubMove] = useState<
    { issue: GitHubIssueCardView; columnId: string | null; confirmation: GitHubMoveConfirmation } | null
  >(null)
  // Primitive selectors (not one object) — an object selector would re-render on every store set.
  const projectId = useProjects((s) => s.activeProjectId)
  const workflowBoard = useExternalBoard(s => s.project === projectId ? s.url : null)
  const workBoardHome = useExternalBoard(s => s.project === projectId ? s.homeUrl : undefined)
  const linkPage = useExternalBoard(s => s.project === projectId && s.available ? s.linkPage : undefined)
  const catalog = useExternalBoard(s => s.project === projectId ? s.columns : null)
  const feedAvailable = useExternalBoard(s => s.project === projectId && s.available)
  const laneStatus = useExternalBoard(s => s.project === projectId ? s.laneStatus : undefined)
  const laneStatusConfigured = useExternalBoard(s => s.project === projectId && s.laneStatusConfigured)
  const lastSeenById = useAgentStatus(s => s.lastSeenById)
  const lastUserInputById = useAgentStatus(s => s.lastUserInputById)
  const canonicalById = useAgentStatus(s => s.canonicalById)
  const laneOrigin = useViewMode(s => s.laneOriginByProject[projectId] ?? 'all')
  const setLaneOrigin = useViewMode(s => s.setLaneOrigin)
  const laneRows = useMemo(() => {
    const map = new Map<string, NonNullable<typeof laneStatus>['rows'][number]>()
    for (const row of laneStatus?.rows ?? []) {
      const canonical = canonicalById[row.node]
      if (canonical) {
        const lifecycle = deriveCanonicalLifecycle(canonical)
        const unseen = isCanonicalNodeUnread(canonical)
        const endedAtMs = canonical.turn.state === 'ended' ? canonicalTurnClockMs(canonical) : undefined
        const nextRow = {
          ...row,
          unseen,
          unseen_pinned: canonical.attention.pinnedUnreadTurnId !== undefined &&
            canonical.attention.pinnedUnreadTurnId === canonical.turn.id,
          ...(endedAtMs !== undefined ? { turn_ended_at: new Date(endedAtMs).toISOString() } : {})
        }
        if (lifecycle === 'working') {
          nextRow.state = 'working'
          nextRow.needs_person = false
          nextRow.unseen = false
        } else if (lifecycle === 'waiting') {
          nextRow.state = 'waiting'
          if (canonical.turn.state === 'needs_input') {
            nextRow.needs_person = true
            nextRow.reason = 'agent prompt'
            nextRow.unseen = false
          } else if (hasBackgroundShells(canonical)) {
            nextRow.reason = 'background command'
            nextRow.needs_person = false
            nextRow.unseen = false
          } else if (canonical.turn.state === 'ended' && canonical.turn.endReason === 'limit') {
            nextRow.reason = 'usage limit'
            nextRow.needs_person = false
          }
        } else if (lifecycle === 'error') {
          nextRow.state = 'idle'
          nextRow.needs_person = false
          nextRow.reason = 'turn ended in an error'
        } else if (
          nextRow.state === 'working' ||
          (nextRow.state === 'waiting' &&
            (nextRow.reason === 'agent prompt' || nextRow.reason === 'background command' || nextRow.reason === 'usage limit'))
        ) {
          nextRow.state = 'idle'
          nextRow.needs_person = false
          nextRow.reason = canonical.turn.initiatedBy === 'human' ? 'replied to a person' : undefined
        }
        map.set(row.node, nextRow)
        continue
      }
      const reconciled = effectiveLaneRow(row, lastSeenById[row.node], laneStatus?.collected_at)
      if (reconciled) map.set(row.node, reconciled)
    }
    return map
  }, [laneStatus, lastSeenById, canonicalById])
  const unreadNodeIds = useAgentStatus(useShallow((s): string[] => {
    const ids: string[] = []
    for (const session of sessions) {
      if (s.byId[session.id]?.unread) ids.push(session.id)
    }
    return ids
  }))
  const unreadIds = useMemo(() => new Set(unreadNodeIds), [unreadNodeIds])
  const backgroundIds = useExternalBoard(s => s.project === projectId ? s.backgroundNodeIds : NO_BACKGROUND)
  const featured = useExternalBoard(s => s.project === projectId ? s.featuredSession : undefined)
  const externalTasks = useExternalBoard(s => s.project === projectId ? s.tasks : NO_TASKS)
  const reading = useExternalBoard(s => s.project === projectId && s.reading)
  const lastPlacement = useExternalBoard(s => s.project === projectId ? s.lastPlacement : NO_TASKS)
  const placement = feedAvailable ? externalTasks : lastPlacement
  const workflowOptions = useMemo(() => Array.from(new Set([
    ...(catalog?.workflows ?? []),
    ...Array.from(placement.values(), t => t.workflow).filter((w): w is string => Boolean(w)).sort()
  ])), [catalog, placement])
  const preferredColumns = useViewMode(s => s.kanbanColumnsByProject[projectId] ?? 'canvas')
  const setKanbanColumns = useViewMode(s => s.setKanbanColumns)
  const showTaskModes = Boolean(workflowBoard && (catalog || !feedAvailable))
  const laneMode = laneStatusConfigured || Boolean(laneStatus) || (reading && preferredColumns === 'lanes')
  const columnMode = laneMode ? 'lanes'
    : (preferredColumns !== 'lanes' && (reading || showTaskModes) && source !== 'github' ? preferredColumns : 'canvas')
  const taskMode = columnMode === 'workflow' || columnMode === 'stage' ? columnMode : null
  const laneRecordedAt = laneMode && laneStatus ? new Date(laneStatus.collected_at) : undefined
  // Unlisted terminals still belong on this board: agent sessions go by their live badge status,
  // and plain non-agentic shells go to Terminals so they never disappear behind the overlay.
  // The selector returns one short word per such card and is compared shallowly, so the board
  // re-renders when a card changes lane, not on every hook event.
  const liveLanes = useAgentStatus(useShallow((s): Record<string, LiveLane> => {
    const lanes: Record<string, LiveLane> = {}
    if (!laneMode) return lanes
    for (const session of sessions) {
      if (session.kind !== 'terminal' || laneRows.has(session.id)) continue
      const status = s.byId[session.id]
      if (!session.agentId && !status?.agentId && !status?.antigravity?.active) {
        lanes[session.id] = 'terminals'
        continue
      }
      const canonical = s.canonicalById[session.id]
      lanes[session.id] = canonical && hasBackgroundShells(canonical)
        ? 'idle'
        : liveLane(statusViewFor(status, Date.now()).kind)
    }
    return lanes
  }))
  const modelSessions = useAgentStatus(useShallow((s): Record<string, string> => Object.fromEntries(
    laneMode ? sessions.flatMap(({ id }) => {
      const status = s.byId[id]
      const sessionId = status?.antigravity?.active ? status.antigravity.usageKey : status?.sessionId
      return sessionId ? [[id, sessionId]] : []
    }) : []
  )))
  const antigravityModels = useAgentStatus(useShallow((s): Record<string, string> => Object.fromEntries(
    laneMode ? sessions.flatMap(({ id }) => {
      const antigravity = s.byId[id]?.antigravity
      const label = antigravity?.active ? antigravity.modelLabel || antigravity.model : undefined
      return label ? [[id, label]] : []
    }) : []
  )))
  const liveTurnAt = useAgentStatus(useShallow((s): Record<string, number> => Object.fromEntries(
    laneMode ? sessions.flatMap(({ id }) => {
      const canonical = s.canonicalById[id]
      if (canonical) {
        const ms = canonicalTurnClockMs(canonical)
        return ms !== undefined ? [[id, ms]] : []
      }
      const antigravity = s.byId[id]?.antigravity
      return antigravity?.active && typeof antigravity.turnUpdatedAt === 'number'
        ? [[id, antigravity.turnUpdatedAt]]
        : []
    }) : []
  )))
  const contextModels = useContextWindow(useShallow((s): Record<string, string> => Object.fromEntries(
    Object.entries(modelSessions).flatMap(([id, sessionId]) => {
      const model = s.bySessionId[sessionId]?.model
      return model ? [[id, model]] : []
    })
  )))
  const laneModels = useMemo(() => {
    const labels = new Map<string, string>()
    const choices = new Set<string>()
    let hasUnknown = false
    if (laneMode) for (const session of sessions) {
      if (!laneRows.has(session.id) && (!Object.hasOwn(liveLanes, session.id) || liveLanes[session.id] === 'terminals')) continue
      const model = antigravityModels[session.id] || formatModelLabel(
        (contextModels[session.id] || laneRows.get(session.id)?.model || session.agentModel || '').trim() || null
      )
      if (model) {
        labels.set(session.id, model)
        choices.add(model)
      } else {
        hasUnknown = true
      }
    }
    return { labels, choices: [...choices].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), hasUnknown }
  }, [laneMode, laneRows, liveLanes, sessions, antigravityModels, contextModels])
  const laneAge = laneRecordedAt ? Date.now() - laneRecordedAt.getTime() : 0
  const canvasSort = useViewMode(s => s.kanbanSortByProject[projectId] ?? 'manual')
  const sortMode = taskMode ? 'priority' : canvasSort
  const setKanbanSort = useViewMode(s => s.setKanbanSort)
  // One sampled clock for badges, sorting and supporting-session urgency, without a timer.
  const priorityNow = useMemo(() => Date.now(), [board, sessions, sortMode])
  const projectName = useProjects((s) => s.projects.find((p) => p.id === s.activeProjectId)?.name)
  const projectColor = useProjects((s) => s.projects.find((p) => p.id === s.activeProjectId)?.color)
  const github = useGitHubIssues((state) => state.projects[projectId])
  const githubReadOnly = Object.values(github?.pages ?? {}).some((page) => page.readOnly)
  const connectGitHub = useGitHubIssues((state) => state.connect)
  const moveGitHubState = useGitHubIssues((state) => state.move)
  const loadMoreGitHub = useGitHubIssues((state) => state.loadMore)
  // Drop ids no longer in the palette so a deleted label can't keep the board filtered to nothing.
  const paletteLabels = useMemo(() => boardLabels(board), [board])
  const githubLabels = useMemo(() => {
    const labels = new Map<string, { name: string; color: string }>()
    for (const page of Object.values(github?.pages ?? {})) {
      for (const issue of page.items) {
        for (const label of issue.labels) {
          const key = label.name.normalize('NFKC').toLocaleLowerCase('en-US')
          if (!labels.has(key)) labels.set(key, { name: label.name, color: label.color })
        }
      }
    }
    return [...labels.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [github?.pages])
  const localFilterKeys = useMemo(() => new Set(paletteLabels.map((label) => `local:${label.id}`)), [paletteLabels])
  const activeFilter = useMemo(
    () => labelFilter.filter((id) => localFilterKeys.has(id) || id.startsWith('github:')),
    [labelFilter, localFilterKeys]
  )
  const activeLocalFilter = useMemo(() => activeFilter
    .filter((key) => key.startsWith('local:')).map((key) => key.slice(6)), [activeFilter])
  const activeGitHubFilter = useMemo(() => activeFilter
    .filter((key) => key.startsWith('github:')), [activeFilter])
  const toggleFilter = (id: string): void =>
    setLabelFilter((f) => (f.includes(id) ? f.filter((x) => x !== id) : [...f, id]))
  // Report the open node to the canvas (dictation shortcut targeting) and mark its completion read.
  // This clears notification affordances only; the live `done` state remains waiting for a prompt.
  useEffect(() => {
    onModalNodeChange(modalNodeId)
    if (modalNodeId) useAgentStatus.getState().clearUnread(modalNodeId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modalNodeId])
  // Someone asked for a card while the board is up (notch Go, a notification, ⌘K…). Open it here
  // instead of framing the node on the canvas nobody can see under this overlay.
  const requestedCardNodeId = useViewMode((s) => s.requestedCardNodeId)
  useEffect(() => {
    if (!requestedCardNodeId) return
    setModalNodeId(requestedCardNodeId)
    useViewMode.getState().clearCardRequest()
  }, [requestedCardNodeId])
  const githubConfigKey = JSON.stringify(board.github ?? null)
  const columnIdsKey = board.columns.map((column) => column.id).join('\0')
  const githubFilterKey = activeGitHubFilter.join('\0')
  useEffect(() => {
    if (!board.github || !projectId) return
    let disposed = false
    let disconnect: (() => void) | undefined
    void connectGitHub(
      api.githubIssues,
      projectId,
      board.columns.map((column) => column.id),
      activeGitHubFilter
    )
      .then((teardown) => {
        if (disposed) teardown()
        else disconnect = teardown
      })
    return () => {
      disposed = true
      disconnect?.()
    }
    // The serialised config is the epoch visible to the renderer. Reconnect when mappings change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, projectId, githubConfigKey, columnIdsKey, githubFilterKey, connectGitHub, githubRetry])
  useEffect(() => {
    setSource('all')
    setModalIssue(null)
  }, [projectId])
  useEffect(() => {
    if (!modalIssue || !github) return
    const latest = Object.values(github.pages)
      .flatMap((page) => page.items)
      .find((issue) => issue.number === modalIssue.number)
    if (latest && latest.updatedAt !== modalIssue.updatedAt) setModalIssue(latest)
  }, [github, modalIssue])
  const customAgents = useSettings((s) => s.settings.customAgents)
  const disabledAgents = useSettings((s) => s.settings.disabledAgents)
  // "+ New" menu entries: the builtin agents, the user's custom agents, then terminal + sticky
  // (same universe as the dock's add menu, minus canvas-only kinds). Memoized — a fresh array
  // (with fresh icon elements) per render would re-render every memoized column.
  // Respects Settings → Agents → Enabled/Disabled (like the dock, the pane menu and the palette).
  const createOptions: KanbanCreateOption[] = useMemo(
    () => [
      ...BUILTIN_AGENT_IDS.filter((id) => !disabledAgents.includes(id)).map((id) => ({
        key: id,
        label: AGENT_CONFIG[id].label,
        choice: { kind: 'agent', agentId: id } as KanbanCreateChoice,
        icon: <IconAgent />
      })),
      ...customAgents.filter((a) => !disabledAgents.includes(a.id)).map((a) => ({
        key: a.id,
        label: a.label,
        choice: { kind: 'agent', agentId: a.id } as KanbanCreateChoice,
        icon: <IconAgent />
      })),
      { key: 'terminal', label: 'Terminal', choice: { kind: 'terminal' }, icon: <IconTerminal /> },
      { key: 'browser', label: 'Browser', choice: { kind: 'browser' }, icon: <IconWeb /> },
      { key: 'sticky', label: 'Sticky note', choice: { kind: 'sticky' }, icon: <IconNote /> }
    ],
    [customAgents, disabledAgents]
  )
  const byId = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions])
  const childrenByParent = useMemo(() => {
    const result = new Map<string, string[]>()
    for (const card of sessions) {
      if (!card.parentNodeId) continue
      const siblings = result.get(card.parentNodeId) ?? []
      siblings.push(card.id)
      result.set(card.parentNodeId, siblings)
    }
    return result
  }, [sessions])
  const sessionIds = useMemo(() => sessions.map((s) => s.id), [sessions])
  const candidate = featured?.nodeId ? byId.get(featured.nodeId) : undefined
  const featuredCard = candidate?.kind === 'terminal' ? candidate : undefined
  const backgroundCards = useMemo(() => backgroundIds.flatMap(id => {
    const card = byId.get(id)
    return card?.kind === 'terminal' && card !== featuredCard ? [card] : []
  }), [backgroundIds, byId, featuredCard])
  const reserved = useMemo(() => new Set([
    ...backgroundCards.map(card => card.id), ...(featuredCard ? [featuredCard.id] : [])
  ]), [backgroundCards, featuredCard])
  const groupingTasks = taskMode ? placement : undefined
  const taskVisibility = useMemo(() => taskBoardVisibility(
    reserved.size ? sessions.filter(s => !reserved.has(s.id)) : sessions, board, groupingTasks
  ), [sessions, reserved, board, groupingTasks])

  // Stable per-card label arrays: labelsForCard allocates a fresh array per call, and that
  // identity churn alone would defeat SessionCard's memo. Recomputed only on a board change.
  const labelsByCard = useMemo(() => {
    const m = new Map<string, KanbanLabel[]>()
    if (Array.isArray(board.meta)) {
      for (const entry of board.meta) {
        if (!entry?.nodeId) continue
        const l = labelsForCard(board, entry.nodeId)
        if (l.length) m.set(entry.nodeId, l)
      }
    }
    return m
  }, [board])
  const labelsOf = useCallback((id: string) => labelsByCard.get(id) ?? NO_LABELS, [labelsByCard])
  const metaOf = useCallback((id: string) => cardMeta(board, id), [board])

  // Prune dead nodes' assignments on every persisted change, so they never accumulate
  // in the shared file.
  const commit = useCallback(
    (next: ProjectKanban) => onChange(pruneAssignments(next, sessionIds)),
    [onChange, sessionIds]
  )

  const takeDrag = (): Drag => {
    const d = dragRef.current
    dragRef.current = null
    return d
  }

  // The ONE path every GitHub card move takes — drag drop, the card's Move selector, and the
  // summary modal — so none of them can skip the confirmation the others ask for.
  const requestGitHubMove = useCallback(
    (issue: GitHubIssueCardView, columnId: string | null) => {
      if (githubReadOnly) return
      const completion = board.github?.completionColumnId
      const intent = githubMoveIntent(issue, columnId, completion)
      // Dropping a card back where it already sits is not a write: sending it would spend an API
      // call and let GitHub rewrite state_reason for no reason the user asked for.
      if (intent.kind === 'noop') return
      const confirmation = githubMoveConfirmation(issue, columnId, completion)
      if (confirmation) {
        setPendingGitHubMove({ issue, columnId, confirmation })
        return
      }
      void moveGitHubState(api.githubIssues, projectId, issue.number, columnId, issue.updatedAt)
    },
    [api.githubIssues, board.github?.completionColumnId, githubReadOnly, moveGitHubState, projectId]
  )

  const placeSession = useCallback((nodeId: string, columnId: string | null, beforeId: string | null) => {
    const next = columnId === null
      ? placeInUngrouped(board, sessionIds, nodeId, beforeId)
      : assignNode(board, nodeId, columnId, beforeId)
    if (next === board) return
    if (canvasSort === 'priority') setKanbanSort(projectId, 'manual')
    commit(next)
  }, [board, sessionIds, canvasSort, setKanbanSort, projectId, commit])

  // columnId null = the virtual Ungrouped column.
  const dropOnColumn = useCallback(
    (columnId: string | null) => {
      const drag = takeDrag()
      if (!drag || columnMode !== 'canvas') return
      if (drag.kind === 'column') {
        if (columnId !== null) commit(moveColumn(board, drag.id, columnId))
        // a column dropped on Ungrouped is a no-op — Ungrouped is always first
      } else if (isProviderDrag(drag)) requestGitHubMove(drag.issue, columnId)
      else placeSession(drag.id, columnId, null)
    },
    [board, commit, requestGitHubMove, placeSession, columnMode]
  )

  const dropAtCard = useCallback(
    (columnId: string | null, targetNodeId: string, side: 'before' | 'after') => {
      const drag = takeDrag()
      if (!drag || columnMode !== 'canvas') return
      if (drag.kind === 'column') {
        if (columnId !== null) commit(moveColumn(board, drag.id, columnId))
        return
      }
      if (isProviderDrag(drag)) {
        requestGitHubMove(drag.issue, columnId)
        return
      }
      if (drag.id === targetNodeId) return
      // "after this card" = "before the NEXT card in the column" (null = end of column).
      const ids = columnId === null ? unassigned(board, sessionIds) : assignedTo(board, columnId)
      let beforeId: string | null = targetNodeId
      if (side === 'after') {
        const i = ids.indexOf(targetNodeId)
        beforeId = i >= 0 && i + 1 < ids.length ? ids[i + 1] : null
      }
      placeSession(drag.id, columnId, beforeId)
    },
    [board, commit, requestGitHubMove, sessionIds, placeSession, columnMode]
  )

  // Per-column card lists in one pass, so a board render doesn't re-derive (and re-allocate)
  // them per column — and their identities hold across renders that change neither the board,
  // the sessions, nor the filter, which is what lets the memoized columns skip.
  const columnCards = useMemo(() => {
    const externalOrder = new Map(Array.from(placement.keys(), (id, index) => [id, index]))
    function groupOrder(card: KanbanSession) {
      let earliest = externalOrder.get(card.id) ?? Infinity
      for (const child of taskVisibility.supports.get(card.id) ?? [])
        earliest = Math.min(earliest, externalOrder.get(child.id) ?? Infinity)
      return earliest
    }
    const workflow = workflowOptions.includes(workflowFilter) ? workflowFilter : ''
    const vis = (ids: string[]): string[] =>
      activeLocalFilter.length ? ids.filter((id) => cardMatchesLabelFilter(board, id, activeLocalFilter)) : ids
    const toCards = (ids: string[]): KanbanSession[] => {
      const cards = ids.flatMap((id) => {
        const card = byId.get(id)
        if (!card || reserved.has(id) || taskVisibility.hidden.has(id)) return []
        if (workflowBoard) {
          const matchesWorkflow = (entry: KanbanSession) => placement.get(entry.id)?.workflow === workflow
          const matchesSupport = !taskMode && taskVisibility.supports.get(id)?.some(matchesWorkflow)
          return !workflow || matchesWorkflow(card) || matchesSupport ? [card] : []
        }
        const matches = (entry: KanbanSession) => (cardMeta(board, entry.id)?.category ?? parseTaskPlanning(entry.taskPlanning)?.category ?? 'needs-classification') === categoryFilter
        return categoryFilter === 'all' || matches(card) || taskVisibility.supports.get(id)?.some(matches) ? [card] : []
      })
      if (!cards.length) return NO_CARDS
      if (sortMode !== 'priority') return cards
      if (workflowBoard) return cards.sort((a, b) => groupOrder(a) - groupOrder(b))
      return sortByPriority(cards, card => effectivePriority(cardMeta(board, card.id), card.taskPlanning, priorityNow))
    }
    if (laneMode) {
      // Every session shows its own lane state here: a supporting session is not folded under its
      // parent, and the featured and background sessions are not held back, because each is a lane.
      const own = vis(sessionIds).flatMap((id) => {
        const card = byId.get(id)
        if (!card) return []
        if (laneOrigin !== 'all') {
          const origin = classifyLaneOrigin(card, laneRows.get(id), lastUserInputById[id])
          if (!matchesLaneOrigin(origin, laneOrigin)) return []
        }
        const model = laneModels.labels.get(id)
        if (modelFilter && modelFilter !== (model ? 'model:' + model : 'unknown')) return []
        if (workflowBoard) return !workflow || placement.get(id)?.workflow === workflow ? [card] : []
        return categoryFilter === 'all' ||
          (cardMeta(board, id)?.category ?? parseTaskPlanning(card.taskPlanning)?.category ?? 'needs-classification') === categoryFilter
          ? [card] : []
      })
      const placed = laneBoardColumns(own, laneRows, liveLanes, unreadIds, {
        sortMode: laneSortMode,
        liveTurnAt,
        titleOf: (card) => taskDisplayTitle(card.title, card.titleAuto, externalTasks.get(card.id)),
        isUrgent: (card) => isLaneUrgent(externalTasks.get(card.id), laneRows.get(card.id), cardMeta(board, card.id))
      })
      const effectiveUnread = new Set<string>()
      for (const card of own) {
        if (unreadIds.has(card.id) || laneRows.get(card.id)?.unseen === true) effectiveUnread.add(card.id)
      }
      const pinScope = `${projectId}\0${laneOrigin}\0${laneSortMode}\0${laneSortRev}\0${laneStatus ? 'loaded' : 'live'}`
      const prevPins = lanePinsScopeRef.current === pinScope ? lanePinsRef.current : EMPTY_LANE_PINS
      // Title order ignores urgency when it sorts, so the held order must ignore it too.
      const stabilized = stabilizeLaneColumns(placed.columns, prevPins, effectiveUnread, laneSortMode === 'title' ? undefined :
        (card) => isLaneUrgent(externalTasks.get(card.id), laneRows.get(card.id), cardMeta(board, card.id)))
      return {
        matrix: null,
        lanes: stabilized.columns,
        noReason: placed.noReason,
        nextLanePins: stabilized.nextPins,
        heldReadIds: stabilized.heldReadIds,
        heldDestinationTitleById: stabilized.heldDestinationTitleById,
        needsResort: stabilized.needsResort,
        pinScope,
        ungrouped: NO_CARDS,
        byColumn: new Map<string, KanbanSession[]>()
      }
    }
    if (taskMode) {
      return { matrix: taskBoardMatrix(toCards(vis(sessionIds)), placement, catalog ?? { workflows: [], stages: [] }, taskMode, workflow),
        ungrouped: NO_CARDS, byColumn: new Map<string, KanbanSession[]>() }
    }
    return { matrix: null, ungrouped: toCards(vis(unassigned(board, sessionIds))),
      byColumn: new Map(board.columns.map(c => [c.id, toCards(vis(assignedTo(board, c.id)))])) }
  }, [board, byId, sessionIds, reserved, activeLocalFilter, taskVisibility, categoryFilter, sortMode, priorityNow, workflowBoard, placement, workflowOptions, workflowFilter, catalog, taskMode, laneMode, laneRows, liveLanes, unreadIds, modelFilter, laneModels, laneSortMode, laneSortRev, liveTurnAt, externalTasks, projectId, laneStatus, laneOrigin, lastUserInputById])

  useLayoutEffect(() => {
    if (!laneMode || !columnCards.nextLanePins) return
    lanePinsScopeRef.current = columnCards.pinScope ?? ''
    lanePinsRef.current = columnCards.nextLanePins
  }, [laneMode, columnCards])

  const heldReadIds = columnCards.heldReadIds ?? NO_HELD_READ
  const heldDestinationTitleById = columnCards.heldDestinationTitleById ?? NO_HELD_DEST
  const laneHeldCount = heldReadIds.size
  const laneNeedsResort = Boolean(columnCards.needsResort)

  // Stable column/card plumbing — every handler the memoized columns receive is identity-stable
  // across renders (the column binds its own id; cards bind theirs).
  const handleCardDragStart = useCallback((id: string) => {
    dragRef.current = { kind: 'card', sourceId: 'sessions', id }
  }, [])
  const handleGitHubDragStart = useCallback((issue: GitHubIssueCardView) => {
    dragRef.current = { kind: 'card', sourceId: 'github', issue }
  }, [])
  const handleColumnDragStart = useCallback((columnId: string) => {
    dragRef.current = { kind: 'column', id: columnId }
  }, [])
  const handleDragEnd = useCallback(() => {
    dragRef.current = null
  }, [])
  const handleCardContext = useCallback(
    (id: string, x: number, y: number) => setCardMenu({ nodeId: id, x, y }),
    []
  )
  // Creating a plain terminal from any board menu or header button opens its modal immediately.
  const handleCreateNode = useCallback(
    (choice: KanbanCreateChoice, columnId: string | null) => {
      const id = onCreateNode(choice, columnId)
      if (id && choice.kind === 'terminal') setModalNodeId(id)
    },
    [onCreateNode]
  )

  const handleRenameColumn = useCallback(
    (columnId: string, t: string) => commit(renameColumn(board, columnId, t)),
    [board, commit]
  )
  const handleRecolorColumn = useCallback(
    (columnId: string, c: string) => commit(recolorColumn(board, columnId, c)),
    [board, commit]
  )
  const handleDeleteColumn = useCallback(
    (columnId: string) => commit(deleteColumn(board, columnId)),
    [board, commit]
  )
  const handleMoveGitHub = requestGitHubMove
  const githubPage = useCallback((columnId: string | null) =>
    github?.pages[columnId ?? 'ungrouped'], [github])

  // One bound card-drop handler per column, cached by column id: SessionCard is memoized on its
  // props, so a fresh closure per render would defeat it. (The column used to bind this itself,
  // back when it knew which of its cards were sessions.)
  const dropAtCardFor = useMemo(() => {
    const cache = new Map<string, (nodeId: string, side: 'before' | 'after') => void>()
    return (columnId: string | null) => {
      const key = columnId ?? '\u0000ungrouped'
      let bound = cache.get(key)
      if (!bound) {
        bound = (nodeId, side) => dropAtCard(columnId, nodeId, side)
        cache.set(key, bound)
      }
      return bound
    }
  }, [dropAtCard])

  function dropOnTask(target: string) {
    const drag = takeDrag()
    if (!linkPage || !externalTasks.has(target) || drag?.kind !== 'card' || drag.sourceId !== 'sessions' ||
      drag.id === target || byId.get(drag.id)?.kind !== 'terminal' || externalTasks.has(drag.id)) return
    setLinkDrop({ node: drag.id, target })
  }
  const dropTask = linkDrop && externalTasks.get(linkDrop.target)
  const dropCard = linkDrop && byId.get(linkDrop.node)

  function sessionCards(cards: KanbanSession[], columnId: string | null) {
    const onDropAt = dropAtCardFor(columnId)
    const inColumn = new Set(cards.map(card => card.id))
    const children = new Map<string, KanbanSession[]>()
    for (const card of cards) {
      if (!card.parentNodeId || !inColumn.has(card.parentNodeId)) continue
      const siblings = children.get(card.parentNodeId) ?? []
      siblings.push(card)
      children.set(card.parentNodeId, siblings)
    }
    const ordered: { card: KanbanSession; indented: boolean }[] = []
    const visited = new Set<string>()
    const add = (card: KanbanSession, indented = false): void => {
      if (visited.has(card.id)) return
      visited.add(card.id)
      ordered.push({ card, indented })
      for (const child of children.get(card.id) ?? []) add(child, true)
    }
    for (const card of cards) {
      if (!card.parentNodeId || !inColumn.has(card.parentNodeId)) add(card)
    }
    // Keep imported cards visible even if a hand-edited link forms a cycle.
    for (const card of cards) add(card)
    return ordered.map(({ card: s, indented }) => (
      <SessionCard
        key={s.id}
        session={s}
        workspaceSessionId={workspaceSessionId}
        parent={s.parentNodeId ? byId.get(s.parentNodeId) : undefined}
        childIds={childrenByParent.get(s.id)}
        indented={indented}
        onOpenParent={onOpenNode}
        reorderEnabled={columnMode === 'canvas'}
        linkDrag={Boolean(taskMode && linkPage && s.kind === 'terminal' && !externalTasks.has(s.id))}
        onLinkDrop={taskMode && linkPage && externalTasks.has(s.id) ? dropOnTask : undefined}
        laneSummary={!laneMode
          ? undefined
          : ((columnId === 'unseen-replies' || columnId === 'your-turn') && canonicalById[s.id]?.turn.lastReplyPreview)
            ? canonicalById[s.id].turn.lastReplyPreview
            : laneRows.has(s.id)
              ? laneCardSummary(laneRows.get(s.id))
              : canonicalById[s.id]?.turn.lastReplyPreview
                ? canonicalById[s.id].turn.lastReplyPreview
                : Object.hasOwn(liveLanes, s.id)
                  ? (liveLanes[s.id] === 'terminals' ? PLAIN_TERMINAL_SUMMARY : LIVE_LANE_SUMMARY)
                  : undefined}
        laneModel={laneModels.labels.get(s.id)}
        laneUnseen={canonicalById[s.id]
          ? isCanonicalNodeUnread(canonicalById[s.id])
          : isLaneRowUnseen(laneRows.get(s.id), lastSeenById[s.id], laneStatus?.collected_at)}
        laneHeldRead={laneMode && heldReadIds.has(s.id)}
        laneHeldDestTitle={laneMode ? heldDestinationTitleById.get(s.id) : undefined}
        hideNodeDot={laneMode}
        laneUrgent={laneMode && isLaneUrgent(externalTasks.get(s.id), laneRows.get(s.id), metaOf(s.id))}
        priorityNow={priorityNow}
        meta={metaOf(s.id)}
        labels={labelsOf(s.id)}
        supportingSessions={laneMode ? undefined : taskVisibility.supports.get(s.id)}
        urgentSupportingCount={(laneMode ? [] : taskVisibility.supports.get(s.id) ?? []).filter(child => {
          if (workflowBoard) return externalTasks.get(child.id)?.urgent === true
          return effectivePriority(metaOf(child.id), child.taskPlanning, priorityNow) === 'urgent'
        }).length}
        supportsExpanded={expandedSupport.has(s.id)}
        onToggleSupport={toggleSupport}
        onOpen={setModalNodeId}
        onContext={handleCardContext}
        onDragStart={handleCardDragStart}
        onDragEnd={handleDragEnd}
        onDropAt={onDropAt}
      />
    ))
  }

  const githubLane = (columnId: string | null): KanbanLane => {
    const page = githubPage(columnId)
    return {
      sourceId: 'github',
      // The provider's own total for the column, which can exceed the page fetched so far.
      count: (columnId === null ? page?.counts.ungrouped : page?.counts[columnId]) ?? 0,
      cards: (page?.items ?? []).map((issue) => (
        <GitHubIssueCard
          key={`github:${issue.id}`}
          issue={issue}
          columns={board.columns}
          moving={!!github?.moving[issue.number]}
          readOnly={githubReadOnly}
          status={github?.issueStatus[issue.number]}
          onOpen={setModalIssue}
          onMove={handleMoveGitHub}
          onDragStart={handleGitHubDragStart}
          onDragEnd={handleDragEnd}
        />
      )),
      footer: page?.nextCursor
        ? (
          <button
            className="kanban-github-more"
            onClick={() => void loadMoreGitHub(api.githubIssues, projectId, columnId)}
          >
            Show more issues
          </button>
        )
        : undefined
    }
  }

  const showGitHub = sourceVisible(source, 'github') && kanbanSource('github').configured(board)
  const lanesFor = (columnId: string | null): KanbanLane[] => {
    const lanes: KanbanLane[] = []
    if (sourceVisible(source, 'sessions')) {
      const cards = columnId === null ? columnCards.ungrouped : columnCards.byColumn.get(columnId) ?? NO_CARDS
      lanes.push({ sourceId: 'sessions', count: cards.length, cards: sessionCards(cards, columnId) })
    }
    if (showGitHub) lanes.push(githubLane(columnId))
    return lanes
  }
  // Provider pagination and moves remain attached to the original provider column.
  const issueGroups = columnMode !== 'canvas' && showGitHub
    ? [null, ...board.columns].map(col => ({ col, lane: githubLane(col?.id ?? null) }))
        .filter(({ lane }) => lane.count || lane.footer || (Array.isArray(lane.cards) && lane.cards.length))
    : []

  // Right-click menu for a card: open on canvas, move to another column, delete.
  const cardMenuItems = (nodeId: string): MenuItem[] => {
    const curColId = columnForNode(board, nodeId)?.id ?? null
    const moveTargets: MenuItem[] = [
      ...(curColId !== null
        ? [{ label: 'Ungrouped', onClick: () => commit(assignNode(board, nodeId, null, null)) }]
        : []),
      ...board.columns
        .filter((c) => c.id !== curColId)
        .map((c) => ({
          label: c.title,
          onClick: () => commit(assignNode(board, nodeId, c.id, null))
        }))
    ]
    return [
      { label: 'Open card', icon: <IconExternal />, onClick: () => setModalNodeId(nodeId) },
      { label: 'Open on canvas', icon: <IconExternal />, onClick: () => onOpenNode(nodeId) },
      ...(!laneMode && moveTargets.length
        ? ([{ type: 'submenu', label: columnMode === 'canvas' ? 'Move to' : 'Move to canvas group', icon: <IconSwitch />, children: moveTargets }] as MenuItem[])
        : []),
      ...(linkPage && byId.get(nodeId)?.kind === 'terminal' ? [{
        label: 'Link to task…', icon: <IconExternal />, onClick: () => {
          window.open(cardLinkHref(linkPage, nodeId), '_blank', 'noopener,noreferrer')
        }
      }] : []),
      ...(workflowBoard && !laneMode ? [{ label: 'Open workflow board', icon: <IconExternal />, onClick: () => {
        window.open(taskBoardHref(workflowBoard, externalTasks.get(nodeId)?.task), '_blank', 'noopener,noreferrer')
      }}] : []),
      ...(laneMode ? [cardMeta(board, nodeId)?.priority === 'urgent'
        ? { label: 'Clear urgent', onClick: () => commit(clearCardUrgent(board, nodeId)) }
        : { label: 'Mark urgent', icon: <span style={{ color: '#ff453a' }}>●</span>,
            onClick: () => commit(setCardPriority(board, nodeId, 'urgent')) }] : []),
      ...(!workflowBoard && !laneMode ? [{ type: 'submenu' as const, label: 'Priority', children: [
        ...PRIORITIES.map(priority => ({
          label: priority.label,
          icon: <span style={{ color: priority.color }}>●</span>,
          onClick: () => commit(setCardPriority(board, nodeId, priority.id))
        })),
        { label: 'Clear', onClick: () => commit(setCardPriority(board, nodeId, null)) }
      ] }] : []),
      { type: 'separator' },
      { label: 'Delete', icon: <IconTrash />, danger: true, onClick: () => onDeleteNode(nodeId) }
    ]
  }

  return (
    <div className="kanban-overlay" role={laneMode ? 'region' : undefined} aria-label={laneMode ? 'Lanes' : undefined}>
      {/* Title strip: names the board's project AND pushes the columns below the top-right
          controls cluster, so column headers never sit under its icons. */}
      <div className={`kanban-header${laneMode ? ' kanban-header--lanes' : ''}`}>
        <span className="kanban-header__dot" style={{ background: projectColor }} />
        <span className="kanban-header__name">{projectName}</span>
        {laneMode ? (
          <>
            <div className="kanban-board-view" role="group" aria-label="Lanes view">
              <button type="button" aria-pressed={laneView === 'columns'} onClick={() => setLaneView('columns')}>Columns</button>
              <button type="button" aria-pressed={laneView === 'lights'} onClick={() => setLaneView('lights')}>Lights</button>
            </div>
            <div className="kanban-origin-view" role="group" aria-label="Lane origin">
              <button type="button" aria-pressed={laneOrigin === 'all'}
                title="Show all lanes" onClick={() => setLaneOrigin(projectId, 'all')}>All</button>
              <button type="button" aria-pressed={laneOrigin === 'typed'}
                title="Show cards you opened or typed into" onClick={() => setLaneOrigin(projectId, 'typed')}>Typed by me</button>
              <button type="button" aria-pressed={laneOrigin === 'agent'}
                title="Show cards started by other models, agents, or automation" onClick={() => setLaneOrigin(projectId, 'agent')}>Agent-started</button>
            </div>
          </>
        ) : showTaskModes && source !== 'github' && (
          <div className="kanban-board-view" role="group" aria-label="Board view">
            <button type="button" aria-pressed={columnMode === 'canvas'}
              title="Drag cards to arrange your groups" onClick={() => setKanbanColumns(projectId, 'canvas')}>Groups</button>
            {showTaskModes && <>
              <button type="button" aria-pressed={columnMode === 'workflow'}
                title="Group by Work Board workflow" onClick={() => setKanbanColumns(projectId, 'workflow')}>Workflow</button>
              <button type="button" aria-pressed={columnMode === 'stage'}
                title="Group by Work Board stage" onClick={() => setKanbanColumns(projectId, 'stage')}>Stage</button>
            </>}
          </div>
        )}
        {laneRecordedAt && <span className="kanban-lanes-as-of">
          Lanes as of {laneRecordedAt.getHours()}:{String(laneRecordedAt.getMinutes()).padStart(2, '0')}
          {laneAge > 6 * 60 * 1000 && <span className="kanban-lanes-as-of__warning"> · the lane recorder may have stopped</span>}
        </span>}
        {laneMode && !laneStatus && !reading && <span className="kanban-lanes-as-of__warning" role="status">Lane directory unavailable</span>}
        {workflowBoard && columnMode === 'canvas' && source !== 'github' && (
          <button type="button" className="kanban-header__new-group" onClick={() => {
            const next = addColumn(board, 'New group', nextColumnColor(board))
            commit(moveColumn(next, next.columns[next.columns.length - 1].id, board.columns[0]?.id ?? null))
          }}>+ New group</button>
        )}
        <button type="button" className="kanban-header__new-terminal" onClick={() => {
          handleCreateNode({ kind: 'terminal' }, null)
        }}>+ New terminal</button>
        {featured && sourceVisible(source, 'sessions') && (
          <button type="button" className="kanban-featured" disabled={!featuredCard}
            title={featuredCard ? taskDisplayTitle(featuredCard.title, featuredCard.titleAuto, externalTasks.get(featuredCard.id)) : 'Current session unavailable'}
            onClick={() => featuredCard && setModalNodeId(featuredCard.id)}>
            {featured.label}
            {featuredCard && showsStatus({ type: featuredCard.kind, agentId: featuredCard.agentId as AgentId }) &&
              <NodeStatusBadge nodeId={featuredCard.id} agentId={featuredCard.agentId as AgentId} compact />}
            {!featuredCard && <small>Unavailable</small>}
          </button>
        )}
        {backgroundCards.length > 0 && sourceVisible(source, 'sessions') && <>
          <button type="button" className="kanban-background" aria-expanded={!!backgroundMenu}
            onClick={e => {
              const rect = e.currentTarget.getBoundingClientRect()
              setBackgroundMenu({ x: rect.left, y: rect.bottom + 4 })
            }}>Background ({backgroundCards.length})</button>
          {backgroundMenu && <ContextMenu {...backgroundMenu} scroll
            items={backgroundCards.map(card => ({
              label: taskDisplayTitle(card.title, card.titleAuto, externalTasks.get(card.id)),
              onClick: () => setModalNodeId(card.id)
            }))}
            onClose={() => setBackgroundMenu(null)} />}
        </>}
        {!laneMode && <NewSessionMenu columnId={null} createOptions={createOptions} onCreate={handleCreateNode} label="Agents & more" />}
        {!laneMode && workflowBoard && <a className="kanban-github-status" href={workBoardHome ?? workflowBoard} target="_blank" rel="noreferrer">
          {workBoardHome ? 'Work Board' : 'Workflow board'} ↗
        </a>}
        {!laneMode && workflowBoard && !feedAvailable && <span className="kanban-github-status" role="status">{catalog ? 'Work Board unavailable. Showing last known positions.' : 'Work Board unavailable. Reconnecting…'}</span>}
        {columnMode === 'canvas' && <select aria-label="Card order" value={sortMode} title="Dragging a card switches to Manual order."
          onChange={e => { const mode = e.target.value; if (mode === 'manual' || mode === 'priority') setKanbanSort(projectId, mode) }}>
          <option value="manual">Manual order</option>
          <option value="priority">{workflowBoard ? 'Work Board urgency' : 'Priority'}</option>
        </select>}
        {!laneMode && board.github && <KanbanSourceFilter value={source} onChange={setSource} />}
        {laneMode && laneView === 'columns' && (
          <div className="kanban-lanes-sort" role="group" aria-label="Lane sort">
            <select
              aria-label="Lane sort"
              value={laneSortMode}
              title="Sort order when you open Lanes or click Re-sort. Clicked unread cards stay in place until you re-sort."
              onChange={(e) => {
                const next = e.target.value as LaneSortMode
                if (next === 'unread' || next === 'newest' || next === 'oldest' || next === 'title') {
                  setLaneSortMode(next)
                  setLaneSortRev((v) => v + 1)
                }
              }}
            >
              <option value="unread">Sort: Unread first</option>
              <option value="newest">Sort: Newest first</option>
              <option value="oldest">Sort: Stalest first</option>
              <option value="title">Sort: Title A-Z</option>
            </select>
            <button
              type="button"
              className={`kanban-lanes-resort${laneHeldCount > 0 || laneNeedsResort ? ' kanban-lanes-resort--pending' : ''}`}
              title={
                laneHeldCount > 0
                  ? `Clear ${laneHeldCount} read card${laneHeldCount === 1 ? '' : 's'} held in place and re-sort (${LANE_SORT_LABELS[laneSortMode]})`
                  : `Re-sort lanes (${LANE_SORT_LABELS[laneSortMode]})`
              }
              onClick={() => setLaneSortRev((v) => v + 1)}
            >
              {laneHeldCount > 0 ? `Re-sort · ${laneHeldCount}` : 'Re-sort'}
            </button>
          </div>
        )}
        {laneMode && <select aria-label="Model" value={modelFilter} onChange={e => setModelFilter(e.target.value)}>
          <option value="">All models</option>
          {laneModels.choices.map(model => <option key={model} value={`model:${model}`}>{model}</option>)}
          {modelFilter.startsWith('model:') && !laneModels.choices.includes(modelFilter.slice(6)) &&
            <option value={modelFilter}>{modelFilter.slice(6)}</option>}
          {(laneModels.hasUnknown || modelFilter === 'unknown') && <option value="unknown">Unknown model</option>}
        </select>}
        {workflowBoard ? <select aria-label="Workflow" value={workflowOptions.includes(workflowFilter) ? workflowFilter : ''}
          onChange={e => setWorkflowFilter(e.target.value)}>
          <option value="">All workflows</option>
          {workflowOptions.map(workflow => <option key={workflow}>{workflow}</option>)}
        </select> : <select aria-label="Work category" value={categoryFilter} onChange={e => setCategoryFilter(e.target.value as TaskCategory | 'all')}>
          <option value="all">All work categories</option>
          {TASK_CATEGORIES.map(category => <option key={category} value={category}>{category.replaceAll('-', ' ')}</option>)}
        </select>}
        {!laneMode && board.github && github?.loading && <span className="kanban-github-status">Loading GitHub issues…</span>}
        {!laneMode && board.github && github?.error && (
          <button
            className="kanban-github-status kanban-github-status--error kanban-github-retry"
            onClick={() => setGitHubRetry((value) => value + 1)}
          >
            GitHub issues unavailable · Retry
          </button>
        )}
        {!laneMode && board.github && githubReadOnly && (
          <span className="kanban-github-status kanban-github-status--error">
            GitHub issues are read only until configuration and refresh are complete.
          </span>
        )}
        {(paletteLabels.length > 0 || (!laneMode && githubLabels.length > 0) || activeFilter.length > 0) && (
          <div className="kanban-header__filter">
            <button
              className={`kanban-filter-btn${activeFilter.length ? ' kanban-filter-btn--on' : ''}`}
              title="Filter by label"
              onClick={() => setFilterOpen((v) => !v)}
            >
              Filter{activeFilter.length ? ` · ${activeFilter.length}` : ''}
            </button>
            {filterOpen && (
              <>
                <div className="label-picker__scrim" onMouseDown={() => setFilterOpen(false)} />
                <div className="kanban-filter-menu">
                  {paletteLabels.length > 0 && <div className="kanban-filter-group">Sessions</div>}
                  {paletteLabels.map((l) => {
                    const s = labelSwatch(l.color)
                    const key = `local:${l.id}`
                    const on = activeFilter.includes(key)
                    return (
                      <button key={key} className="kanban-filter-row" onClick={() => toggleFilter(key)}>
                        <span className="kanban-label-chip" style={{ background: s.bg, color: s.fg }}>
                          {l.name || 'Label'}
                        </span>
                        {on && <span className="label-picker__rowcheck">✓</span>}
                      </button>
                    )
                  })}
                  {!laneMode && githubLabels.length > 0 && <div className="kanban-filter-group">GitHub</div>}
                  {!laneMode && githubLabels.map((label) => {
                    const key = `github:${label.name.normalize('NFKC').toLocaleLowerCase('en-US')}`
                    const on = activeFilter.includes(key)
                    return (
                      <button key={key} className="kanban-filter-row" onClick={() => toggleFilter(key)}>
                        <span className="github-issue-label" style={{
                          borderColor: `#${label.color}`,
                          color: `#${label.color}`
                        }}>{label.name}</span>
                        {on && <span className="label-picker__rowcheck">✓</span>}
                      </button>
                    )
                  })}
                  {activeFilter.length > 0 && (
                    <button className="kanban-filter-clear" onClick={() => setLabelFilter([])}>
                      Clear filter
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      <div className={`kanban-board${laneMode ? ' kanban-board--lanes' : columnCards.matrix ? ' kanban-board--matrix' : ''}${laneMode && laneView === 'lights' ? ' kanban-board--lights' : ''}`}>
          {columnCards.lanes && reading && !laneStatus ? (
            <p className="kanban-lanes-reading" role="status">Reading lane status…</p>
          ) : columnCards.lanes && laneView === 'lights' ? (
            <LaneLights columns={columnCards.lanes} rows={laneRows} models={laneModels.labels} tasks={placement}
              onOpenTerminal={setModalNodeId} onOpenCanvas={onOpenNode} />
          ) : columnCards.lanes ? <div
            className="kanban-board__columns kanban-board__columns--lanes"
            style={{ '--lane-columns': columnCards.lanes.length } as CSSProperties}
          >
            {columnCards.lanes.map(column => (
              <section
                className={`kanban-col${column.id === 'unseen-replies' ? ' kanban-col--unseen-replies' : ''}`}
                aria-label={column.title}
                key={column.id}
              >
                <div className="kanban-col__header">
                  {column.id === 'unseen-replies' && <span className="lane-light lane-light--unseen-replies" aria-hidden />}
                  <h2 className="kanban-col__title">{column.title}</h2>
                  <span className="kanban-col__count">{column.cards.length}</span>
                  {column.id === 'idle' && !!columnCards.noReason &&
                    <span className="kanban-col__unexplained">{columnCards.noReason} with {NO_REASON.toLowerCase()}</span>}
                </div>
                <div className="kanban-col__cards">{sessionCards(column.cards, null)}</div>
              </section>
            ))}
          </div> : columnCards.matrix && taskMode ? <>
            {catalog && <TaskBoardMatrix matrix={columnCards.matrix} columnField={taskMode} renderCards={cards => sessionCards(cards, null)} />}
            {columnCards.matrix.unlinked.length > 0 && <section className="kanban-board__other" aria-label={feedAvailable ? 'No linked task' : 'Sessions'}>
              <h2>{feedAvailable ? 'No linked task' : 'Sessions'} <span className="kanban-col__count">{columnCards.matrix.unlinked.length}</span></h2>
              <div className="kanban-board__other-cards">{sessionCards(columnCards.matrix.unlinked, null)}</div>
            </section>}
          </> : <div className="kanban-board__columns">
            <KanbanColumn
              column={null}
              lanes={lanesFor(null)}
              createOptions={createOptions}
              onCreate={handleCreateNode}
              onDragEnd={handleDragEnd}
              onDropOnColumn={dropOnColumn}
            />
            {board.columns.map((col) => (
              <KanbanColumn
                key={col.id}
                column={col}
                lanes={lanesFor(col.id)}
                onRename={handleRenameColumn}
                onRecolor={handleRecolorColumn}
                onDelete={handleDeleteColumn}
                createOptions={createOptions}
                onCreate={handleCreateNode}
                onColumnDragStart={handleColumnDragStart}
                onDragEnd={handleDragEnd}
                onDropOnColumn={dropOnColumn}
              />
            ))}
            {(!workflowBoard || source === 'github') && <button
              className="kanban-add-col"
              onClick={() => commit(addColumn(board, 'New column', nextColumnColor(board)))}
            >
              + Add column
            </button>}
          </div>}
          {!laneMode && issueGroups.length > 0 && <section className="kanban-board__other" aria-label="GitHub issues">
            <h2>GitHub issues</h2>
            {issueGroups.map(({ col, lane }) => <div className="kanban-col__issue-group" key={col?.id ?? ''}>
              <h3>{col?.title ?? 'Ungrouped'}</h3>{lane.cards}{lane.footer}
            </div>)}
          </section>}
      </div>
      {cardMenu && byId.has(cardMenu.nodeId) && (
        <ContextMenu
          x={cardMenu.x}
          y={cardMenu.y}
          zIndex={60}
          items={cardMenuItems(cardMenu.nodeId)}
          onClose={() => setCardMenu(null)}
        />
      )}
      {linkPage && dropTask && dropCard && !externalTasks.has(dropCard.id) && <ConfirmDialog
        message={`Review the link from ${dropCard.title} to ${dropTask.task} on the Work Board.`}
        confirmLabel="Open task link" danger={false}
        onConfirm={() => {
          const url = new URL(cardLinkHref(linkPage, dropCard.id))
          url.searchParams.set('q', dropTask.task)
          window.open(url.toString(), '_blank', 'noopener,noreferrer')
          setLinkDrop(null)
        }} onCancel={() => setLinkDrop(null)} />}
      {modalNodeId && byId.has(modalNodeId) && (
        <CardModal
          session={byId.get(modalNodeId)!}
          columnTitle={columnForNode(board, modalNodeId)?.title ?? null}
          board={board}
          onChangeBoard={commit}
          onClose={() => setModalNodeId(null)}
          onOpenCanvas={() => {
            setModalNodeId(null)
            onOpenNode(modalNodeId)
          }}
          onRename={(t) => onRenameNode(modalNodeId, t)}
          onEditSticky={(t) => onEditSticky(modalNodeId, t)}
          onBrowserNav={(patch) => onBrowserNav(modalNodeId, patch)}
        />
      )}
      {modalIssue && (
        <GitHubIssueSummaryModal
          issue={modalIssue}
          columns={board.columns}
          moving={!!github?.moving[modalIssue.number]}
          readOnly={githubReadOnly}
          status={github?.issueStatus[modalIssue.number]}
          onMove={(columnId) => handleMoveGitHub(modalIssue, columnId)}
          onClose={() => setModalIssue(null)}
        />
      )}
      {pendingGitHubMove && (
        <ConfirmDialog
          message={pendingGitHubMove.confirmation.message}
          confirmLabel={pendingGitHubMove.confirmation.confirmLabel}
          danger={pendingGitHubMove.confirmation.danger}
          onCancel={() => setPendingGitHubMove(null)}
          onConfirm={() => {
            const { issue, columnId } = pendingGitHubMove
            setPendingGitHubMove(null)
            void moveGitHubState(
              api.githubIssues, projectId, issue.number, columnId, issue.updatedAt
            )
          }}
        />
      )}
    </div>
  )
})
