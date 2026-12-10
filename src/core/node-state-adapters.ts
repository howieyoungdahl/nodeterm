// Unified OS + disk provider adapters for Canonical NodeState (v2).
//
// Discovers the OUTERMOST interactive agent CLI beneath each tmux pane PID (traversing wrapper
// shells like `bash -ic` while ignoring nested helpers such as `claude -p` or `codex exec`).
// Transcript parsers run incrementally over appended JSONL bytes with allowlisted event types so
// trailing resume/recap metadata cannot alter `turn.id`, `turn.state`, or `turn.endedAt`.

import { open, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  EMPTY_TURN,
  type CanonicalProvider,
  type CanonicalSessionState,
  type CanonicalTurnEndReason,
  type CanonicalTurnInitiator,
  type CanonicalTurnState,
  type PaneObservation,
  type ProcessIncarnation
} from '../shared/canonical-node-state'
import type { ObservedClaudeAccount } from '../shared/types'
import {
  conversationForPane,
  pruneAntigravityCache,
  readConversationDetailed,
  readDirectChildren
} from './antigravity-session'
import { claudeAccountsSnapshot, claudeConfigDirFor } from './claude-config-dir'
import { codexContextParse } from './codex-session'
import { parseLatestUsage } from './context-tail'
import { staticWindowFor } from './model-window'

const INITIAL_TAIL_BYTES = 256 * 1024
const MAX_TAIL_BYTES = 8 * 1024 * 1024
const PREVIEW_MAX = 240
const REASON_MAX = 200
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LINUX_CLK_TCK = 100
const RATE_LIMIT_RE = /rate[- ]limit|usage[- ]limit|quota reached|resource_exhausted|\b429\b|hit your limit/i
const INTERRUPT_TEXT_RE = /^\[Request interrupted by user/i
const CLAUDE_END_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'refusal'])
const CLAUDE_SYSTEM_SUBTYPES = new Set(['turn_duration', 'stop_hook_summary'])
const KNOWN_CLI_BASENAMES: Readonly<Record<string, CanonicalProvider>> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
  gemini: 'gemini',
  copilot: 'copilot',
  grok: 'grok'
}

export interface LocalPaneDescriptor {
  nodeId: string
  dead: boolean
  panePid: number
  command: string
}

export interface OutermostAgentProcess {
  provider: CanonicalProvider
  incarnation: ProcessIncarnation
  configDir?: string
  startedAt?: number
  resumeSessionId?: string
}

export interface ParsedTranscriptResult {
  turn: CanonicalTurnState
  model?: string
  usedTokens?: number
  windowTokens?: number
  title?: string
  hasTurnAnchor: boolean
}

function clipText(raw: string, max = PREVIEW_MAX): string | undefined {
  const one = raw.replace(/\s+/g, ' ').trim()
  if (!one) return undefined
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw !== 'string' || !raw) return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : undefined
}

export function encodeClaudeProjectSlug(cwd: string): string {
  return resolve(cwd).replace(/[^a-zA-Z0-9-]/g, '-')
}

/** Extract field 22 (`starttime` in clock ticks since boot) safely past any `)` inside `comm`. */
export function parseProcStatStartTicks(statContent: string): string | null {
  const close = statContent.lastIndexOf(')')
  if (close < 0) return null
  const ticks = statContent.slice(close + 1).trim().split(/\s+/)[19]
  return ticks && /^\d+$/.test(ticks) ? ticks : null
}

/** Classify a process's `comm` + `argv` into a canonical agent CLI provider, excluding daemons. */
export function classifyAgentCommand(comm: string, argv: readonly string[]): CanonicalProvider | null {
  for (const name of [comm.trim(), argv[0] ? basename(argv[0]) : '']) {
    const provider = KNOWN_CLI_BASENAMES[name]
    if (!provider) continue
    if (provider === 'codex' && argv.slice(1).includes('app-server')) return null
    return provider
  }
  return null
}

/** Parse `--resume <uuid>` (or Codex `resume <uuid>`) from argv for pre-bind resume continuity. */
export function extractResumeSessionId(argv: readonly string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if ((arg === '--resume' || arg === '-r' || arg === 'resume') && argv[i + 1] && UUID_RE.test(argv[i + 1])) {
      return argv[i + 1]
    }
    if (arg.startsWith('--resume=')) {
      const value = arg.slice('--resume='.length)
      if (UUID_RE.test(value)) return value
    }
  }
  return undefined
}

