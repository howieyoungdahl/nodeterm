import { memo, useState } from 'react'
import type { KanbanCardMeta, KanbanLabel, KanbanPriority } from '@shared/types'
import { useAgentStatus } from '../../state/agentStatus'
import { useContextWindow } from '../../state/contextWindow'
import { AccountChip, useAccountChip } from '../AccountChip'
import { ContextMeter } from '../ContextMeter'
import { LabelChips } from './LabelChips'
import type { KanbanSession } from './KanbanView'
import type { AgentId } from '@shared/agents/config'
import { NodeStatusBadge } from '../../nodes/NodeStatusBadge'
import { hookMeterSessionId, showsStatus } from '../../lib/nodeStatusView'
import { CardRoleChip } from '../CardRoleChip'
import { OrganizationBadge } from '../OrganizationBadge'
import { TaskPlanningBadge } from '../TaskPlanningBadge'
import { AntigravityModelChip } from '../AntigravityModelChip'
import { assessTaskUrgency, parseTaskPlanning } from '@shared/task-planning'

import { effectivePriority } from '../../lib/kanbanPriority'
import { useProjects } from '../../state/projects'
import { taskBoardHref, taskDisplayTitle, useExternalBoard } from '../../state/externalTaskBoard'

const PRIO_COLOR: Record<KanbanPriority, string> = {
  low: '#8e8e93',
  medium: '#ffd60a',
  high: '#ff9f0a',
  urgent: '#ff453a'
}

interface SessionCardProps {
  workspaceSessionId?: string
  parent?: KanbanSession
  childIds?: readonly string[]
  indented?: boolean
  onOpenParent?: (id: string) => void
  reorderEnabled?: boolean
  linkDrag?: boolean
  onLinkDrop?: (target: string) => void
  laneSummary?: string
  laneModel?: string
  laneUnseen?: boolean
  /** True when this card was read/clicked in the current Lanes view and is held in place until Re-sort. */
  laneHeldRead?: boolean
  /** ISO timestamp when the lane's last turn ended (from laneStatus), shown on stopped Lanes cards. */
  laneTurnEndedAt?: string
  priorityNow?: number
  supportingSessions?: KanbanSession[]
  urgentSupportingCount?: number
  supportsExpanded?: boolean
  onToggleSupport?: (nodeId: string) => void
  session: KanbanSession
  meta?: KanbanCardMeta
  /** Resolved board labels on this card (LabelChips) — resolved by the board, passed in. */
  labels?: KanbanLabel[]
  // Every callback carries the node id so the column can pass ONE stable function to all its
  // cards — per-card arrow closures would give each card fresh props and defeat the memo.
  /** Single click opens the card modal directly (the expand/collapse step was dropped). */
  onOpen: (nodeId: string) => void
  onDragStart: (nodeId: string) => void
  onDragEnd: () => void
  /** A dragged card was dropped on this card — before it (top half) or after it (bottom half). */
  onDropAt: (nodeId: string, side: 'before' | 'after') => void
  /** Right-click on the card — opens the actions menu at the cursor. */
  onContext: (nodeId: string, x: number, y: number) => void
}

