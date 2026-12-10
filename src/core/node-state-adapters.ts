// Unified OS + disk provider adapters for Canonical NodeState (v2).
//
// Each first-class CLI (Claude, Codex, Antigravity) is discovered from the tmux pane's Linux
// process tree by walking breadth-first and stopping at the OUTERMOST matching agent process —
// so wrapper shells (`bash -ic ...`) are traversed cleanly while nested helpers (`claude -p`,
// `codex exec`, child `agy`) cannot spoof the pane's owner.
//
// Pure transcript parsers (`parseClaudeTranscript`, `parseCodexRollout`) read ordered logs using
// allowlisted event types so trailing metadata appended on `--resume` or idle recaps can never
// alter `turn.id`, `turn.state`, or `turn.endedAt`.

import { open, readdir, readFile, stat } from 'node:fs/promises'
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
  pidHasChild,
  readConversationDetailed
} from './antigravity-session'
import { claudeAccountsSnapshot, claudeConfigDirFor } from './claude-config-dir'
import { codexContextParse } from './codex-session'
import { parseLatestUsage } from './context-tail'
import { staticWindowFor } from './model-window'

const INITIAL_TAIL_BYTES = 2 * 1024 * 1024
const MAX_TAIL_BYTES = 8 * 1024 * 1024
const PREVIEW_MAX = 240
const REASON_MAX = 200
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LINUX_CLK_TCK = 100
const RATE_LIMIT_RE = /rate[- ]limit|usage[- ]limit|quota reached|resource_exhausted|\b429\b|hit your limit/i
const INTERRUPT_TEXT_RE = /^\[Request interrupted by user/i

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

/** Claude encodes a project directory path as its `~/.claude/projects/<slug>` folder name. */
export function encodeClaudeProjectSlug(cwd: string): string {
  return resolve(cwd).replace(/[^a-zA-Z0-9-]/g, '-')
}

/** Extract field 22 (`starttime` in clock ticks since boot) safely past any `)` inside `comm`. */
export function parseProcStatStartTicks(statContent: string): string | null {
  const close = statContent.lastIndexOf(')')
  if (close < 0) return null
  const fields = statContent.slice(close + 1).trim().split(/\s+/)
  // Field 3 (`state`) is index 0 after `)`; field 22 (`starttime`) is index 19.
  const ticks = fields[19]
  return ticks && /^\d+$/.test(ticks) ? ticks : null
}

/** Classify a process's `comm` + `argv` into a canonical agent CLI provider, excluding daemons. */
export function classifyAgentCommand(comm: string, argv: readonly string[]): CanonicalProvider | null {
  const candidates = [comm.trim(), argv[0] ? basename(argv[0]) : '']
  // Skip script wrappers (`bash -ic ... claude`) so traversal descends into the actual CLI process.
  for (const name of candidates) {
    const provider = KNOWN_CLI_BASENAMES[name]
    if (!provider) continue
    if (provider === 'codex' && argv.slice(1).some((arg) => arg === 'app-server')) return null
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
    const text = await readFile('/proc/stat', 'utf8')
    const match = /^btime\s+(\d+)$/m.exec(text)
    cachedBootTimeSec = match ? Number(match[1]) : null
  } catch {
    cachedBootTimeSec = null
  }
  return cachedBootTimeSec
}

async function readDirectChildren(pid: number): Promise<number[]> {
  const out: number[] = []
  try {
    const tasks = await readdir(`/proc/${pid}/task`)
    for (const task of tasks) {
      const raw = await readFile(`/proc/${pid}/task/${task}/children`, 'utf8').catch(() => '')
      for (const token of raw.split(/\s+/)) {
        if (/^\d+$/.test(token)) out.push(Number(token))
      }
    }
  } catch { /* exited or unreadable */ }
  return out
}

async function readEnvVar(pid: number, key: string): Promise<string | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/environ`, 'utf8')
    const prefix = `${key}=`
    for (const entry of raw.split('\0')) {
      if (entry.startsWith(prefix)) {
        const value = entry.slice(prefix.length).trim()
        return value || undefined
      }
    }
  } catch { /* exited or unreadable */ }
  return undefined
}

/** Breadth-first scan from `panePid` stopping at the outermost matching agent CLI incarnation. */
export async function findOutermostAgent(panePid: number, limit = 64): Promise<OutermostAgentProcess | null> {
  if (!Number.isSafeInteger(panePid) || panePid <= 1) return null
  const visited = new Set<number>()
  const queue: number[] = [panePid]
  while (queue.length > 0 && visited.size < limit) {
    const pid = queue.shift()!
    if (visited.has(pid)) continue
    visited.add(pid)
    const [commRaw, cmdlineRaw, statRaw] = await Promise.all([
      readFile(`/proc/${pid}/comm`, 'utf8').catch(() => ''),
      readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => ''),
      readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')
    ])
    const argv = cmdlineRaw ? cmdlineRaw.split('\0').filter((s) => s.length > 0) : []
    const provider = classifyAgentCommand(commRaw, argv)
    if (provider) {
      const startTicks = parseProcStatStartTicks(statRaw)
      if (!startTicks) return null
      const btime = await readBootTimeSec()
      const startedAt =
        btime !== null ? Math.round((btime + Number(startTicks) / LINUX_CLK_TCK) * 1000) : undefined
      let configDir: string | undefined
      if (provider === 'claude') {
        configDir = resolve((await readEnvVar(pid, 'CLAUDE_CONFIG_DIR')) ?? join(homedir(), '.claude'))
      } else if (provider === 'codex') {
        const envHome = await readEnvVar(pid, 'CODEX_HOME')
        if (envHome) configDir = resolve(envHome)
      }
      const resumeSessionId = extractResumeSessionId(argv)
      return {
        provider,
        incarnation: { pid, startTicks },
        ...(configDir ? { configDir } : {}),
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
  const systemDir = resolve(join(defaultHome, '.claude'))
  if (normalized === systemDir) {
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

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content as ContentBlock[]) {
    if (item && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function extractQuestionPrompt(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined
  if (Array.isArray(input.questions)) {
    const first = input.questions[0] as { question?: unknown; header?: unknown } | undefined
    if (typeof first?.question === 'string') return clipText(first.question, REASON_MAX)
    if (typeof first?.header === 'string') return clipText(first.header, REASON_MAX)
  }
  if (typeof input.question === 'string') return clipText(input.question, REASON_MAX)
  return undefined
}

const CLAUDE_ALLOWED_SYSTEM_SUBTYPES = new Set([
  'turn_duration',
  'stop_hook_summary',
  'compact_boundary',
  'microcompact_boundary'
])

/**
 * Pure allowlist parser over a Claude Code transcript JSONL chunk.
 * Ignores all non-turn metadata entries (e.g. `away_summary`, `last-prompt`, `bridge-session`,
 * `cost-state`, `data-flow-records`) and sidechain subagent entries so resumes and idle recaps
 * can never alter `turn.id`, `turn.state`, or `turn.endedAt`.
 */
export function parseClaudeTranscript(text: string, sessionId: string): ParsedTranscriptResult {
  const lines = text.split('\n')
  const usage = parseLatestUsage(lines)
  const model = usage?.model ?? undefined
  const usedTokens = usage?.used
  const windowTokens = model ? staticWindowFor(model) : undefined

  let title: string | undefined
  let turnId: string | undefined
  let turnState: CanonicalTurnState['state'] = 'none'
  let endReason: CanonicalTurnEndReason | undefined
  let reason: string | undefined
  let startedAt: number | undefined
  let updatedAt: number | undefined
  let endedAt: number | undefined
  let initiatedBy: CanonicalTurnInitiator = 'unknown'
  let lastReplyPreview: string | undefined
  let pendingQuestion: { toolUseId: string; prompt?: string; at?: number } | undefined
  let hasOpenToolUse = false
  let hasTurnAnchor = false

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim()
    if (!raw || raw[0] !== '{') continue
    if (
      !raw.includes('"type":"user"') &&
      !raw.includes('"type": "user"') &&
      !raw.includes('"type":"assistant"') &&
      !raw.includes('"type": "assistant"') &&
      !raw.includes('"type":"system"') &&
      !raw.includes('"type": "system"') &&
      !raw.includes('"type":"custom-title"') &&
      !raw.includes('"type": "custom-title"') &&
      !raw.includes('"type":"ai-title"') &&
      !raw.includes('"type": "ai-title"')
    ) {
      continue
    }
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }
    if (obj.isSidechain === true) continue
    const type = obj.type

    if (type === 'custom-title' || type === 'ai-title') {
      const candidate =
        typeof obj.customTitle === 'string'
          ? obj.customTitle
          : typeof obj.aiTitle === 'string'
            ? obj.aiTitle
            : typeof obj.title === 'string'
              ? obj.title
              : undefined
      if (candidate && candidate.trim()) title = candidate.trim()
      continue
    }

    const ts = parseTimestampMs(obj.timestamp)

    if (type === 'user') {
      if (obj.isMeta === true) continue
      const message = obj.message as { content?: unknown } | undefined
      const content = message?.content
      const blocks = Array.isArray(content) ? (content as ContentBlock[]) : []
      const hasToolResult = blocks.length > 0 && blocks.every((b) => b?.type === 'tool_result')
      if (hasToolResult) {
        if (pendingQuestion && blocks.some((b) => b.tool_use_id === pendingQuestion!.toolUseId)) {
          pendingQuestion = undefined
          if (turnState === 'needs_input') turnState = 'working'
        }
        hasOpenToolUse = false
        if (ts !== undefined && turnState !== 'ended') updatedAt = ts
        continue
      }

      const plain = extractTextFromContent(content).trim()
      if (INTERRUPT_TEXT_RE.test(plain)) {
        if (turnId) {
          turnState = 'ended'
          endReason = 'interrupted'
          pendingQuestion = undefined
          hasOpenToolUse = false
          endedAt = ts ?? updatedAt ?? startedAt
          updatedAt = endedAt
        }
        continue
      }

      if (!plain && blocks.length === 0) continue
      // Skip local slash-command stdout wrappers that do not open an assistant turn.
      if (plain.startsWith('<local-command-stdout>') || plain.startsWith('<command-name>/exit</command-name>')) {
        continue
      }

      const isTaskNotification = plain.startsWith('<task-notification>')
      const anchor =
        (typeof obj.uuid === 'string' && obj.uuid) ||
        (typeof obj.timestamp === 'string' && obj.timestamp) ||
        `line-${i}`
      turnId = `${sessionId}:${anchor}`
      hasTurnAnchor = true
      turnState = 'working'
      endReason = undefined
      reason = undefined
      pendingQuestion = undefined
      hasOpenToolUse = false
      startedAt = ts
      updatedAt = ts
      endedAt = undefined
      lastReplyPreview = undefined
      initiatedBy = isTaskNotification ? 'agent' : 'unknown'
      continue
    }

    if (type === 'assistant') {
      const message = obj.message as { content?: unknown; stop_reason?: unknown } | undefined
      const blocks = Array.isArray(message?.content) ? (message!.content as ContentBlock[]) : []
      const stopReason = typeof message?.stop_reason === 'string' ? message.stop_reason : undefined
      const plain = extractTextFromContent(message?.content)
      const isApiError = obj.isApiErrorMessage === true

      if (!turnId) {
        const anchor =
          (typeof obj.uuid === 'string' && obj.uuid) ||
          (typeof obj.timestamp === 'string' && obj.timestamp) ||
          `asst-${i}`
        turnId = `${sessionId}:${anchor}`
        startedAt = ts
      }

      if (ts !== undefined) updatedAt = ts
      const preview = clipText(plain)
      if (preview) lastReplyPreview = preview

      const askBlock = blocks.find((b) => b?.type === 'tool_use' && b.name === 'AskUserQuestion')
      const anyToolUse = blocks.some((b) => b?.type === 'tool_use')

      if (isApiError) {
        turnState = 'ended'
        endReason = RATE_LIMIT_RE.test(plain) ? 'limit' : 'error'
        reason = clipText(plain, REASON_MAX)
        pendingQuestion = undefined
        hasOpenToolUse = false
        endedAt = ts ?? updatedAt
      } else if (askBlock && typeof askBlock.id === 'string') {
        turnState = 'needs_input'
        pendingQuestion = {
          toolUseId: askBlock.id,
          prompt: extractQuestionPrompt(askBlock.input),
          at: ts
        }
        reason = pendingQuestion.prompt
        hasOpenToolUse = true
        endedAt = undefined
      } else if (stopReason === 'tool_use' || anyToolUse) {
        if (!pendingQuestion) turnState = 'working'
        hasOpenToolUse = true
        endedAt = undefined
      } else if (stopReason === 'end_turn') {
        turnState = 'ended'
        endReason = 'normal'
        pendingQuestion = undefined
        hasOpenToolUse = false
        endedAt = ts ?? updatedAt
      }
      continue
    }

    if (type === 'system') {
      const subtype = typeof obj.subtype === 'string' ? obj.subtype : ''
      if (!CLAUDE_ALLOWED_SYSTEM_SUBTYPES.has(subtype)) continue
      if (subtype === 'compact_boundary' || subtype === 'microcompact_boundary') {
        // Compaction never mints a new reply turn and never disturbs an already-ended turn's timestamp.
        continue
      }
      if (subtype === 'turn_duration' || subtype === 'stop_hook_summary') {
        if (turnId && turnState === 'working' && !pendingQuestion && !hasOpenToolUse) {
          turnState = 'ended'
          endReason = endReason ?? 'normal'
          endedAt = endedAt ?? ts ?? updatedAt
          updatedAt = endedAt
        } else if (turnId && turnState === 'ended' && endedAt === undefined && ts !== undefined) {
          endedAt = ts
          updatedAt = ts
        }
      }
    }
  }

  const turn: CanonicalTurnState =
    turnState === 'none'
      ? { ...EMPTY_TURN }
      : {
          ...(turnId ? { id: turnId } : {}),
          state: turnState,
          ...(turnState === 'needs_input'
            ? { inputKind: 'question' as const, inputSource: 'main' as const }
            : {}),
          ...(reason ? { reason } : {}),
          ...(endReason ? { endReason } : {}),
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
          initiatedBy,
          ...(lastReplyPreview ? { lastReplyPreview } : {})
        }

  return {
    turn,
    ...(model ? { model } : {}),
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(windowTokens !== undefined ? { windowTokens } : {}),
    ...(title ? { title } : {}),
    hasTurnAnchor
  }
}

/**
 * Pure parser over a Codex rollout JSONL chunk.
 * Preserves an unanswered `request_user_input` question across Codex's trailing `task_complete`
 * until the next user prompt, other tool activity, or interrupt.
 */
export function parseCodexRollout(text: string, sessionId: string): ParsedTranscriptResult {
  const lines = text.split('\n')
  const ctx = codexContextParse(lines)
  const model = ctx?.model ?? undefined
  const usedTokens = ctx?.used ?? undefined
  const windowTokens = ctx?.window ?? undefined

  let turnId: string | undefined
  let turnState: CanonicalTurnState['state'] = 'none'
  let endReason: CanonicalTurnEndReason | undefined
  let reason: string | undefined
  let awaitingUserInput = false
  let startedAt: number | undefined
  let updatedAt: number | undefined
  let endedAt: number | undefined
  let lastReplyPreview: string | undefined
  let hasTurnAnchor = false

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim()
    if (!raw || raw[0] !== '{') continue
    if (
      !raw.includes('"event_msg"') &&
      !raw.includes('"response_item"')
    ) {
      continue
    }
    let obj: { type?: string; timestamp?: unknown; payload?: Record<string, unknown> }
    try {
      obj = JSON.parse(raw) as typeof obj
    } catch {
      continue
    }
    const ts = parseTimestampMs(obj.timestamp)
    const p = obj.payload
    if (!p || typeof p !== 'object') continue

    if (obj.type === 'event_msg') {
      const pt = typeof p.type === 'string' ? p.type : ''
      if (pt === 'user_message' || pt === 'task_started') {
        const candidateTurn =
          (typeof p.turn_id === 'string' && p.turn_id) ||
          (typeof obj.timestamp === 'string' && obj.timestamp) ||
          `codex-${i}`
        const isSameStartedTurn =
          pt === 'user_message' &&
          turnState === 'working' &&
          startedAt !== undefined &&
          ts !== undefined &&
          Math.abs(ts - startedAt) < 2_000 &&
          !lastReplyPreview
        if (!isSameStartedTurn) {
          turnId = `${sessionId}:${candidateTurn}`
          startedAt = ts
        }
        hasTurnAnchor = true
        turnState = 'working'
        endReason = undefined
        reason = undefined
        awaitingUserInput = false
        endedAt = undefined
        lastReplyPreview = undefined
        if (ts !== undefined) updatedAt = ts
      } else if (pt === 'request_user_input') {
        awaitingUserInput = true
        turnState = 'needs_input'
        reason = extractQuestionPrompt(p) ?? (typeof p.message === 'string' ? clipText(p.message, REASON_MAX) : undefined)
        if (ts !== undefined) updatedAt = ts
      } else if (pt === 'turn_aborted' || pt === 'interrupted') {
        if (turnId) {
          turnState = 'ended'
          endReason = 'interrupted'
          awaitingUserInput = false
          endedAt = ts ?? updatedAt ?? startedAt
          updatedAt = endedAt
        }
      } else if (pt === 'error') {
        const msg = typeof p.message === 'string' ? p.message : ''
        const retrying = /retrying|attempt \d+/i.test(msg)
        if (!retrying && turnId) {
          turnState = 'ended'
          endReason = RATE_LIMIT_RE.test(msg) ? 'limit' : 'error'
          reason = clipText(msg, REASON_MAX)
          awaitingUserInput = false
          endedAt = ts ?? updatedAt
          updatedAt = endedAt
        }
      } else if (pt === 'task_complete') {
        if (typeof p.last_agent_message === 'string') {
          const preview = clipText(p.last_agent_message)
          if (preview) lastReplyPreview = preview
        }
        if (!turnId) {
          turnId = `${sessionId}:${typeof obj.timestamp === 'string' ? obj.timestamp : `done-${i}`}`
        }
        if (awaitingUserInput) {
          turnState = 'needs_input'
          if (ts !== undefined) updatedAt = ts
        } else {
          turnState = 'ended'
          endReason = 'normal'
          endedAt = ts ?? updatedAt
          updatedAt = endedAt
        }
      }
      continue
    }

    if (obj.type === 'response_item') {
      const pt = typeof p.type === 'string' ? p.type : ''
      if ((pt === 'function_call' || pt === 'custom_tool_call') && typeof p.name === 'string') {
        if (p.name === 'request_user_input') {
          awaitingUserInput = true
          turnState = 'needs_input'
          if (typeof p.arguments === 'string') {
            try {
              reason = extractQuestionPrompt(JSON.parse(p.arguments) as Record<string, unknown>)
            } catch { /* ignore malformed partial args */ }
          }
        } else {
          awaitingUserInput = false
          if (turnId && turnState !== 'ended') turnState = 'working'
        }
        if (ts !== undefined) updatedAt = ts
      } else if (pt === 'message' && p.role === 'assistant') {
        const content = Array.isArray(p.content) ? (p.content as Array<{ text?: unknown }>) : []
        const joined = content
          .map((c) => (typeof c?.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join('\n')
        const preview = clipText(joined)
        if (preview) lastReplyPreview = preview
        if (ts !== undefined && turnState !== 'ended') updatedAt = ts
      }
    }
  }

  const turn: CanonicalTurnState =
    turnState === 'none'
      ? { ...EMPTY_TURN }
      : {
          ...(turnId ? { id: turnId } : {}),
          state: turnState,
          ...(turnState === 'needs_input'
            ? { inputKind: 'question' as const, inputSource: 'main' as const }
            : {}),
          ...(reason ? { reason } : {}),
          ...(endReason ? { endReason } : {}),
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
          initiatedBy: 'unknown',
          ...(lastReplyPreview ? { lastReplyPreview } : {})
        }

  return {
    turn,
    ...(model ? { model } : {}),
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(windowTokens !== undefined ? { windowTokens } : {}),
    hasTurnAnchor
  }
}

async function readTailSlice(filePath: string, size: number, maxBytes: number): Promise<string> {
  const bytes = Math.min(size, maxBytes)
  const start = size - bytes
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buf, 0, bytes, start)
    let text = buf.subarray(0, bytesRead).toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    return text
  } finally {
    await handle.close()
  }
}

interface CacheEntry {
  fingerprint: string
  parsed: ParsedTranscriptResult
}

export interface PaneObserverDeps {
  codexBindingFor(nodeId: string): { sessionId: string; transcriptPath: string } | undefined
  claudeTranscriptHintFor?(nodeId: string, sessionId: string): string | undefined
}

/** Stateful stat-cached observer over local tmux panes. Read-only against provider files. */
export function createLocalPaneObserver(deps: PaneObserverDeps): {
  observePane(pane: LocalPaneDescriptor): Promise<PaneObservation>
  pruneCache(activePaths: ReadonlySet<string>): void
} {
  const cache = new Map<string, CacheEntry>()

  type ParseCachedOutcome =
    | { kind: 'ok'; fingerprint: string; parsed: ParsedTranscriptResult }
    | { kind: 'missing' }
    | { kind: 'unreadable'; detail: string }

  async function parseCached(
    filePath: string,
    sessionId: string,
    parser: (text: string, sid: string) => ParsedTranscriptResult
  ): Promise<ParseCachedOutcome> {
    let info
    try {
      info = await stat(filePath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT') return { kind: 'missing' }
      return { kind: 'unreadable', detail: `Could not stat transcript (${code ?? 'error'}).` }
    }
    if (!info.isFile()) return { kind: 'unreadable', detail: 'Transcript path is not a regular file.' }
    const fingerprint = `${info.ino}:${info.size}:${Math.round(info.mtimeMs)}`
    const hit = cache.get(filePath)
    if (hit && hit.fingerprint === fingerprint) return { kind: 'ok', ...hit }
    try {
      let cap = INITIAL_TAIL_BYTES
      let parsed: ParsedTranscriptResult
      while (true) {
        const text = await readTailSlice(filePath, info.size, cap)
        parsed = parser(text, sessionId)
        if ((parsed.hasTurnAnchor && parsed.model) || info.size <= cap || cap >= MAX_TAIL_BYTES) {
          break
        }
        cap = Math.min(MAX_TAIL_BYTES, cap * 2)
      }
      const entry: CacheEntry = { fingerprint, parsed }
      cache.set(filePath, entry)
      return { kind: 'ok', ...entry }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      return { kind: 'unreadable', detail: `Could not read transcript (${code ?? 'error'}).` }
    }
  }

  async function observeClaude(agent: OutermostAgentProcess, nodeId: string): Promise<PaneObservation> {
    const configDir = agent.configDir ?? resolve(join(homedir(), '.claude'))
    const account = claudeAccountFromConfigDir(configDir)
    const sessionFile = join(configDir, 'sessions', `${agent.incarnation.pid}.json`)
    let sessionMeta: { sessionId?: unknown; cwd?: unknown; procStart?: unknown; name?: unknown }
    try {
      sessionMeta = JSON.parse(await readFile(sessionFile, 'utf8')) as typeof sessionMeta
    } catch {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: agent.incarnation,
        configDir,
        processStartedAt: agent.startedAt,
        resumeSessionId: agent.resumeSessionId,
        logStatus: 'unbound'
      }
    }
    if (
      typeof sessionMeta.procStart === 'string' &&
      sessionMeta.procStart !== agent.incarnation.startTicks
    ) {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: agent.incarnation,
        configDir,
        processStartedAt: agent.startedAt,
        resumeSessionId: agent.resumeSessionId,
        logStatus: 'unbound'
      }
    }
    const sessionId = typeof sessionMeta.sessionId === 'string' && sessionMeta.sessionId ? sessionMeta.sessionId : null
    if (!sessionId) {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: agent.incarnation,
        configDir,
        processStartedAt: agent.startedAt,
        resumeSessionId: agent.resumeSessionId,
        logStatus: 'unbound'
      }
    }
    const cwd = typeof sessionMeta.cwd === 'string' && sessionMeta.cwd ? sessionMeta.cwd : undefined
    const candidatePath = cwd
      ? join(configDir, 'projects', encodeClaudeProjectSlug(cwd), `${sessionId}.jsonl`)
      : deps.claudeTranscriptHintFor?.(nodeId, sessionId)
    if (!candidatePath) {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: agent.incarnation,
        configDir,
        processStartedAt: agent.startedAt,
        logStatus: 'unreadable',
        session: { provider: 'claude', sessionId, account },
        detail: 'Claude session metadata lacks a working directory.'
      }
    }
    const result = await parseCached(candidatePath, sessionId, parseClaudeTranscript)
    if (result.kind === 'missing') {
      // A brand-new session before its first user prompt has no `.jsonl` file on disk yet.
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: agent.incarnation,
        configDir,
        processStartedAt: agent.startedAt,
        logStatus: 'ok',
        session: { provider: 'claude', sessionId, account },
        turn: { ...EMPTY_TURN }
      }
    }
    if (result.kind === 'unreadable') {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'claude',
        incarnation: agent.incarnation,
        configDir,
        processStartedAt: agent.startedAt,
        logStatus: 'unreadable',
        session: { provider: 'claude', sessionId, account },
        detail: result.detail
      }
    }
    const session: CanonicalSessionState = {
      provider: 'claude',
      sessionId,
      account,
      ...(result.parsed.model ? { model: result.parsed.model } : {}),
      ...(result.parsed.usedTokens !== undefined ? { usedTokens: result.parsed.usedTokens } : {}),
      ...(result.parsed.windowTokens !== undefined ? { windowTokens: result.parsed.windowTokens } : {}),
      ...(result.parsed.title ? { title: result.parsed.title } : {})
    }
    return {
      probeStatus: 'ok',
      pane: 'agent',
      provider: 'claude',
      incarnation: agent.incarnation,
      configDir,
      processStartedAt: agent.startedAt,
      logStatus: 'ok',
      logFingerprint: result.fingerprint,
      session,
      turn: result.parsed.turn
    }
  }

  async function observeCodex(agent: OutermostAgentProcess, nodeId: string): Promise<PaneObservation> {
    const binding = deps.codexBindingFor(nodeId)
    if (!binding) {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'codex',
        incarnation: agent.incarnation,
        configDir: agent.configDir,
        processStartedAt: agent.startedAt,
        resumeSessionId: agent.resumeSessionId,
        logStatus: 'unbound'
      }
    }
    const result = await parseCached(binding.transcriptPath, binding.sessionId, parseCodexRollout)
    if (result.kind !== 'ok') {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'codex',
        incarnation: agent.incarnation,
        configDir: agent.configDir,
        processStartedAt: agent.startedAt,
        logStatus: 'unreadable',
        session: { provider: 'codex', sessionId: binding.sessionId },
        detail: result.kind === 'unreadable' ? result.detail : 'Codex rollout file not found.'
      }
    }
    const session: CanonicalSessionState = {
      provider: 'codex',
      sessionId: binding.sessionId,
      ...(result.parsed.model ? { model: result.parsed.model } : {}),
      ...(result.parsed.usedTokens !== undefined ? { usedTokens: result.parsed.usedTokens } : {}),
      ...(result.parsed.windowTokens !== undefined ? { windowTokens: result.parsed.windowTokens } : {})
    }
    return {
      probeStatus: 'ok',
      pane: 'agent',
      provider: 'codex',
      incarnation: agent.incarnation,
      configDir: agent.configDir,
      processStartedAt: agent.startedAt,
      logStatus: 'ok',
      logFingerprint: result.fingerprint,
      session,
      turn: result.parsed.turn
    }
  }

  async function observeAntigravity(agent: OutermostAgentProcess): Promise<PaneObservation> {
    const dbPath = await conversationForPane(agent.incarnation.pid)
    if (!dbPath) {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'antigravity',
        incarnation: agent.incarnation,
        processStartedAt: agent.startedAt,
        logStatus: 'unbound'
      }
    }
    const conversationId = basename(dbPath, '.db')
    const hasChild = await pidHasChild(agent.incarnation.pid)
    const detail = await readConversationDetailed(dbPath, hasChild)
    if (!detail.readable) {
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: 'antigravity',
        incarnation: agent.incarnation,
        processStartedAt: agent.startedAt,
        logStatus: 'unreadable',
        session: { provider: 'antigravity', sessionId: conversationId },
        detail: 'Antigravity conversation database could not be read.'
      }
    }
    const turnId =
      detail.turnAnchorIdx !== undefined ? `${conversationId}:${detail.turnAnchorIdx}` : undefined
    let turn: CanonicalTurnState
    if (!detail.turn) {
      turn = { ...EMPTY_TURN }
    } else if (detail.turn === 'working') {
      turn = {
        ...(turnId ? { id: turnId } : {}),
        state: 'working',
        ...(detail.turnStartedAt !== undefined ? { startedAt: detail.turnStartedAt } : {}),
        ...(detail.turnUpdatedAt !== undefined ? { updatedAt: detail.turnUpdatedAt } : {}),
        initiatedBy: 'unknown'
      }
    } else if (detail.turn === 'waiting') {
      turn = {
        ...(turnId ? { id: turnId } : {}),
        state: 'needs_input',
        inputKind: 'question',
        inputSource: 'main',
        ...(detail.turnStartedAt !== undefined ? { startedAt: detail.turnStartedAt } : {}),
        ...(detail.turnUpdatedAt !== undefined ? { updatedAt: detail.turnUpdatedAt } : {}),
        initiatedBy: 'unknown'
      }
    } else {
      turn = {
        ...(turnId ? { id: turnId } : {}),
        state: 'ended',
        endReason: detail.endReason ?? (detail.turn === 'limit' ? 'limit' : 'normal'),
        ...(detail.turnStartedAt !== undefined ? { startedAt: detail.turnStartedAt } : {}),
        ...(detail.turnUpdatedAt !== undefined ? { updatedAt: detail.turnUpdatedAt, endedAt: detail.turnUpdatedAt } : {}),
        initiatedBy: 'unknown',
        ...(detail.lastReplyPreview ? { lastReplyPreview: detail.lastReplyPreview } : {})
      }
    }
    const session: CanonicalSessionState = {
      provider: 'antigravity',
      sessionId: conversationId,
      ...(detail.model ? { model: detail.model } : {}),
      ...(detail.modelLabel ? { modelLabel: detail.modelLabel } : {}),
      ...(detail.usedTokens !== undefined ? { usedTokens: detail.usedTokens } : {}),
      ...(detail.windowTokens !== undefined ? { windowTokens: detail.windowTokens } : {})
    }
    return {
      probeStatus: 'ok',
      pane: 'agent',
      provider: 'antigravity',
      incarnation: agent.incarnation,
      processStartedAt: agent.startedAt,
      logStatus: 'ok',
      logFingerprint: detail.fingerprint,
      session,
      turn,
      background: { shells: detail.backgroundShellCount }
    }
  }

  return {
    async observePane(pane) {
      if (pane.dead || !Number.isSafeInteger(pane.panePid) || pane.panePid <= 1) {
        return { probeStatus: 'ok', pane: 'dead' }
      }
      const agent = await findOutermostAgent(pane.panePid)
      if (!agent) {
        return { probeStatus: 'ok', pane: 'shell' }
      }
      if (agent.provider === 'claude') return observeClaude(agent, pane.nodeId)
      if (agent.provider === 'codex') return observeCodex(agent, pane.nodeId)
      if (agent.provider === 'antigravity') return observeAntigravity(agent)
      return {
        probeStatus: 'ok',
        pane: 'agent',
        provider: agent.provider,
        incarnation: agent.incarnation,
        processStartedAt: agent.startedAt,
        resumeSessionId: agent.resumeSessionId,
        logStatus: 'unbound'
      }
    },
    pruneCache(activePaths) {
      for (const key of cache.keys()) {
        if (!activePaths.has(key)) cache.delete(key)
      }
    }
  }
}