let cachedBootTimeSec: number | null | undefined
async function readBootTimeSec(): Promise<number | null> {
  if (cachedBootTimeSec !== undefined) return cachedBootTimeSec
  try {
    const match = /^btime\s+(\d+)$/m.exec(await readFile('/proc/stat', 'utf8'))
    cachedBootTimeSec = match ? Number(match[1]) : null
  } catch {
    cachedBootTimeSec = null
  }
  return cachedBootTimeSec
}

async function readEnvVar(pid: number, key: string): Promise<string | undefined> {
  try {
    const prefix = `${key}=`
    for (const entry of (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0')) {
      if (entry.startsWith(prefix)) return entry.slice(prefix.length).trim() || undefined
    }
  } catch { /* exited or unreadable */ }
  return undefined
}

/** Breadth-first scan from `panePid` stopping at the outermost matching agent CLI incarnation. */
export async function findOutermostAgent(panePid: number, limit = 64): Promise<OutermostAgentProcess | null> {
  if (!Number.isSafeInteger(panePid) || panePid <= 1) return null
  const visited = new Set<number>()
  const queue = [panePid]
  while (queue.length > 0 && visited.size < limit) {
    const pid = queue.shift()!
    if (visited.has(pid)) continue
    visited.add(pid)
    const [commRaw, cmdlineRaw, statRaw] = await Promise.all([
      readFile(`/proc/${pid}/comm`, 'utf8').catch(() => ''),
      readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => ''),
      readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')
    ])
    const argv = cmdlineRaw ? cmdlineRaw.split('\0').filter(Boolean) : []
    const provider = classifyAgentCommand(commRaw, argv)
    if (provider) {
      const startTicks = parseProcStatStartTicks(statRaw)
      if (!startTicks) return null
      const btime = await readBootTimeSec()
      const startedAt = btime !== null ? Math.round((btime + Number(startTicks) / LINUX_CLK_TCK) * 1000) : undefined
      const envDir =
        provider === 'claude'
          ? (await readEnvVar(pid, 'CLAUDE_CONFIG_DIR')) ?? join(homedir(), '.claude')
          : provider === 'codex'
            ? await readEnvVar(pid, 'CODEX_HOME')
            : undefined
      const resumeSessionId = extractResumeSessionId(argv)
      return {
        provider,
        incarnation: { pid, startTicks },
        ...(envDir ? { configDir: resolve(envDir) } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(resumeSessionId ? { resumeSessionId } : {})
      }
    }
    for (const child of await readDirectChildren(pid)) {
      if (!visited.has(child)) queue.push(child)
    }
  }
  return null
}

function claudeAccountFromConfigDir(configDir: string, defaultHome = homedir()): ObservedClaudeAccount {
  const normalized = resolve(configDir)
  if (normalized === resolve(join(defaultHome, '.claude'))) {
    return { configDir: normalized, accountId: null, known: true }
  }
  for (const account of claudeAccountsSnapshot()) {
    if (account.host || account.pending) continue
    try {
      if (resolve(claudeConfigDirFor(account.id)) === normalized) {
        return { configDir: normalized, accountId: account.id, known: true }
      }
    } catch { /* skip malformed account row */ }
  }
  return { configDir: normalized, accountId: null, known: false }
}

interface ContentBlock {
  type?: string
  id?: string
  name?: string
  text?: string
  tool_use_id?: string
  input?: Record<string, unknown>
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as ContentBlock[])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
    .map((b) => b.text!)
    .join('\n')
}

function extractQuestionPrompt(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined
  if (Array.isArray(input.questions)) {
    const first = input.questions[0] as { question?: unknown; header?: unknown } | undefined
    if (typeof first?.question === 'string') return clipText(first.question, REASON_MAX)
    if (typeof first?.header === 'string') return clipText(first.header, REASON_MAX)
  }
  return typeof input.question === 'string' ? clipText(input.question, REASON_MAX) : undefined
}

interface TranscriptAcc {
  sessionId: string
  lineIndex: number
  model?: string
  usedTokens?: number
  windowTokens?: number
  title?: string
  turnId?: string
  turnState: CanonicalTurnState['state']
  endReason?: CanonicalTurnEndReason
  reason?: string
  startedAt?: number
  updatedAt?: number
  endedAt?: number
  initiatedBy: CanonicalTurnInitiator
  lastReplyPreview?: string
  pendingQuestionId?: string
  hasOpenToolUse: boolean
  awaitingUserInput: boolean
  hasTurnAnchor: boolean
}

