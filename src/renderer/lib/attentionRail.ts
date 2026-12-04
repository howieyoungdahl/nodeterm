import type { ExternalTask, LaneStatus, LaneStatusRow } from '@shared/external-task-board'
import type { AgentNodeStatus } from '../state/agentStatus'
import { taskDisplayTitle } from '../state/externalTaskBoard'
import { laneCardSummary } from './laneBoardColumns'
import { isNodeUnread, parseIsoMs } from './unseenStatus'

export const WARM_UNSEEN_AGE_MS = 15 * 60_000

export interface AttentionNodeInput {
  id: string
  title: string
  titleAuto?: boolean
}

export interface AttentionItem {
  nodeId: string
  title: string
  group: 'needs-you' | 'unread'
  preview?: string
  eventAt?: number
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
  const eventMs = status?.lastEventAt ?? status?.stateAt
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

function sortNewestFirst(items: AttentionItem[]): AttentionItem[] {
  return items.sort((a, b) => {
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
  tasks?: ReadonlyMap<string, ExternalTask>
): AttentionGroups {
  const laneRows = new Map(laneStatus?.rows.map((row) => [row.node, row]))
  const collectedAt = laneStatus?.collected_at
  const needsYou: AttentionItem[] = []
  const unread: AttentionItem[] = []

  for (const node of nodes) {
    const status = statusById[node.id]
    const row = laneRows.get(node.id)
    const title = taskDisplayTitle(node.title, node.titleAuto, tasks?.get(node.id)) || 'Terminal'
    const isWorking = status?.state === 'working'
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
        eventAt: itemTimestamp(status, row)
      })
      continue
    }

    if (isNodeUnread(status, row, collectedAt, lastSeenById[node.id])) {
      unread.push({
        nodeId: node.id,
        title,
        group: 'unread',
        preview: unreadPreview(status, row),
        eventAt: itemTimestamp(status, row)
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
