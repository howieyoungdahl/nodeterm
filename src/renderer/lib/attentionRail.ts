import type { ExternalTask, LaneStatus, LaneStatusRow } from '@shared/external-task-board'
import type { AgentNodeStatus } from '../state/agentStatus'
import { taskDisplayTitle } from '../state/externalTaskBoard'
import { laneCardSummary } from './laneBoardColumns'
import { isLaneUrgent } from './laneUrgency'
import { classifyLaneOrigin, matchesLaneOrigin, type LaneOriginFilter } from './laneOrigin'
import { isNodeUnread, parseIsoMs } from './unseenStatus'

export const WARM_UNSEEN_AGE_MS = 15 * 60_000

export interface AttentionNodeInput {
  id: string
  title: string
  titleAuto?: boolean
  agentCreated?: boolean
  parentNodeId?: string
}

export interface AttentionItem {
  nodeId: string
  title: string
  group: 'needs-you' | 'unread'
  preview?: string
  eventAt?: number
  /** True when the lane's task is urgent now. Urgent items lead their group. */
  urgent?: boolean
  /** True when an unread item was read/clicked and is being held in place until Re-sort. */
  heldRead?: boolean
}

export interface AttentionGroups {
  needsYou: AttentionItem[]
  unread: AttentionItem[]
  orderedIds: string[]
}

function firstLine(text: string | undefined): string | undefined {
  if (!text) return undefined
  const line = text.split('\n').find((part) => part.trim().length > 0)?.trim()
  return line || undefined
}

function itemTimestamp(status: AgentNodeStatus | undefined, row: LaneStatusRow | undefined): number | undefined {
  const turnMs = parseIsoMs(row?.turn_ended_at)
  const agyMs = status?.antigravity?.active ? status.antigravity.turnUpdatedAt : undefined
  const eventMs = agyMs ?? status?.lastEventAt ?? status?.stateAt
  if (turnMs !== undefined && eventMs !== undefined) return Math.max(turnMs, eventMs)
  return turnMs ?? eventMs
}

function needsYouPreview(status: AgentNodeStatus | undefined, row: LaneStatusRow | undefined): string | undefined {
  const ask = row?.asks?.find((a) => a.via !== 'earlier')
  return (
    row?.waiting_on ||
    row?.note?.waiting_on ||
    ask?.question ||
    firstLine(status?.reason) ||
    laneCardSummary(row) ||
    (status?.askKind === 'question' ? 'Waiting for input' : 'Needs approval')
  )
}

function unreadPreview(status: AgentNodeStatus | undefined, row: LaneStatusRow | undefined): string | undefined {
  return (
    row?.reply_summary ||
    firstLine(status?.reason) ||
    laneCardSummary(row) ||
    firstLine(row?.reply_quote)
  )
}

/** Urgent first, then newest first. */
function sortNewestFirst(items: AttentionItem[]): AttentionItem[] {
  return items.sort((a, b) => {
    const urgentDiff = Number(b.urgent === true) - Number(a.urgent === true)
    if (urgentDiff !== 0) return urgentDiff
    const timeA = a.eventAt ?? -Infinity
    const timeB = b.eventAt ?? -Infinity
    if (timeA !== timeB) return timeB > timeA ? 1 : -1
    return 0
  })
}

export function buildAttentionGroups(
  nodes: readonly AttentionNodeInput[],
  statusById: Readonly<Record<string, AgentNodeStatus>>,
  lastSeenById: Readonly<Record<string, number>>,
  laneStatus?: LaneStatus,
  tasks?: ReadonlyMap<string, ExternalTask>,
  originFilter: LaneOriginFilter = 'all',
  lastUserInputById?: Readonly<Record<string, number>>,
  markedUrgent?: ReadonlySet<string>
): AttentionGroups {
  const laneRows = new Map(laneStatus?.rows.map((row) => [row.node, row]))
  const collectedAt = laneStatus?.collected_at
  const needsYou: AttentionItem[] = []
  const unread: AttentionItem[] = []

  for (const node of nodes) {
    const status = statusById[node.id]
    const row = laneRows.get(node.id)
    if (originFilter !== 'all') {
      const origin = classifyLaneOrigin(node, row, lastUserInputById?.[node.id])
      if (!matchesLaneOrigin(origin, originFilter)) continue
    }
    const title = taskDisplayTitle(node.title, node.titleAuto, tasks?.get(node.id)) || 'Terminal'
    const urgent = markedUrgent?.has(node.id) || isLaneUrgent(tasks?.get(node.id), row) || undefined
    const isWorking =
      status?.state === 'working' ||
      (status?.antigravity?.active && status.antigravity.turn === 'working')
    const isNeedsYou =
      status?.state === 'blocked' ||
      status?.state === 'waiting' ||
      (!isWorking && row?.state === 'waiting' && row.needs_person === true)

    if (isNeedsYou) {
      needsYou.push({
        nodeId: node.id,
        title,
        group: 'needs-you',
        preview: needsYouPreview(status, row),
        eventAt: itemTimestamp(status, row),
        urgent
      })
      continue
    }

    if (isNodeUnread(status, row, collectedAt, lastSeenById[node.id])) {
      unread.push({
        nodeId: node.id,
        title,
        group: 'unread',
        preview: unreadPreview(status, row),
        eventAt: itemTimestamp(status, row),
        urgent
      })
    }
  }

  sortNewestFirst(needsYou)
  sortNewestFirst(unread)

  return {
    needsYou,
    unread,
    orderedIds: [...needsYou.map((i) => i.nodeId), ...unread.map((i) => i.nodeId)]
  }
}