export const SessionCard = memo(function SessionCard({
  session, meta, reorderEnabled = true, linkDrag = false, onLinkDrop, laneSummary, laneModel, laneUnseen = false, laneHeldRead = false, laneTurnEndedAt, priorityNow = Date.now(), labels = [], onOpen, onDragStart, onDragEnd, onDropAt, onContext,
  workspaceSessionId = 'local', parent, childIds, indented, onOpenParent, supportingSessions = [], urgentSupportingCount = 0, supportsExpanded = false, onToggleSupport
}: SessionCardProps) {
  // THIS card's agent status, subscribed per card rather than threaded down from the board.
  // KanbanView used to hold `useAgentStatus((s) => s.byId)` and pass the map through the column:
  // that map's identity changes on every hook event of every node, so one agent's working→idle
  // flip re-rendered the whole board — every column, every card. The same rule Canvas follows
  // (see its loopSig comment) and StatusAwareMiniMap demonstrates: subscribe where the value is
  // read, so the re-render is confined to the one thing that changed.
  const status = useAgentStatus((s) => s.byId[session.id])
  // The board is the canvas's other view of the same node (CONTRIBUTING), so the card carries the
  // node header's account chip from the same helper — created-with account, else what the session
  // was observed running as.
  const accountChip = useAccountChip(session.spawn.accountId, status?.account)
  // Local drag state only styles THIS card (ghost look) — the drag payload lives in KanbanView.
  const [dragging, setDragging] = useState(false)
  // Which edge a drag is hovering over → shows the drop line (top = before, bottom = after).
  const [dropSide, setDropSide] = useState<'before' | 'after' | null>(null)
  const sideFor = (e: React.DragEvent): 'before' | 'after' => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    return e.clientY < r.top + r.height / 2 ? 'before' : 'after'
  }
  // The board is the canvas's other view of the same sessions, and it reads the same store — so
  // SLEEPING (Eco: the agent CLI was exited to reclaim its RAM) is one more branch here, not a
  // follow-up. It is no longer ranked against the live state: Eco is a fact about the CLI process,
  // not a state, and the two now sit side by side exactly as they do on the node header. A live
  // state still clears the flag in the store, so RUNNING+SLEEPING cannot both stand.
  const sleeping = session.kind !== 'sticky' && status?.hibernated === true
  // The board is the canvas's other view of the same node, so it shows the SAME status badge from
  // the same model — glyph, word, freshness and the stale mark (CONTRIBUTING: a session seen twice
  // must not speak in two voices). It replaces the card's own RUNNING / NEEDS YOU pair, which
  // could not say `failed`, could not say `unknown`, and carried no freshness at all. Compact: the
  // reason stays in the tooltip, because a card row is not a node header.
  const showStatus = status?.antigravity?.active || showsStatus({ type: session.kind, agentId: session.agentId as AgentId })
  const stickyPreview = session.kind === 'sticky' ? (session.text ?? '').trim() : ''
  const assignees = meta?.assignees ?? []
  const due = meta?.dueAt
  const overdue = due !== undefined && due < Date.now()
  const planning = parseTaskPlanning(session.taskPlanning)
  const automaticUrgency = planning ? assessTaskUrgency(planning, priorityNow) : undefined
  const project = useProjects(s => s.activeProjectId)
  const externalBoard = useExternalBoard(s => s.project === project ? s.url : null)
  const linkedTasks = useExternalBoard(s => s.project === project ? s.tasks : null)
  const linkedTask = linkedTasks?.get(session.id)
  const titleFor = (card: KanbanSession) => taskDisplayTitle(card.title, card.titleAuto, linkedTasks?.get(card.id))
  const sessionLabel = status?.session !== titleFor(session) && status?.session !== session.title ? status?.session : undefined
  const priority = externalBoard ? undefined : effectivePriority(meta, session.taskPlanning, priorityNow)
  // The account chip counts as detail in its own right: a card whose only thing to say is "this
  // one is on the other Claude login" is exactly the card that must say it.
  const isUnread =
    (laneUnseen || !!status?.unread) &&
    status?.state !== 'working' &&
    status?.state !== 'waiting' &&
    status?.state !== 'blocked' &&
    !(status?.antigravity?.active && (status.antigravity.turn === 'working' || status.antigravity.turn === 'waiting'))
  const meterSessionId = hookMeterSessionId(status)
  const meterShowsModel = useContextWindow((s) =>
    meterSessionId ? !!s.bySessionId[meterSessionId]?.model : false
  )
  const agUsageKey = status?.antigravity?.active ? status.antigravity.usageKey : undefined
  const agMeterShowsModel = useContextWindow((s) =>
    agUsageKey ? !!s.bySessionId[agUsageKey]?.model : false
  )
  const modelAlreadyShown =
    meterShowsModel ||
    agMeterShowsModel ||
    (!!status?.antigravity?.active && !!status.antigravity.modelLabel)
  const isLaneWorking =
    status?.state === 'working' ||
    (status?.antigravity?.active && status.antigravity.turn === 'working')
  const laneEndedMs = (() => {
    if (isLaneWorking) return undefined
    const rowMs = laneTurnEndedAt ? Date.parse(laneTurnEndedAt) : NaN
    const agyMs = status?.antigravity?.active ? status.antigravity.turnUpdatedAt : undefined
    const hasRow = Number.isFinite(rowMs)
    const hasAgy = typeof agyMs === 'number' && Number.isFinite(agyMs)
    if (hasRow && hasAgy) return Math.max(rowMs, agyMs)
    if (hasAgy) return agyMs
    return hasRow ? rowMs : undefined
  })()
  const laneEndedAge = (() => {
    if (laneEndedMs === undefined) return undefined
    const delta = Math.max(0, priorityNow - laneEndedMs)
    const mins = Math.floor(delta / 60_000)
    const label =
      mins < 1 ? 'just now' : mins < 60 ? `${mins}m ago` : mins < 1440 ? `${Math.floor(mins / 60)}h ago` : `${Math.floor(mins / 1440)}d ago`
    const stale = delta >= 60 * 60_000
    const warm = delta >= 15 * 60_000
    return {
      text: stale ? `Ended ${label} · stale` : `Ended ${label}`,
      stale,
      warm,
      title: `Turn ended ${new Date(laneEndedMs).toLocaleString()}`
    }
  })()
  const showLaneModel = Boolean(laneModel && !modelAlreadyShown)
  const hasDetail =
    !!meterSessionId || !!sessionLabel || !!accountChip || stickyPreview.includes('\n')
  return (
    <div
      className={`kanban-card kanban-card--session${isUnread ? ' kanban-card--unread' : ''}${dragging ? ' kanban-card--dragging' : ''}${
        dropSide ? ` kanban-card--drop-${dropSide}` : ''
      }`}
      style={indented ? { marginInlineStart: 12 } : undefined}
      data-node-id={session.id}
      draggable={reorderEnabled || linkDrag}
      onDragStart={(e) => {
        if (!reorderEnabled && !linkDrag) { e.preventDefault(); return }
        e.dataTransfer.setData(linkDrag ? 'application/x-nodeterm-task-link' : 'application/x-nodeterm-card', session.id)
        e.dataTransfer.effectAllowed = 'move'
        setDragging(true)
        onDragStart(session.id)
      }}
      onDragEnd={() => {
        setDragging(false)
        setDropSide(null)
        onDragEnd()
      }}
      onDragOver={(e) => {
        if (onLinkDrop && e.dataTransfer.types.includes('application/x-nodeterm-task-link')) {
          e.preventDefault()
          setDropSide('before')
          return
        }
        if (!reorderEnabled) return
        e.preventDefault()
        const side = sideFor(e)
        if (side !== dropSide) setDropSide(side)
      }}
      onDragLeave={() => setDropSide(null)}
      onDrop={(e) => {
        if (onLinkDrop && e.dataTransfer.types.includes('application/x-nodeterm-task-link')) {
          e.preventDefault()
          e.stopPropagation()
          setDropSide(null)
          onLinkDrop(session.id)
          return
        }
        if (!reorderEnabled) return
        e.preventDefault()
        e.stopPropagation() // don't let the column's end-drop swallow a drop aimed at this card
        const side = sideFor(e)
        setDropSide(null)
        onDropAt(session.id, side)
      }}
      onClick={() => onOpen(session.id)}
      onContextMenu={(e) => {
        e.preventDefault()
        onContext(session.id, e.clientX, e.clientY)
      }}
      title="Open card"
    >
      {isUnread ? (
        <div className="kanban-card__unread-group">
          <span className="kanban-card__unread" title="Unread reply">UNREAD</span>
          <button
            type="button"
            className="kanban-card__mark-seen"
            title="Mark seen"
            aria-label={`Mark ${titleFor(session)} seen`}
            draggable={false}
            onClick={(e) => {
              e.stopPropagation()
              useAgentStatus.getState().clearUnread(session.id)
            }}
          >
            ✓
          </button>
        </div>
      ) : laneHeldRead ? (
        <div className="kanban-card__unread-group kanban-card__unread-group--read">
          <span className="kanban-card__read-pill" title="Read — held in place until you click Re-sort">READ</span>
          <button
            type="button"
            className="kanban-card__keep-unread"
            title="Mark unread again"
            aria-label={`Keep ${titleFor(session)} unread`}
            draggable={false}
            onClick={(e) => {
              e.stopPropagation()
              useAgentStatus.getState().markUnread(session.id, { clearSeen: true })
            }}
          >
            Keep unread
          </button>
        </div>
      ) : null}
      <div className="kanban-card__row">
        <span className="kanban-card__nodedot" style={{ background: session.color }} />
        <button type="button" className="kanban-card__title" onClick={e => {
          e.stopPropagation()
          onOpen(session.id)
        }}>{titleFor(session)}</button>
        {session.kind === 'sticky' && <span className="kanban-card__kind">note</span>}
        {session.kind === 'browser' && <span className="kanban-card__kind">web</span>}
      </div>
      {session.kind === 'terminal' && <div className="kanban-card__metarow">
        {externalBoard && linkedTask && <a className="kanban-card__task" href={taskBoardHref(externalBoard, linkedTask.task)}
          target="_blank" rel="noreferrer" draggable={false} onClick={e => e.stopPropagation()}
          title={linkedTask.taskTitle ?? linkedTask.task}>Task {linkedTask.task}</a>}
        <CardRoleChip
          sessionId={workspaceSessionId}
          parentId={session.parentNodeId}
          parentTitle={parent && titleFor(parent)}
          childIds={childIds}
          onOpenParent={onOpenParent}
        />
        <TaskPlanningBadge boardHasStatus planning={session.taskPlanning} nodeId={session.id} />
        <AntigravityModelChip nodeId={session.id} />
      </div>}
      {session.organization && <div className="kanban-card__metarow"><OrganizationBadge organization={session.organization} nodeId={session.id} taskId={planning?.taskId} /></div>}
      {(showStatus || sleeping) && <div className="kanban-card__status">
        <span>Session</span>
        {showStatus && (
          <NodeStatusBadge nodeId={session.id} agentId={session.agentId as AgentId} compact />
        )}
        {sleeping && (
          <span
            className="kanban-badge kanban-badge--sleeping"
            title="Agent hibernated to save memory — resumes when you open the session"
          >
            SLEEPING
          </span>
        )}
      </div>}
      {supportingSessions.length > 0 && <div className="kanban-card__detail" onClick={e => e.stopPropagation()}>
        <button type="button" draggable={false} aria-expanded={supportsExpanded}
          onClick={() => onToggleSupport?.(session.id)}>
          {supportsExpanded ? 'Collapse' : 'Expand'} {supportingSessions.length} supporting sessions
          {urgentSupportingCount > 0 ? ` · ${urgentSupportingCount} urgent` : ''}
        </button>
        {supportsExpanded && <ul>{supportingSessions.map(child => <li key={child.id}>
          <button type="button" draggable={false} onClick={() => onOpen(child.id)}>{titleFor(child)}</button>
          <TaskPlanningBadge boardHasStatus planning={child.taskPlanning} nodeId={child.id} />
        </li>)}</ul>}
      </div>}
      {(labels.length > 0 || assignees.length > 0 || due !== undefined || priority !== undefined) && (
        <div className="kanban-card__metarow">
          {/* Labels share the priority/due/avatars row (left); the meta chips hug the right. */}
          <LabelChips labels={labels} size="sm" className="kanban-card__metalabels" />
          <div className="kanban-card__metaright">
            {priority !== undefined && PRIO_COLOR[priority] && (
              <span
                className="kanban-due kanban-prio-chip"
                title={meta?.priority !== undefined || meta?.priorityManual ? 'Manual urgency override' : automaticUrgency?.reason}
                style={{ background: `${PRIO_COLOR[priority]}26`, color: PRIO_COLOR[priority] }}
              >
                {priority.toUpperCase()}
              </span>
            )}
            {due !== undefined && (
              <span className={`kanban-due${overdue ? ' kanban-due--overdue' : ''}`}>
                {new Date(due).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
              </span>
            )}
            {assignees.length > 0 && (
              <span className="kanban-card__avatars">
                {assignees.slice(0, 3).map((a) => (
                  <span key={a.name} className="kanban-avatar kanban-avatar--sm" style={{ background: a.color }} title={a.name}>
                    {(a.name.trim()[0] ?? '?').toUpperCase()}
                  </span>
                ))}
                {assignees.length > 3 && <span className="kanban-avatar kanban-avatar--sm kanban-avatar--more">+{assignees.length - 3}</span>}
              </span>
            )}
          </div>
        </div>
      )}
      {/* Detail line is ALWAYS visible when the card has something to say (no expand step):
          agents show the context meter + session chip; multi-line notes show a preview. */}
      {hasDetail && (
        <div className="kanban-card__detail" onClick={(e) => e.stopPropagation()}>
          {session.kind === 'sticky' ? (
            <span className="kanban-card__stickytext">{stickyPreview}</span>
          ) : (
            <>
              <ContextMeter sessionId={meterSessionId} />
              <AccountChip chip={accountChip} />
              {sessionLabel && (
                <span className="kanban-card__session" title={sessionLabel}>
                  {sessionLabel}
                </span>
              )}
            </>
          )}
        </div>
      )}
      {(showLaneModel || laneEndedAge) && (
        <div className="kanban-card__lane-meta">
          {showLaneModel && <span className="kanban-card__lane-model" title={laneModel}>{laneModel}</span>}
          {laneEndedAge && (
            <span
              className={`kanban-card__lane-age${laneEndedAge.stale ? ' kanban-card__lane-age--stale' : laneEndedAge.warm ? ' kanban-card__lane-age--warm' : ''}`}
              title={laneEndedAge.title}
            >
              {laneEndedAge.text}
            </span>
          )}
        </div>
      )}
      {laneSummary && <div className="kanban-card__lane-summary" title={laneSummary}>{laneSummary}</div>}
    </div>
  )
})
