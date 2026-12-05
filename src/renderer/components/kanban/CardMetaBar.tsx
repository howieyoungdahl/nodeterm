import type { KanbanPriority, ProjectKanban } from '@shared/types'
import { cardMeta, clearCardUrgent, setCardPriority } from '../../lib/kanban'
import type { ProjectTaskLink } from '../../state/externalTaskBoard'

interface CardMetaBarProps {
  nodeId: string
  external?: ProjectTaskLink | null
  board: ProjectKanban
  onChange: (next: ProjectKanban) => void
}

const URGENT_COLOR = '#ff453a'

/** The four-level scale survives only in the canvas-group board's right-click menu. */
export const PRIORITIES: Array<{ id: KanbanPriority; label: string; color: string }> = [
  { id: 'low', label: 'Low', color: '#8e8e93' },
  { id: 'medium', label: 'Medium', color: '#ffd60a' },
  { id: 'high', label: 'High', color: '#ff9f0a' },
  { id: 'urgent', label: 'Urgent', color: URGENT_COLOR }
]

/**
 * The strip under the modal header: what the Work Board says about this card's task, and the one
 * switch the person owns. An urgent card leads its lane column and the attention rail.
 */
export function CardMetaBar({ nodeId, board, onChange, external }: CardMetaBarProps) {
  const marked = cardMeta(board, nodeId)?.priority === 'urgent'
  const task = external?.task
  return (
    <div className={external ? 'kanban-meta kanban-meta--workflow' : 'kanban-meta'}>
      {external?.manageUrl && <a href={external.manageUrl} target="_blank" rel="noreferrer">
        {task?.manual ? 'Change manual task link…' : 'Link to task…'}
      </a>}
      {external && (task || !external.available) && <dl className="kanban-meta__task" aria-label="Work Board task details">
        <div><dt>{task ? 'Workflow' : 'Work board'}</dt><dd>{task ? task.workflow ?? 'Unassigned workflow' :
          'Work board unavailable'}</dd></div>
        {task && <>
          <div><dt>Stage</dt><dd>{task.stage}</dd></div>
          <div><dt>Urgency</dt><dd>{task.urgency ?? 'Unassigned'}</dd>
            {task.reason && <dd className="kanban-meta__urgency-reason">{task.reason}</dd>}</div>
          {task.priority && <div><dt>Priority</dt><dd>{task.priority}</dd></div>}
        </>}
      </dl>}
      <div className="kanban-meta__group">
        <span className="kanban-meta__label">Urgent</span>
        <div className="kanban-meta__row">
          <button
            type="button"
            aria-pressed={marked}
            className={`kanban-prio${marked ? ' kanban-prio--on' : ''}`}
            style={marked ? { background: `${URGENT_COLOR}2e`, borderColor: URGENT_COLOR, color: URGENT_COLOR } : undefined}
            title={marked
              ? 'Marked urgent: first in its lane column and in the attention rail. Click to clear.'
              : 'Put this card first in its lane column and in the attention rail'}
            onClick={() => onChange(marked ? clearCardUrgent(board, nodeId) : setCardPriority(board, nodeId, 'urgent'))}
          >
            {marked ? 'Urgent · clear' : 'Mark urgent'}
          </button>
          {!marked && task?.urgent === true && (
            <span className="kanban-meta__hint">Already first: the Work Board has this task as urgent now.</span>
          )}
        </div>
      </div>
    </div>
  )
}
