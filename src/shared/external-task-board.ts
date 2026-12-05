export interface ExternalTask {
  nodeId: string
  task: string
  displayName?: string | null
  taskTitle?: string | null
  manual?: boolean
  workflow: string | null
  stage: string
  urgency: string | null
  urgent?: boolean
  reason: string | null
  priority: string | null
}

export interface ExternalTaskColumns {
  workflows: string[]
  stages: string[]
}

export interface LaneStatusRow {
  node: string
  state: 'working' | 'waiting' | 'parked' | 'done' | 'idle'
  model?: string
  area?: string
  /** The recorder's verdict that this lane's task is urgent now. Urgent lanes sort first everywhere. */
  urgent?: boolean
  next?: string
  parentNodeId?: string
  /** The recorder's own verdict that this lane waits on a person. Absent in older files. */
  needs_person?: boolean
  /** True when the lane recorder shows this card was opened by another lane or card. */
  agent_opened?: boolean
  /** True when the lane recorder proved the latest turn's prompt was typed by a person. */
  person_prompt?: boolean
  unseen?: boolean
  unseen_pinned?: boolean
  seen_at?: string
  reply_summary?: string
  reply_quote?: string
  turn_ended_at?: string
  reason?: string
  waiting_on?: string
  asks?: { key?: string; owner?: string; question?: string; via?: string }[]
  note?: { state?: string; waiting_on?: string; outcome?: string } | null
  turn?: { text?: { head?: string } } | null
}

export interface LaneStatus {
  collected_at: string
  rows: LaneStatusRow[]
}

export interface ExternalTaskBoard {
  url?: string
  homeUrl?: string
  available: boolean
  cards: ExternalTask[]
  columns?: ExternalTaskColumns
  linkPage?: string
  backgroundNodeIds?: string[]
  featuredSession?: { label: string; nodeId: string | null }
  laneStatusConfigured?: true
  laneStatus?: LaneStatus
}