const createAcc = (sessionId: string): TranscriptAcc => ({
  sessionId,
  lineIndex: 0,
  turnState: 'none',
  initiatedBy: 'unknown',
  hasOpenToolUse: false,
  awaitingUserInput: false,
  hasTurnAnchor: false
})

function finalizeAcc(acc: TranscriptAcc): ParsedTranscriptResult {
  const turn: CanonicalTurnState =
    acc.turnState === 'none'
      ? { ...EMPTY_TURN }
      : {
          ...(acc.turnId ? { id: acc.turnId } : {}),
          state: acc.turnState,
          ...(acc.turnState === 'needs_input' ? { inputKind: 'question' as const, inputSource: 'main' as const } : {}),
          ...(acc.reason ? { reason: acc.reason } : {}),
          ...(acc.endReason ? { endReason: acc.endReason } : {}),
          ...(acc.startedAt !== undefined ? { startedAt: acc.startedAt } : {}),
          ...(acc.updatedAt !== undefined ? { updatedAt: acc.updatedAt } : {}),
          ...(acc.endedAt !== undefined ? { endedAt: acc.endedAt } : {}),
          initiatedBy: acc.initiatedBy,
          ...(acc.lastReplyPreview ? { lastReplyPreview: acc.lastReplyPreview } : {})
        }
  return {
    turn,
    ...(acc.model ? { model: acc.model } : {}),
    ...(acc.usedTokens !== undefined ? { usedTokens: acc.usedTokens } : {}),
    ...(acc.windowTokens !== undefined ? { windowTokens: acc.windowTokens } : {}),
    ...(acc.title ? { title: acc.title } : {}),
    hasTurnAnchor: acc.hasTurnAnchor
  }
}

const CLAUDE_TYPE_HINT_RE = /"type"\s*:\s*"(?:user|assistant|system|custom-title|ai-title)"/