export interface StabilizedAttentionUnread {
  items: AttentionItem[]
  nextPinned: AttentionItem[]
  heldReadCount: number
}

/**
 * Keeps previously shown `Unread replies` items in the same slot after they are clicked/read so
 * clicking one never makes the rail jump out from under the pointer. Items that start working,
 * escalate to `Needs you`, or leave the canvas exit immediately; clicking Re-sort passes an empty
 * `prevPinned` list to sweep read rows and re-sort by unread/newest.
 */
export function stabilizeAttentionUnread(
  liveUnread: readonly AttentionItem[],
  prevPinned: readonly AttentionItem[],
  needsYouIds: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, AttentionNodeInput>,
  statusById: Readonly<Record<string, AgentNodeStatus>>,
  laneRows: ReadonlyMap<string, LaneStatusRow>,
  /** Whether a lane is urgent now. A read reply held in place shows its lane's current urgency. */
  isUrgentNow?: (nodeId: string) => boolean
): StabilizedAttentionUnread {
  if (prevPinned.length === 0) {
    return {
      items: [...liveUnread],
      nextPinned: [...liveUnread],
      heldReadCount: 0
    }
  }
  const liveById = new Map(liveUnread.map((item) => [item.nodeId, item]))
  const kept: AttentionItem[] = []
  const keptIds = new Set<string>()
  let heldReadCount = 0

  for (const prev of prevPinned) {
    if (!nodeById.has(prev.nodeId) || needsYouIds.has(prev.nodeId)) continue
    const st = statusById[prev.nodeId]
    const row = laneRows.get(prev.nodeId)
    const isWorking =
      st?.state === 'working' ||
      (st?.antigravity?.active && st.antigravity.turn === 'working') ||
      row?.state === 'working'
    if (isWorking) continue
    const live = liveById.get(prev.nodeId)
    // Its urgency changed where it sat: it is placed afresh below, with the arrivals.
    if (live && Boolean(live.urgent) !== Boolean(prev.urgent)) continue
    if (live) {
      kept.push(live)
      keptIds.add(live.nodeId)
    } else {
      kept.push({
        ...prev,
        title: prev.title,
        preview: unreadPreview(st, row) ?? prev.preview,
        eventAt: itemTimestamp(st, row) ?? prev.eventAt,
        urgent: isUrgentNow ? isUrgentNow(prev.nodeId) || undefined : prev.urgent,
        heldRead: true
      })
      keptIds.add(prev.nodeId)
      heldReadCount += 1
    }
  }

  // A reply placed afresh joins below the ones held in place, unless its lane is urgent: an urgent
  // one goes above everything held. Only that reply moves; nothing held is released.
  const arrivals = liveUnread.filter((live) => !keptIds.has(live.nodeId))
  const items = [...arrivals.filter((live) => live.urgent), ...kept, ...arrivals.filter((live) => !live.urgent)]

  return {
    items,
    nextPinned: items,
    heldReadCount
  }
}

/**
 * Pick the next node id to focus when cycling through attention items (Alt+N).
 * Always advances past `currentNodeId` and wraps around to index 0.
 */
export function nextAttentionNodeId(
  orderedIds: readonly string[],
  currentNodeId: string | null | undefined
): string | null {
  if (orderedIds.length === 0) return null
  if (!currentNodeId) return orderedIds[0]
  const index = orderedIds.indexOf(currentNodeId)
  if (index < 0) return orderedIds[0]
  return orderedIds[(index + 1) % orderedIds.length]
}

export function formatCompactAge(eventAt: number | undefined, now: number): string | undefined {
  if (eventAt === undefined || !Number.isFinite(eventAt)) return undefined
  const delta = Math.max(0, now - eventAt)
  if (delta < 60_000) return '<1m'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h`
  return `${Math.floor(delta / 86_400_000)}d`
}

export function isWarmUnseenAge(eventAt: number | undefined, now: number): boolean {
  if (eventAt === undefined || !Number.isFinite(eventAt)) return false
  return now - eventAt > WARM_UNSEEN_AGE_MS
}
