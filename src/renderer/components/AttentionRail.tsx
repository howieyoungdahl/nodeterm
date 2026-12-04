import { memo, useEffect, useMemo, useState } from 'react'
import { useAgentStatus } from '../state/agentStatus'
import { useExternalBoard } from '../state/externalTaskBoard'
import { useProjects } from '../state/projects'
import {
  buildAttentionGroups,
  formatCompactAge,
  isWarmUnseenAge,
  type AttentionItem,
  type AttentionNodeInput
} from '../lib/attentionRail'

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
  const activeProjectId = useProjects((s) => s.activeProjectId)
  const laneStatus = useExternalBoard((s) =>
    s.project === activeProjectId ? s.laneStatus : undefined
  )
  const tasks = useExternalBoard((s) => (s.project === activeProjectId ? s.tasks : undefined))

  const [collapsed, setCollapsed] = useState(defaultCollapsed)
  const [tickNow, setTickNow] = useState(() => controlledNow ?? Date.now())
  const now = controlledNow ?? tickNow

  const groups = useMemo(
    () => buildAttentionGroups(nodes, statusById, lastSeenById, laneStatus, tasks),
    [nodes, statusById, lastSeenById, laneStatus, tasks]
  )
  const total = groups.needsYou.length + groups.unread.length

  useEffect(() => {
    if (controlledNow !== undefined || total === 0 || collapsed) return
    setTickNow(Date.now())
    const timer = window.setInterval(() => setTickNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [controlledNow, total, collapsed])

  if (total === 0) return null

  const hasNeedsYou = groups.needsYou.length > 0
  const hasUnread = groups.unread.length > 0

  if (collapsed) {
    return (
      <div className="attention-rail attention-rail--collapsed" data-canvas-chrome>
        <button
          type="button"
          className={`attention-rail__pill${hasUnread ? ' attention-rail__pill--unread' : ''}${
            hasNeedsYou ? ' attention-rail__pill--needs-you' : ''
          }`}
          aria-expanded={false}
          aria-label={`Open attention rail (${total} items)`}
          title={`Attention (${total}). Press ${shortcutHint} to jump to next`}
          onClick={() => setCollapsed(false)}
        >
          <span className="attention-rail__pill-dot" aria-hidden="true" />
          <span>Attention · {total}</span>
        </button>
      </div>
    )
  }

  const renderItem = (item: AttentionItem) => {
    const age = formatCompactAge(item.eventAt, now)
    const warm = isWarmUnseenAge(item.eventAt, now)
    const isUnreadItem = item.group === 'unread'
    return (
      <div
        key={item.nodeId}
        className={`attention-rail__item attention-rail__item--${item.group}`}
        data-node-id={item.nodeId}
      >
        <button
          type="button"
          className="attention-rail__item-main"
          onClick={() => onFocusNode(item.nodeId)}
          title={`Focus ${item.title}`}
        >
          <div className="attention-rail__item-head">
            <span className="attention-rail__item-title">{item.title}</span>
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
        {isUnreadItem && (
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
      </div>
    )
  }

  return (
    <aside className="attention-rail" aria-label="Attention rail" data-canvas-chrome>
      <div className="attention-rail__header">
        <span className="attention-rail__title">Attention</span>
        <span className="attention-rail__total">{total}</span>
        <div className="attention-rail__actions">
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
      <div className="attention-rail__body">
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
        {groups.unread.length > 0 && (
          <section className="attention-rail__section" aria-label="Unread replies">
            <div className="attention-rail__section-head attention-rail__section-head--unread">
              <span className="attention-rail__section-dot" aria-hidden="true" />
              <span>Unread replies</span>
              <span className="attention-rail__section-count">{groups.unread.length}</span>
            </div>
            <div className="attention-rail__list">
              {groups.unread.map(renderItem)}
            </div>
          </section>
        )}
      </div>
    </aside>
  )
})
