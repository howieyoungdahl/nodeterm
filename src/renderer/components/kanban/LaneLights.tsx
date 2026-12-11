import { useMemo, useRef, useState } from 'react'
import type { ExternalTask, LaneStatusRow } from '@shared/external-task-board'
import { LANE_COLUMNS, laneCardSummary, LIVE_LANE_SUMMARY, PLAIN_TERMINAL_SUMMARY, type LaneColumnId } from '../../lib/laneBoardColumns'
import { taskDisplayTitle } from '../../state/externalTaskBoard'
import type { KanbanSession } from './KanbanView'

const DISTRICT_WIDTH = 370
const DISTRICT_GAP = 28
const MAP_PADDING = 28
const LIGHT_HEIGHT = 58
const DISTRICT_HEADER = 54

interface Light {
  session: KanbanSession
  state: LaneColumnId
  status: string
}

interface LaneLightsProps {
  columns: { id: LaneColumnId; title: string; cards: KanbanSession[] }[]
  rows: ReadonlyMap<string, LaneStatusRow>
  models: ReadonlyMap<string, string>
  tasks: ReadonlyMap<string, ExternalTask>
  onOpenTerminal: (id: string) => void
  onOpenCanvas: (id: string) => void
}

export function LaneLights({ columns, rows, models, tasks, onOpenTerminal, onOpenCanvas }: LaneLightsProps) {
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const [isPanning, setIsPanning] = useState(false)
  const [selectedId, setSelectedId] = useState<string>()
  const [zoom, setZoom] = useState(1)
  const layout = useMemo(() => {
    const areas = new Map<string, Light[]>()
    for (const column of columns) {
      for (const session of column.cards) {
        const area = rows.get(session.id)?.area?.trim() || (column.id === 'terminals' ? 'Terminals' : 'No work area')
        const lights = areas.get(area) ?? []
        lights.push({ session, state: column.id, status: column.title })
        areas.set(area, lights)
      }
    }
    const points = new Map<string, { x: number; y: number; light: Light }>()
    const districts = [...areas].sort(([a], [b]) => a.localeCompare(b))
    const across = Math.min(3, Math.max(districts.length, 1))
    let y = MAP_PADDING
    const groups = []
    for (let start = 0; start < districts.length; start += across) {
      let height = 0
      for (const [column, [area, lights]] of districts.slice(start, start + across).entries()) {
        const x = MAP_PADDING + column * (DISTRICT_WIDTH + DISTRICT_GAP)
        lights.forEach((light, index) => points.set(light.session.id, {
          x: x + 28 + index % 2 * 172,
          y: y + DISTRICT_HEADER + Math.floor(index / 2) * LIGHT_HEIGHT + LIGHT_HEIGHT / 2,
          light
        }))
        const groupHeight = DISTRICT_HEADER + Math.ceil(lights.length / 2) * LIGHT_HEIGHT + 12
        height = Math.max(height, groupHeight)
        groups.push({ area, lights, x, y, height: groupHeight })
      }
      y += height + DISTRICT_GAP
    }
    return { groups, points, width: across * (DISTRICT_WIDTH + DISTRICT_GAP) + MAP_PADDING, height: y }
  }, [columns, rows])

  const selected = selectedId ? layout.points.get(selectedId)?.light : undefined
  const parentOf = (session: KanbanSession) => rows.get(session.id)?.parentNodeId ?? session.parentNodeId
  const connections = selected ? [...layout.points.values()].flatMap(({ light }) => {
    const id = light.session.id
    const parent = parentOf(light.session)
    if (!parent || parent === id || (id !== selectedId && parent !== selectedId)) return []
    const from = layout.points.get(parent)
    const to = layout.points.get(id)
    return from && to ? [{ id, from, to }] : []
  }) : []
  const row = selectedId ? rows.get(selectedId) : undefined
  const titleFor = (session: KanbanSession) => taskDisplayTitle(session.title, session.titleAuto, tasks.get(session.id))
  const summary = row
    ? laneCardSummary(row)
    : selected?.state === 'terminals'
      ? PLAIN_TERMINAL_SUMMARY
      : LIVE_LANE_SUMMARY
  const selectionModel = selectedId ? models.get(selectedId) : undefined

  function changeZoom(next: number) {
    setZoom(Math.min(1.75, Math.max(0.65, next)))
  }

  return (
    <section className="lane-lights" aria-label="Lane lights">
      <div className="lane-lights__bar">
        <div className="lane-lights__legend" aria-label="Lane statuses">
          {LANE_COLUMNS.map(column => (
            <span key={column.id}><i className={`lane-light lane-light--${column.id}`} aria-hidden />{column.title}</span>
          ))}
        </div>
        <div className="lane-lights__zoom" role="group" aria-label="Map zoom">
          <button type="button" aria-label="Zoom out" disabled={zoom <= 0.65} onClick={() => changeZoom(zoom - 0.2)}>−</button>
          <button type="button" aria-label="Reset zoom" onClick={() => changeZoom(1)}>{Math.round(zoom * 100)}%</button>
          <button type="button" aria-label="Zoom in" disabled={zoom >= 1.75} onClick={() => changeZoom(zoom + 0.2)}>+</button>
        </div>
      </div>
      <div className="lane-lights__body">
        <div className={`lane-lights__viewport${isPanning ? ' is-panning' : ''}`}
          tabIndex={0} role="region" aria-label="Scrollable lane map"
          onPointerDown={event => {
            if (event.pointerType !== 'mouse' || event.button !== 0 || (event.target as Element).closest('button') ||
                event.target === event.currentTarget) return
            const area = event.currentTarget
            drag.current = { x: event.clientX, y: event.clientY, left: area.scrollLeft, top: area.scrollTop }
            area.setPointerCapture(event.pointerId)
            setIsPanning(true)
          }}
          onPointerMove={event => {
            const start = drag.current
            if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return
            event.currentTarget.scrollTo(start.left + start.x - event.clientX, start.top + start.y - event.clientY)
          }}
          onLostPointerCapture={() => {
            drag.current = null
            setIsPanning(false)
          }}>
          {layout.groups.length === 0 ? (
            <p className="lane-lights__empty" role="status">No lanes match the current filters.</p>
          ) : (
            <div className="lane-lights__world" style={{ width: layout.width * zoom, height: layout.height * zoom }}>
              <div className="lane-lights__world-content" style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}>
                {layout.groups.map(({ area, lights, x, y, height }) => (
                  <section className="lane-lights__district" aria-label={area} key={area}
                    style={{ left: x, top: y, width: DISTRICT_WIDTH, height }}>
                    <h2>{area} <small>{lights.length}</small></h2>
                    <div className="lane-lights__nodes">
                      {lights.map(({ session, state, status }) => (
                        <button type="button" className="lane-lights__node" key={session.id}
                          aria-label={`${titleFor(session)}, ${status}`} title={titleFor(session)}
                          aria-pressed={selected?.session.id === session.id}
                          onClick={() => setSelectedId(session.id)}>
                          <i className={`lane-light lane-light--${state}`} aria-hidden />
                          <span>{titleFor(session)}</span>
                        </button>
                      ))}
                    </div>
                  </section>
                ))}
                {connections.map(({ id, from, to }) => (
                  <div className="lane-lights__edge" key={id} aria-hidden style={{
                    left: from.x, top: from.y, width: Math.hypot(to.x - from.x, to.y - from.y),
                    transform: `rotate(${Math.atan2(to.y - from.y, to.x - from.x)}rad)`
                  }} />
                ))}
              </div>
            </div>
          )}
        </div>
        {selected && (
          <aside className="lane-lights__detail" aria-label="Selected lane">
            <button type="button" className="lane-lights__close" aria-label="Close lane details" onClick={() => setSelectedId(undefined)}>×</button>
            <div className="lane-lights__state"><i className={`lane-light lane-light--${selected.state}`} aria-hidden />{selected.status}</div>
            <h2>{titleFor(selected.session)}</h2>
            {selectionModel && <p className="lane-lights__model">{selectionModel}</p>}
            {summary && <p>{summary}</p>}
            {row?.next && <dl><dt>Next step</dt><dd>{row.next}</dd></dl>}
            <div className="lane-lights__actions">
              <button type="button" onClick={() => onOpenTerminal(selected.session.id)}>Open terminal</button>
              <button type="button" onClick={() => onOpenCanvas(selected.session.id)}>Show on canvas</button>
            </div>
          </aside>
        )}
      </div>
    </section>
  )
}
