import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAgentStatus } from '../state/agentStatus'
import { useExternalBoard } from '../state/externalTaskBoard'
import { useProjects } from '../state/projects'
import { useViewMode } from '../state/viewMode'
import {
  buildAttentionGroups,
  formatCompactAge,
  isWarmUnseenAge,
  stabilizeAttentionUnread,
  type AttentionItem,
  type AttentionNodeInput
} from '../lib/attentionRail'
import { isLaneUrgent, markedUrgentIds } from '../lib/laneUrgency'
import { useShallow } from 'zustand/react/shallow'

const EMPTY_PINNED_ATTENTION: readonly AttentionItem[] = []

export interface AttentionRailProps {
  nodes: readonly AttentionNodeInput[]
  onFocusNode: (nodeId: string) => void
  onJumpNext: () => void
  shortcutHint?: string
  defaultCollapsed?: boolean
  now?: number
}

export const AttentionRail = memo(function AttentionRail({
  nodes,
  onFocusNode,
  onJumpNext,
  shortcutHint = 'Alt+N',
  defaultCollapsed = false,
  now: controlledNow
}: AttentionRailProps) {
  const statusById = useAgentStatus((s) => s.byId)
  const lastSeenById = useAgentStatus((s) => s.lastSeenById)
  const lastUserInputById = useAgentStatus((s) => s.lastUserInputById)
  const activeProjectId = useProjects((s) => s.activeProjectId)
  const originFilter = useViewMode((s) => s.laneOriginByProject[activeProjectId] ?? 'all')
  const setLaneOrigin = useViewMode((s) => s.setLaneOrigin)
  const laneStatus = useExternalBoard((s) =>
    s.project === activeProjectId ? s.laneStatus : undefined
  )
  const tasks = useExternalBoard((s) => (s.project === activeProjectId ? s.tasks : undefined))
  const markedUrgentList = useProjects(useShallow((s) =>
    markedUrgentIds(s.projects.find((p) => p.id === activeProjectId)?.kanban)))
  const markedUrgent = useMemo(() => new Set(markedUrgentList), [markedUrgentList])

  const [collapsed, setCollapsed] = useState(defaultCollapsed)
  const [sortRev, setSortRev] = useState(0)
  const pinnedUnreadRef = useRef<readonly AttentionItem[]>(EMPTY_PINNED_ATTENTION)
  const pinnedScopeRef = useRef<string>('')
  const [tickNow, setTickNow] = useState(() => controlledNow ?? Date.now())
  const now = controlledNow ?? tickNow

  const allGroups = useMemo(
    () => buildAttentionGroups(nodes, statusById, lastSeenById, laneStatus, tasks, 'all', lastUserInputById, markedUrgent),
    [nodes, statusById, lastSeenById, laneStatus, tasks, lastUserInputById, markedUrgent]
  )
  const groups = useMemo(
    () =>
      originFilter === 'all'
        ? allGroups
        : buildAttentionGroups(nodes, statusById, lastSeenById, laneStatus, tasks, originFilter, lastUserInputById, markedUrgent),
    [originFilter, allGroups, nodes, statusById, lastSeenById, laneStatus, tasks, lastUserInputById, markedUrgent]
  )
  const stabilizedUnread = useMemo(() => {
    const laneRows = new Map(laneStatus?.rows.map((r) => [r.node, r]))
    // A lane that becomes urgent, or stops being urgent, moves at once: every urgent lane's id is part
    // of the scope, read or not, so reading an urgent reply changes nothing and it stays held in place.
    const urgentIds = nodes.filter((n) => markedUrgent.has(n.id) || isLaneUrgent(tasks?.get(n.id), laneRows.get(n.id)))
      .map((n) => n.id).sort().join(',')
    const scope = `${activeProjectId}\0${originFilter}\0${sortRev}\0${laneStatus ? 'loaded' : 'live'}\0${urgentIds}`
    const prevPinned = pinnedScopeRef.current === scope ? pinnedUnreadRef.current : EMPTY_PINNED_ATTENTION
    const needsYouIds = new Set(groups.needsYou.map((item) => item.nodeId))
    const nodeById = new Map(nodes.map((n) => [n.id, n]))
    const result = stabilizeAttentionUnread(groups.unread, prevPinned, needsYouIds, nodeById, statusById, laneRows)
    return { ...result, scope }
  }, [activeProjectId, originFilter, sortRev, laneStatus, groups, nodes, statusById, tasks, markedUrgent])

  useLayoutEffect(() => {
    pinnedScopeRef.current = stabilizedUnread.scope
    pinnedUnreadRef.current = stabilizedUnread.nextPinned
  }, [stabilizedUnread])

  const unreadItems = stabilizedUnread.items
  const heldReadCount = stabilizedUnread.heldReadCount
  const allLiveTotal = allGroups.needsYou.length + allGroups.unread.length
  const liveTotal = groups.needsYou.length + groups.unread.length
  const visibleTotal = groups.needsYou.length + unreadItems.length
  const hiddenByOriginCount = originFilter !== 'all' ? Math.max(0, allLiveTotal - liveTotal) : 0

  useEffect(() => {
    if (controlledNow !== undefined || visibleTotal === 0 || collapsed) return
    setTickNow(Date.now())
    const timer = window.setInterval(() => setTickNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [controlledNow, visibleTotal, collapsed])

  if (visibleTotal === 0 && hiddenByOriginCount === 0) return null

  const hasNeedsYou = groups.needsYou.length > 0
  const hasUnread = groups.unread.length > 0

  if (collapsed) {
    if (liveTotal === 0 && hiddenByOriginCount === 0) return null
    const pillLabel = liveTotal > 0
      ? `Attention · ${liveTotal}`
      : `${originFilter === 'typed' ? 'Typed' : 'Agents'} · 0`
    return (
      <div className="attention-rail attention-rail--collapsed" data-canvas-chrome>
        <button
          type="button"
          className={`attention-rail__pill${hasUnread ? ' attention-rail__pill--unread' : ''}${
            hasNeedsYou ? ' attention-rail__pill--needs-you' : ''
          }`}
          aria-expanded={false}
          aria-label={`Open attention rail (${liveTotal} items)`}
          title={
            liveTotal > 0
              ? `Attention (${liveTotal}). Press ${shortcutHint} to jump to next`
              : `${hiddenByOriginCount} hidden by ${originFilter === 'typed' ? 'Typed' : 'Agents'} filter. Click to expand`
          }
          onClick={() => setCollapsed(false)}
        >
          <span className="attention-rail__pill-dot" aria-hidden="true" />
          <span>{pillLabel}</span>
        </button>
      </div>
    )
  }

  const renderItem = (item: AttentionItem) => {
    const age = formatCompactAge(item.eventAt, now)
    const warm = !item.heldRead && isWarmUnseenAge(item.eventAt, now)
    const isUnreadItem = item.group === 'unread'
    return (
      <div
        key={item.nodeId}
        className={`attention-rail__item attention-rail__item--${item.group}${
          item.heldRead ? ' attention-rail__item--read' : ''
        }`}
        data-node-id={item.nodeId}
      >
        <button
          type="button"
          className="attention-rail__item-main"
          onClick={() => onFocusNode(item.nodeId)}
          title={`Focus ${item.title}`}
        >
          <div className="attention-rail__item-head">
            {item.urgent && <span className="attention-rail__urgent" title="Urgent: listed first">URGENT</span>}
            <span className="attention-rail__item-title">{item.title}</span>
            {item.heldRead && (
              <span className="attention-rail__read-pill" title="Read — held in place until Re-sort">
                READ
              </span>
            )}
            {age && (
              <span
                className={`attention-rail__age${warm ? ' attention-rail__age--warm' : ''}`}
                title={warm ? 'Unseen for more than 15 minutes' : undefined}
              >
                {age}
              </span>
            )}
          </div>
          {item.preview && (
            <div className="attention-rail__item-preview">{item.preview}</div>
          )}
        </button>
        {isUnreadItem && !item.heldRead && (
          <button
            type="button"
            className="attention-rail__mark-seen"
            title="Mark seen"
            aria-label={`Mark ${item.title} seen`}
            onClick={(e) => {
              e.stopPropagation()
              useAgentStatus.getState().clearUnread(item.nodeId)
            }}
          >
            ✓
          </button>
        )}
        {isUnreadItem && item.heldRead && (
          <button
            type="button"
            className="attention-rail__keep-unread"
            title="Mark unread again"
            aria-label={`Keep ${item.title} unread`}
            onClick={(e) => {
              e.stopPropagation()
              useAgentStatus.getState().markUnread(item.nodeId, { clearSeen: true })
            }}
          >
            ↺
          </button>
        )}
      </div>
    )
  }

  return (
    <aside className="attention-rail" aria-label="Attention rail" data-canvas-chrome>
      <div className="attention-rail__header">
        <span className="attention-rail__title">Attention</span>
        <span className="attention-rail__total">{liveTotal}</span>
        <div className="attention-rail__actions">
          {heldReadCount > 0 && (
            <button
              type="button"
              className="attention-rail__resort"
              title={`Clear ${heldReadCount} read item${heldReadCount === 1 ? '' : 's'} held in place and re-sort by unread`}
              onClick={() => setSortRev((v) => v + 1)}
            >
              Re-sort · {heldReadCount}
            </button>
          )}
          <button
            type="button"
            className="attention-rail__next"
            title={`Jump to next attention item (${shortcutHint})`}
            onClick={onJumpNext}
          >
            Next{shortcutHint ? <kbd className="attention-rail__kbd">{shortcutHint}</kbd> : null}
          </button>
          <button
            type="button"
            className="attention-rail__toggle"
            aria-expanded={true}
            aria-label="Minimize attention rail"
            title="Minimize"
            onClick={() => setCollapsed(true)}
          >
            −
          </button>
        </div>
      </div>
      <div className="attention-rail__origin" role="group" aria-label="Attention card origin">
        <button
          type="button"
          aria-pressed={originFilter === 'all'}
          onClick={() => setLaneOrigin(activeProjectId, 'all')}
        >
          All
        </button>
        <button
          type="button"
          aria-pressed={originFilter === 'typed'}
          title="Cards you opened or typed into"
          onClick={() => setLaneOrigin(activeProjectId, 'typed')}
        >
          Typed
        </button>
        <button
          type="button"
          aria-pressed={originFilter === 'agent'}
          title="Cards started by other models, agents, or automation"
          onClick={() => setLaneOrigin(activeProjectId, 'agent')}
        >
          Agents
        </button>
      </div>
      <div className="attention-rail__body">
        {visibleTotal === 0 && hiddenByOriginCount > 0 && (
          <div className="attention-rail__empty">
            <span>
              No {originFilter === 'typed' ? 'typed-by-me' : 'agent-started'} items ({hiddenByOriginCount} in{' '}
              {originFilter === 'typed' ? 'Agents' : 'Typed'})
            </span>
            <button type="button" onClick={() => setLaneOrigin(activeProjectId, 'all')}>
              Show all
            </button>
          </div>
        )}
        {groups.needsYou.length > 0 && (
          <section className="attention-rail__section" aria-label="Needs you">
            <div className="attention-rail__section-head attention-rail__section-head--needs-you">
              <span className="attention-rail__section-dot" aria-hidden="true" />
              <span>Needs you</span>
              <span className="attention-rail__section-count">{groups.needsYou.length}</span>
            </div>
            <div className="attention-rail__list">
              {groups.needsYou.map(renderItem)}
            </div>
          </section>
        )}
        {unreadItems.length > 0 && (
          <section className="attention-rail__section" aria-label="Unread replies">
            <div className="attention-rail__section-head attention-rail__section-head--unread">
              <span className="attention-rail__section-dot" aria-hidden="true" />
              <span>Unread replies</span>
              <span className="attention-rail__section-count">{groups.unread.length}</span>
            </div>
            <div className="attention-rail__list">
              {unreadItems.map(renderItem)}
            </div>
          </section>
        )}
      </div>
    </aside>
  )
})