function feedClaudeLines(acc: TranscriptAcc, lines: string[]): void {
  const usage = parseLatestUsage(lines)
  if (usage) {
    if (usage.model) {
      acc.model = usage.model
      acc.windowTokens = staticWindowFor(usage.model)
    }
    acc.usedTokens = usage.used
  }
  for (const line of lines) {
    const i = acc.lineIndex++
    const raw = line.trim()
    if (!raw || raw[0] !== '{' || !CLAUDE_TYPE_HINT_RE.test(raw)) continue
    let obj: Record<string, unknown>
    try { obj = JSON.parse(raw) as Record<string, unknown> } catch { continue }
    if (obj.isSidechain === true) continue
    const type = obj.type
    if (type === 'custom-title' || type === 'ai-title') {
      const candidate = obj.customTitle ?? obj.aiTitle ?? obj.title
      if (typeof candidate === 'string' && candidate.trim()) acc.title = candidate.trim()
      continue
    }
    const ts = parseTimestampMs(obj.timestamp)
    if (type === 'user') {
      if (obj.isMeta === true || obj.isCompactSummary === true || obj.isVisibleInTranscriptOnly === true) continue
      const content = (obj.message as { content?: unknown } | undefined)?.content
      const blocks = Array.isArray(content) ? (content as ContentBlock[]) : []
      if (blocks.length > 0 && blocks.every((b) => b?.type === 'tool_result')) {
        if (acc.pendingQuestionId && blocks.some((b) => b.tool_use_id === acc.pendingQuestionId)) {
          acc.pendingQuestionId = undefined
          if (acc.turnState === 'needs_input') acc.turnState = 'working'
        }
        acc.hasOpenToolUse = false
        if (ts !== undefined && acc.turnState !== 'ended') acc.updatedAt = ts
        continue
      }
      const plain = extractText(content).trim()
      if (INTERRUPT_TEXT_RE.test(plain)) {
        if (acc.turnId) {
          acc.turnState = 'ended'
          acc.endReason = 'interrupted'
          acc.pendingQuestionId = undefined
          acc.hasOpenToolUse = false
          acc.endedAt = ts ?? acc.updatedAt ?? acc.startedAt
          acc.updatedAt = acc.endedAt
        }
        continue
      }
      if ((!plain && blocks.length === 0) || plain.startsWith('<local-command-stdout>') || plain.startsWith('<command-name>/exit</command-name>')) {
        continue
      }
      const anchor = (typeof obj.uuid === 'string' && obj.uuid) || (typeof obj.timestamp === 'string' && obj.timestamp) || `line-${i}`
      acc.turnId = `${acc.sessionId}:${anchor}`
      acc.hasTurnAnchor = true
      acc.turnState = 'working'
      acc.endReason = undefined
      acc.reason = undefined
      acc.pendingQuestionId = undefined
      acc.hasOpenToolUse = false
      acc.startedAt = ts
      acc.updatedAt = ts
      acc.endedAt = undefined
      acc.lastReplyPreview = undefined
      acc.initiatedBy = plain.startsWith('<task-notification>') ? 'agent' : 'unknown'
    } else if (type === 'assistant') {
      const msg = obj.message as { content?: unknown; stop_reason?: unknown } | undefined
      const blocks = Array.isArray(msg?.content) ? (msg.content as ContentBlock[]) : []
      const stopReason = typeof msg?.stop_reason === 'string' ? msg.stop_reason : undefined
      const plain = extractText(msg?.content)
      if (!acc.turnId) {
        const anchor = (typeof obj.uuid === 'string' && obj.uuid) || (typeof obj.timestamp === 'string' && obj.timestamp) || `asst-${i}`
        acc.turnId = `${acc.sessionId}:${anchor}`
        acc.startedAt = ts
      }
      if (ts !== undefined) acc.updatedAt = ts
      const preview = clipText(plain)
      if (preview) acc.lastReplyPreview = preview
      const askBlock = blocks.find((b) => b?.type === 'tool_use' && b.name === 'AskUserQuestion')
      if (obj.isApiErrorMessage === true) {
        acc.turnState = 'ended'
        acc.endReason = RATE_LIMIT_RE.test(plain) ? 'limit' : 'error'
        acc.reason = clipText(plain, REASON_MAX)
        acc.pendingQuestionId = undefined
        acc.hasOpenToolUse = false
        acc.endedAt = ts ?? acc.updatedAt
      } else if (askBlock && typeof askBlock.id === 'string') {
        acc.turnState = 'needs_input'
        acc.pendingQuestionId = askBlock.id
        acc.reason = extractQuestionPrompt(askBlock.input)
        acc.hasOpenToolUse = true
        acc.endedAt = undefined
      } else if (stopReason === 'tool_use' || blocks.some((b) => b?.type === 'tool_use')) {
        if (!acc.pendingQuestionId) acc.turnState = 'working'
        acc.hasOpenToolUse = true
        acc.endedAt = undefined
      } else if (stopReason && CLAUDE_END_STOP_REASONS.has(stopReason)) {
        acc.turnState = 'ended'
        acc.endReason = 'normal'
        acc.pendingQuestionId = undefined
        acc.hasOpenToolUse = false
        acc.endedAt = ts ?? acc.updatedAt
      }
    } else if (type === 'system') {
      const subtype = typeof obj.subtype === 'string' ? obj.subtype : ''
      if (!CLAUDE_SYSTEM_SUBTYPES.has(subtype)) continue
      if (acc.turnId && acc.turnState === 'working' && !acc.pendingQuestionId && !acc.hasOpenToolUse) {
        acc.turnState = 'ended'
        acc.endReason ??= 'normal'
        acc.endedAt ??= ts ?? acc.updatedAt
        acc.updatedAt = acc.endedAt
      } else if (acc.turnId && acc.turnState === 'ended' && acc.endedAt === undefined && ts !== undefined) {
        acc.endedAt = ts
        acc.updatedAt = ts
      }
    }
  }
}

function feedCodexLines(acc: TranscriptAcc, lines: string[]): void {
  const ctx = codexContextParse(lines)
  if (ctx) {
    if (ctx.model) acc.model = ctx.model
    if (ctx.used !== undefined && ctx.used !== null) acc.usedTokens = ctx.used
    if (ctx.window !== undefined && ctx.window !== null) acc.windowTokens = ctx.window
  }
  for (const line of lines) {
    const i = acc.lineIndex++
    const raw = line.trim()
    if (!raw || raw[0] !== '{' || (!raw.includes('"event_msg"') && !raw.includes('"response_item"'))) continue
    let obj: { type?: string; timestamp?: unknown; payload?: Record<string, unknown> }
    try { obj = JSON.parse(raw) as typeof obj } catch { continue }
    const p = obj.payload
    if (!p || typeof p !== 'object') continue
    const ts = parseTimestampMs(obj.timestamp)
    const pt = typeof p.type === 'string' ? p.type : ''
    if (obj.type === 'event_msg') {
      if (pt === 'user_message' || pt === 'task_started') {
        const sameStarted =
          pt === 'user_message' &&
          acc.turnState === 'working' &&
          acc.startedAt !== undefined &&
          ts !== undefined &&
          Math.abs(ts - acc.startedAt) < 2_000 &&
          !acc.lastReplyPreview
        if (!sameStarted) {
          const anchor = (typeof p.turn_id === 'string' && p.turn_id) || (typeof obj.timestamp === 'string' && obj.timestamp) || `codex-${i}`
          acc.turnId = `${acc.sessionId}:${anchor}`
          acc.startedAt = ts
        }
        acc.hasTurnAnchor = true
        acc.turnState = 'working'
        acc.endReason = undefined
        acc.reason = undefined
        acc.awaitingUserInput = false
        acc.endedAt = undefined
        acc.lastReplyPreview = undefined
        if (ts !== undefined) acc.updatedAt = ts
      } else if (pt === 'request_user_input') {
        acc.awaitingUserInput = true
        acc.turnState = 'needs_input'
        acc.reason = extractQuestionPrompt(p) ?? (typeof p.message === 'string' ? clipText(p.message, REASON_MAX) : undefined)
        if (ts !== undefined) acc.updatedAt = ts
      } else if (pt === 'turn_aborted' || pt === 'interrupted') {
        if (acc.turnId) {
          acc.turnState = 'ended'
          acc.endReason = 'interrupted'
          acc.awaitingUserInput = false
          acc.endedAt = ts ?? acc.updatedAt ?? acc.startedAt
          acc.updatedAt = acc.endedAt
        }
      } else if (pt === 'error') {
        const msg = typeof p.message === 'string' ? p.message : ''
        if (!/retrying|attempt \d+/i.test(msg) && acc.turnId) {
          acc.turnState = 'ended'
          acc.endReason = RATE_LIMIT_RE.test(msg) ? 'limit' : 'error'
          acc.reason = clipText(msg, REASON_MAX)
          acc.awaitingUserInput = false
          acc.endedAt = ts ?? acc.updatedAt
          acc.updatedAt = acc.endedAt
        }
      } else if (pt === 'task_complete') {
        if (typeof p.last_agent_message === 'string') {
          const preview = clipText(p.last_agent_message)
          if (preview) acc.lastReplyPreview = preview
        }
        acc.turnId ??= `${acc.sessionId}:${typeof obj.timestamp === 'string' ? obj.timestamp : `done-${i}`}`
        if (acc.awaitingUserInput) {
          acc.turnState = 'needs_input'
          if (ts !== undefined) acc.updatedAt = ts
        } else {
          acc.turnState = 'ended'
          acc.endReason = 'normal'
          acc.endedAt = ts ?? acc.updatedAt
          acc.updatedAt = acc.endedAt
        }
      }
    } else if (obj.type === 'response_item') {
      if ((pt === 'function_call' || pt === 'custom_tool_call') && typeof p.name === 'string') {
        if (p.name === 'request_user_input') {
          acc.awaitingUserInput = true
          acc.turnState = 'needs_input'
          if (typeof p.arguments === 'string') {
            try { acc.reason = extractQuestionPrompt(JSON.parse(p.arguments) as Record<string, unknown>) } catch { /* partial args */ }
          }
        } else {
          acc.awaitingUserInput = false
          if (acc.turnId && acc.turnState !== 'ended') acc.turnState = 'working'
        }
        if (ts !== undefined) acc.updatedAt = ts
      } else if (pt === 'message' && p.role === 'assistant') {
        const content = Array.isArray(p.content) ? (p.content as Array<{ text?: unknown }>) : []
        const preview = clipText(content.map((c) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('\n'))
        if (preview) acc.lastReplyPreview = preview
        if (ts !== undefined && acc.turnState !== 'ended') acc.updatedAt = ts
      }
    }
  }
}

export function parseClaudeTranscript(text: string, sessionId: string): ParsedTranscriptResult {
  const acc = createAcc(sessionId)
  feedClaudeLines(acc, text.split('\n'))
  return finalizeAcc(acc)
}

export function parseCodexRollout(text: string, sessionId: string): ParsedTranscriptResult {
  const acc = createAcc(sessionId)
  feedCodexLines(acc, text.split('\n'))
  return finalizeAcc(acc)
}

async function readByteRange(filePath: string, start: number, end: number): Promise<{ buf: Buffer; shortRead: boolean }> {
  const length = Math.max(0, end - start)
  if (length === 0) return { buf: Buffer.alloc(0), shortRead: false }
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(length)
    let total = 0
    while (total < length) {
      const { bytesRead } = await handle.read(buf, total, length - total, start + total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    return { buf: buf.subarray(0, total), shortRead: total < length }
  } finally {
    await handle.close()
  }
}

interface IncrementalCacheEntry {
  ino: number
  sessionId: string
  fingerprint: string
  /** Byte offset immediately after the last newline committed into `committedAcc`. */
  committedOffset: number
  committedAcc: TranscriptAcc
  parsed: ParsedTranscriptResult
}

function advanceAccFromBuffer(
  committedAcc: TranscriptAcc,
  committedOffset: number,
  buf: Buffer,
  dropLeadingPartial: boolean,
  feed: (acc: TranscriptAcc, lines: string[]) => void
): { committedOffset: number; committedAcc: TranscriptAcc; parsed: ParsedTranscriptResult } {
  let sliceStart = 0
  if (dropLeadingPartial) {
    const firstNl = buf.indexOf(0x0a)
    if (firstNl < 0) return { committedOffset: committedOffset + buf.length, committedAcc, parsed: finalizeAcc(committedAcc) }
    sliceStart = firstNl + 1
  }
  const lastNl = buf.lastIndexOf(0x0a)
  const nextAcc = { ...committedAcc }
  let nextOffset = committedOffset + sliceStart
  if (lastNl >= sliceStart) {
    feed(nextAcc, buf.subarray(sliceStart, lastNl).toString('utf8').split('\n'))
    nextOffset = committedOffset + lastNl + 1
  }
  const tailStart = lastNl >= sliceStart ? lastNl + 1 : sliceStart
  if (tailStart < buf.length) {
    const viewAcc = { ...nextAcc }
    feed(viewAcc, [buf.subarray(tailStart).toString('utf8')])
    return { committedOffset: nextOffset, committedAcc: nextAcc, parsed: finalizeAcc(viewAcc) }
  }
  return { committedOffset: nextOffset, committedAcc: nextAcc, parsed: finalizeAcc(nextAcc) }
}

type AgentObsTail =
  | { logStatus: 'ok'; logFingerprint?: string; session: CanonicalSessionState; turn: CanonicalTurnState; background?: { shells: number } }
  | { logStatus: 'unbound' | 'unreadable'; session?: Partial<CanonicalSessionState> & { provider: CanonicalProvider; sessionId: string }; detail?: string }

function agentObs(agent: OutermostAgentProcess, tail: AgentObsTail, configDir = agent.configDir): PaneObservation {
  return {
    probeStatus: 'ok',
    pane: 'agent',
    provider: agent.provider,
    incarnation: agent.incarnation,
    ...(configDir ? { configDir } : {}),
    ...(agent.startedAt !== undefined ? { processStartedAt: agent.startedAt } : {}),
    ...(tail.logStatus === 'unbound' && agent.resumeSessionId ? { resumeSessionId: agent.resumeSessionId } : {}),
    ...tail
  }
}

export interface PaneObserverDeps {
  codexBindingFor(nodeId: string): { sessionId: string; transcriptPath: string } | undefined
  claudeTranscriptHintFor?(nodeId: string, sessionId: string): string | undefined
}

/** Stat- and byte-offset-cached incremental JSONL reader (exported for unit tests and profiling). */
export function createTranscriptTailReader(
  cache = new Map<string, IncrementalCacheEntry>()
) {
  return {
    cache,
    async read(
      filePath: string,
      sessionId: string,
      feed: (acc: TranscriptAcc, lines: string[]) => void
    ): Promise<{ kind: 'ok'; fingerprint: string; parsed: ParsedTranscriptResult } | { kind: 'missing' } | { kind: 'unreadable'; detail: string }> {
      let info
      try {
        info = await stat(filePath)
      } catch (err) {
        cache.delete(filePath)
        const code = (err as NodeJS.ErrnoException | null)?.code
        return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable', detail: `Could not stat transcript (${code ?? 'error'}).` }
      }
      if (!info.isFile()) {
        cache.delete(filePath)
        return { kind: 'unreadable', detail: 'Transcript path is not a regular file.' }
      }
      const fingerprint = `${info.ino}:${info.size}:${Math.round(info.mtimeMs)}`
      const hit = cache.get(filePath)
      if (hit && hit.sessionId === sessionId && hit.fingerprint === fingerprint) {
        return { kind: 'ok', fingerprint, parsed: hit.parsed }
      }
      try {
        if (hit && hit.sessionId === sessionId && hit.ino === info.ino && info.size >= hit.committedOffset) {
          const { buf: delta, shortRead } = await readByteRange(filePath, hit.committedOffset, info.size)
          const next = advanceAccFromBuffer(hit.committedAcc, hit.committedOffset, delta, false, feed)
          if (!shortRead) cache.set(filePath, { ino: info.ino, sessionId, fingerprint, ...next })
          return { kind: 'ok', fingerprint, parsed: next.parsed }
        }
        let cap = INITIAL_TAIL_BYTES
        while (true) {
          const start = Math.max(0, info.size - cap)
          const { buf, shortRead } = await readByteRange(filePath, start, info.size)
          const next = advanceAccFromBuffer(createAcc(sessionId), start, buf, start > 0, feed)
          if ((next.parsed.hasTurnAnchor && next.parsed.model) || info.size <= cap || cap >= MAX_TAIL_BYTES || shortRead) {
            if (!shortRead) cache.set(filePath, { ino: info.ino, sessionId, fingerprint, ...next })
            return { kind: 'ok', fingerprint, parsed: next.parsed }
          }
          cap = Math.min(MAX_TAIL_BYTES, cap * 4)
        }
      } catch (err) {
        cache.delete(filePath)
        const code = (err as NodeJS.ErrnoException | null)?.code
        return { kind: 'unreadable', detail: `Could not read transcript (${code ?? 'error'}).` }
      }
    }
  }
}

export { feedClaudeLines, feedCodexLines }

/** Stateful incremental byte-offset observer over local tmux panes. Read-only against provider files. */
export function createLocalPaneObserver(deps: PaneObserverDeps): {
  beginPass(): void
  endPass(): void
  observePane(pane: LocalPaneDescriptor): Promise<PaneObservation>
  pruneCache(activePaths: ReadonlySet<string>): void
} {
  const reader = createTranscriptTailReader()
  const cache = reader.cache
  let activeTranscripts: Set<string> | null = null
  let activeAgyPaths: Set<string> | null = null

  async function parseCached(filePath: string, sessionId: string, feed: (acc: TranscriptAcc, lines: string[]) => void) {
    const res = await reader.read(filePath, sessionId, feed)
    if (res.kind === 'ok') activeTranscripts?.add(filePath)
    return res
  }

  async function observeClaude(agent: OutermostAgentProcess, nodeId: string): Promise<PaneObservation> {
    const configDir = agent.configDir ?? resolve(join(homedir(), '.claude'))
    const account = claudeAccountFromConfigDir(configDir)
    let meta: { sessionId?: unknown; cwd?: unknown; procStart?: unknown }
    try {
      meta = JSON.parse(await readFile(join(configDir, 'sessions', `${agent.incarnation.pid}.json`), 'utf8')) as typeof meta
    } catch {
      return agentObs(agent, { logStatus: 'unbound' }, configDir)
    }
    const procStart =
      typeof meta.procStart === 'string' && meta.procStart.length > 0
        ? meta.procStart
        : typeof meta.procStart === 'number' && Number.isFinite(meta.procStart)
          ? String(meta.procStart)
          : undefined
    if (procStart !== undefined && procStart !== agent.incarnation.startTicks) {
      return agentObs(agent, { logStatus: 'unbound' }, configDir)
    }
    const sessionId = typeof meta.sessionId === 'string' && meta.sessionId ? meta.sessionId : null
    if (!sessionId) return agentObs(agent, { logStatus: 'unbound' }, configDir)
    const candidatePath =
      typeof meta.cwd === 'string' && meta.cwd
        ? join(configDir, 'projects', encodeClaudeProjectSlug(meta.cwd), `${sessionId}.jsonl`)
        : deps.claudeTranscriptHintFor?.(nodeId, sessionId)
    if (!candidatePath) {
      return agentObs(agent, { logStatus: 'unreadable', session: { provider: 'claude', sessionId, account }, detail: 'Claude session metadata lacks a working directory.' }, configDir)
    }
    const res = await parseCached(candidatePath, sessionId, feedClaudeLines)
    if (res.kind === 'missing') {
      return agentObs(agent, { logStatus: 'ok', session: { provider: 'claude', sessionId, account }, turn: { ...EMPTY_TURN } }, configDir)
    }
    if (res.kind === 'unreadable') {
      return agentObs(agent, { logStatus: 'unreadable', session: { provider: 'claude', sessionId, account }, detail: res.detail }, configDir)
    }
    const { turn, model, usedTokens, windowTokens, title } = res.parsed
    return agentObs(agent, { logStatus: 'ok', logFingerprint: res.fingerprint, session: { provider: 'claude', sessionId, account, model, usedTokens, windowTokens, title }, turn }, configDir)
  }

  async function observeCodex(agent: OutermostAgentProcess, nodeId: string): Promise<PaneObservation> {
    const binding = deps.codexBindingFor(nodeId)
    if (!binding) return agentObs(agent, { logStatus: 'unbound' })
    const res = await parseCached(binding.transcriptPath, binding.sessionId, feedCodexLines)
    if (res.kind !== 'ok') {
      return agentObs(agent, {
        logStatus: 'unreadable',
        session: { provider: 'codex', sessionId: binding.sessionId },
        detail: res.kind === 'unreadable' ? res.detail : 'Codex rollout file not found.'
      })
    }
    const { turn, model, usedTokens, windowTokens } = res.parsed
    return agentObs(agent, { logStatus: 'ok', logFingerprint: res.fingerprint, session: { provider: 'codex', sessionId: binding.sessionId, model, usedTokens, windowTokens }, turn })
  }

  async function observeAntigravity(agent: OutermostAgentProcess): Promise<PaneObservation> {
    const dbPath = await conversationForPane(agent.incarnation.pid)
    if (!dbPath) return agentObs(agent, { logStatus: 'unbound' })
    activeAgyPaths?.add(dbPath)
    const conversationId = basename(dbPath, '.db')
    const hasChild = (await readDirectChildren(agent.incarnation.pid)).length > 0
    const detail = await readConversationDetailed(dbPath, hasChild)
    if (!detail.readable) {
      return agentObs(agent, {
        logStatus: 'unreadable',
        session: { provider: 'antigravity', sessionId: conversationId },
        detail: 'Antigravity conversation database could not be read.'
      })
    }
    const id = detail.turnAnchorIdx !== undefined ? `${conversationId}:${detail.turnAnchorIdx}` : undefined
    const turn: CanonicalTurnState = !detail.turn
      ? { ...EMPTY_TURN }
      : detail.turn === 'working'
        ? { id, state: 'working', startedAt: detail.turnStartedAt, updatedAt: detail.turnUpdatedAt, initiatedBy: 'unknown' }
        : detail.turn === 'waiting'
          ? { id, state: 'needs_input', inputKind: 'question', inputSource: 'main', startedAt: detail.turnStartedAt, updatedAt: detail.turnUpdatedAt, initiatedBy: 'unknown' }
          : {
              id,
              state: 'ended',
              endReason: detail.endReason ?? (detail.turn === 'limit' ? 'limit' : 'normal'),
              resetsAt: detail.resetsAt,
              reason: detail.errorReason,
              startedAt: detail.turnStartedAt,
              updatedAt: detail.turnUpdatedAt,
              endedAt: detail.turnUpdatedAt,
              initiatedBy: 'unknown',
              lastReplyPreview: detail.lastReplyPreview
            }
    return agentObs(agent, {
      logStatus: 'ok',
      logFingerprint: detail.fingerprint,
      session: { provider: 'antigravity', sessionId: conversationId, model: detail.model, modelLabel: detail.modelLabel, usedTokens: detail.usedTokens, windowTokens: detail.windowTokens },
      turn,
      background: { shells: detail.backgroundShellCount }
    })
  }

  function pruneCache(activePaths: ReadonlySet<string>): void {
    for (const key of cache.keys()) if (!activePaths.has(key)) cache.delete(key)
  }

  return {
    beginPass() {
      activeTranscripts = new Set()
      activeAgyPaths = new Set()
    },
    endPass() {
      if (activeTranscripts) pruneCache(activeTranscripts)
      if (activeAgyPaths) pruneAntigravityCache(activeAgyPaths)
      activeTranscripts = null
      activeAgyPaths = null
    },
    async observePane(pane) {
      if (pane.dead || !Number.isSafeInteger(pane.panePid) || pane.panePid <= 1) {
        return { probeStatus: 'ok', pane: 'dead' }
      }
      const agent = await findOutermostAgent(pane.panePid)
      if (!agent) return { probeStatus: 'ok', pane: 'shell' }
      if (agent.provider === 'claude') return observeClaude(agent, pane.nodeId)
      if (agent.provider === 'codex') return observeCodex(agent, pane.nodeId)
      if (agent.provider === 'antigravity') return observeAntigravity(agent)
      return agentObs(agent, { logStatus: 'unbound' })
    },
    pruneCache
  }
}
