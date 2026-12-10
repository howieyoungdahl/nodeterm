import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CanonicalNodeStatePatch, PaneObservation } from '../shared/canonical-node-state'
import { isCanonicalNodeUnread } from '../shared/canonical-node-state'
import { createCanonicalNodeStateService } from './canonical-node-state-service'
import {
  classifyAgentCommand,
  extractResumeSessionId,
  parseClaudeTranscript,
  parseCodexRollout,
  parseProcStatStartTicks
} from './node-state-adapters'

const temps: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nodeterm-node-state-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true })
  }
})

describe('node-state-adapters pure parsers', () => {
  it('extracts Linux starttime past spaces and parentheses inside comm', () => {
    const rest = Array.from({ length: 22 }, (_, i) => (i === 19 ? '25333703' : '0')).join(' ')
    expect(parseProcStatStartTicks(`42 (my (agent)) ${rest}`)).toBe('25333703')
  })

  it('classifies interactive CLIs while skipping shell wrappers and codex app-server daemon', () => {
    expect(classifyAgentCommand('bash', ['bash', '-ic', 'claude'])).toBeNull()
    expect(classifyAgentCommand('claude', ['claude', '--resume', 'abc'])).toBe('claude')
    expect(classifyAgentCommand('codex', ['codex', 'app-server', '--managed-daemon'])).toBeNull()
    expect(classifyAgentCommand('codex', ['codex'])).toBe('codex')
    expect(classifyAgentCommand('agy', ['/usr/bin/agy'])).toBe('antigravity')
  })

  it('parses --resume UUID arguments', () => {
    const id = 'e422ed7c-5551-42ad-87fd-a0fcdeca44d7'
    expect(extractResumeSessionId(['claude', '--resume', id])).toBe(id)
    expect(extractResumeSessionId(['claude', `--resume=${id}`])).toBe(id)
    expect(extractResumeSessionId(['codex', 'resume', id])).toBe(id)
    expect(extractResumeSessionId(['claude', '--resume', 'not-a-uuid'])).toBeUndefined()
  })

  it('ignores trailing Claude resume/away metadata and keeps original reply preview and timestamp', () => {
    const lines = [
      JSON.stringify({ type: 'ai-title', aiTitle: 'Blurred image reconstruction risk' }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-585',
        timestamp: '2026-12-09T21:39:16.114Z',
        message: { role: 'user', content: 'is this good?' }
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-588',
        timestamp: '2026-12-09T21:39:18.632Z',
        message: {
          role: 'assistant',
          model: 'claude-mythos-5-2',
          stop_reason: 'end_turn',
          usage: { input_tokens: 4, cache_creation_input_tokens: 518, cache_read_input_tokens: 173_008 },
          content: [{ type: 'text', text: "Yes, it's good: warm, specific and short." }]
        }
      }),
      JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', timestamp: '2026-12-09T21:39:18.779Z' }),
      JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: '2026-12-09T21:39:18.783Z' }),
      JSON.stringify({ type: 'system', subtype: 'away_summary', timestamp: '2026-12-09T21:52:28.889Z' }),
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-09T22:10:00.000Z' }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-compact-summary',
        timestamp: '2026-12-09T22:10:00.003Z',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: { role: 'user', content: 'This session is being continued from a previous conversation...' }
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-transcript-only',
        timestamp: '2026-12-09T22:10:00.004Z',
        isVisibleInTranscriptOnly: true,
        message: { role: 'user', content: 'Transcript-only context frame.' }
      }),
      JSON.stringify({ type: 'last-prompt' }),
      JSON.stringify({ type: 'cost-state' }),
      JSON.stringify({ type: 'bridge-session' })
    ].join('\n')

    const parsed = parseClaudeTranscript(lines, 'sid-1')
    expect(parsed.title).toBe('Blurred image reconstruction risk')
    expect(parsed.model).toBe('claude-mythos-5-2')
    expect(parsed.usedTokens).toBe(173_530)
    expect(parsed.windowTokens).toBe(1_000_000)
    expect(parsed.turn.id).toBe('sid-1:u-585')
    expect(parsed.turn.state).toBe('ended')
    expect(parsed.turn.endReason).toBe('normal')
    expect(parsed.turn.endedAt).toBe(Date.parse('2026-12-09T21:39:18.632Z'))
    expect(parsed.turn.lastReplyPreview).toBe("Yes, it's good: warm, specific and short.")
  })

  it('tracks Claude AskUserQuestion and clears it when the matching tool_result lands', () => {
    const asking = [
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-09T21:00:00.000Z', message: { content: 'go' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T21:00:05.000Z',
        message: {
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'AskUserQuestion', input: { questions: [{ question: 'Ship now?' }] } }]
        }
      })
    ].join('\n')
    const r1 = parseClaudeTranscript(asking, 'sid-1')
    expect(r1.turn.state).toBe('needs_input')
    expect(r1.turn.inputKind).toBe('question')
    expect(r1.turn.reason).toBe('Ship now?')

    const answered = `${asking}\n${JSON.stringify({
      type: 'user',
      timestamp: '2026-12-09T21:00:20.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'Yes' }] }
    })}`
    const r2 = parseClaudeTranscript(answered, 'sid-1')
    expect(r2.turn.state).toBe('working')
  })

  it('ignores sidechain Claude entries and distinguishes user interrupts', () => {
    const lines = [
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-09T21:00:00.000Z', message: { content: 'work' } }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-12-09T21:00:02.000Z',
        message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'subagent done' }] }
      })
    ].join('\n')
    expect(parseClaudeTranscript(lines, 'sid-1').turn.state).toBe('working')

    const interrupted = `${lines}\n${JSON.stringify({
      type: 'user',
      timestamp: '2026-12-09T21:00:05.000Z',
      message: { content: '[Request interrupted by user for tool use]' }
    })}`
    const res = parseClaudeTranscript(interrupted, 'sid-1')
    expect(res.turn.state).toBe('ended')
    expect(res.turn.endReason).toBe('interrupted')
  })

  it('holds Codex request_user_input as needs_input across trailing task_complete', () => {
    const rollout = [
      JSON.stringify({ type: 'turn_context', timestamp: '2026-12-09T02:57:00.000Z', payload: { model: 'gpt-6.2-sol' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-09T02:57:01.000Z', payload: { type: 'task_started', turn_id: 't-1' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-09T02:57:05.000Z',
        payload: {
          type: 'function_call',
          name: 'request_user_input',
          arguments: JSON.stringify({ question: 'Pick target branch' })
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-09T02:57:06.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 40_000, cached_input_tokens: 30_000 },
            model_context_window: 258_400
          }
        }
      }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-09T02:57:07.000Z', payload: { type: 'task_complete' } })
    ].join('\n')
    const parsed = parseCodexRollout(rollout, 'codex-1')
    expect(parsed.model).toBe('gpt-6.2-sol')
    expect(parsed.usedTokens).toBe(40_000)
    expect(parsed.windowTokens).toBe(258_400)
    expect(parsed.turn.state).toBe('needs_input')
    expect(parsed.turn.inputKind).toBe('question')
    expect(parsed.turn.reason).toBe('Pick target branch')
  })
})

describe('createCanonicalNodeStateService', () => {
  it('migrates legacy lastSeenAt once, suppresses redundant diffs, persists v2, and handles failed tmux probes', async () => {
    const dataDir = makeTempDir()
    const endedAt = 1_796_852_358_733
    writeFileSync(
      join(dataDir, 'agent-status.json'),
      JSON.stringify({
        v: 1,
        updatedAt: endedAt,
        nodes: {
          'term-a': { lastSeenAt: endedAt + 5_000, lastUserInputAt: endedAt - 3_000, updatedAt: endedAt }
        }
      })
    )

    let now = endedAt + 60_000
    let failList = false
    const obs: PaneObservation = {
      probeStatus: 'ok',
      pane: 'agent',
      provider: 'claude',
      incarnation: { pid: 500, startTicks: '900' },
      processStartedAt: endedAt - 10_000,
      logStatus: 'ok',
      logFingerprint: 'fp-1',
      session: { provider: 'claude', sessionId: 'sid-a' },
      turn: {
        id: 'sid-a:u1',
        state: 'ended',
        endReason: 'normal',
        startedAt: endedAt - 2_000,
        updatedAt: endedAt,
        endedAt,
        initiatedBy: 'unknown',
        lastReplyPreview: 'Done.'
      }
    }
    const patches: CanonicalNodeStatePatch[] = []
    const svc = createCanonicalNodeStateService({
      dataDir,
      listPanes: async () => {
        if (failList) throw new Error('tmux timeout')
        return [{ nodeId: 'term-a', dead: false, panePid: 499, command: 'claude' }]
      },
      observePane: async () => obs,
      onPatch: (p) => patches.push(p),
      now: () => now
    })

    await svc.refreshNow()
    const first = svc.get('term-a')!
    expect(first.attention.seenTurnId).toBe('sid-a:u1')
    expect(isCanonicalNodeUnread(first)).toBe(false)
    expect(first.turn.initiatedBy).toBe('human')
    expect(patches).toHaveLength(1)

    // Repeat identical observation emits zero churn.
    now += 5_000
    await svc.refreshNow()
    expect(patches).toHaveLength(1)

    // Foreign nested provider hook is dropped.
    svc.observeHookEvent({
      nodeId: 'term-a',
      agentId: 'codex',
      kind: 'state',
      state: 'working',
      sessionId: 'nested-codex'
    })
    expect(svc.get('term-a')?.turn.state).toBe('ended')

    // Failed tmux probe keeps the running process and flags observation unreadable.
    failList = true
    now += 5_000
    await svc.refreshNow()
    expect(svc.get('term-a')?.process.status).toBe('running')
    expect(svc.get('term-a')?.observation.status).toBe('unreadable')

    // Pin unread persists cleanly across restart.
    svc.pinUnread('term-a', 'sid-a:u1')
    expect(isCanonicalNodeUnread(svc.get('term-a')!)).toBe(true)
    await svc.flush()

    const reloaded = createCanonicalNodeStateService({
      dataDir,
      listPanes: async () => [],
      observePane: async () => obs,
      now: () => now
    })
    expect(reloaded.get('term-a')?.attention.pinnedUnreadTurnId).toBe('sid-a:u1')
    expect(isCanonicalNodeUnread(reloaded.get('term-a')!)).toBe(true)

    // removeNodes clears deleted cards immediately and emits a removal patch.
    const removedPatches: CanonicalNodeStatePatch[] = []
    const svc2 = createCanonicalNodeStateService({
      dataDir,
      listPanes: async () => [],
      observePane: async () => obs,
      onPatch: (p) => removedPatches.push(p),
      now: () => now
    })
    svc2.removeNodes(['term-a'])
    expect(svc2.get('term-a')).toBeUndefined()
    expect(removedPatches.at(-1)?.removed).toEqual(['term-a'])
  })

  it('ends Claude turn on refusal stop_reason and clears main input overlay on non-interrupted done hook', async () => {
    const lines = [
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-09T21:00:00.000Z', message: { content: 'write' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T21:00:10.000Z', message: { stop_reason: 'refusal', content: [{ type: 'text', text: 'cannot comply' }] } })
    ].join('\n')
    const parsed = parseClaudeTranscript(lines, 'sid-mt')
    expect(parsed.turn.state).toBe('ended')
    expect(parsed.turn.endReason).toBe('normal')

    const dataDir = makeTempDir()
    const obs: PaneObservation = {
      probeStatus: 'ok',
      pane: 'agent',
      provider: 'claude',
      incarnation: { pid: 10, startTicks: '20' },
      processStartedAt: 1000,
      logStatus: 'ok',
      logFingerprint: 'fp-same',
      session: { provider: 'claude', sessionId: 'sid-1' },
      turn: { id: 'sid-1:u1', state: 'ended', endReason: 'normal', startedAt: 1000, updatedAt: 2000, endedAt: 2000, initiatedBy: 'human' }
    }
    const svc = createCanonicalNodeStateService({
      dataDir,
      listPanes: async () => [{ nodeId: 'n1', dead: false, panePid: 9, command: 'claude' }],
      observePane: async () => obs,
      now: () => 3000
    })
    await svc.refreshNow()
    svc.observeHookEvent({ nodeId: 'n1', agentId: 'claude', kind: 'state', state: 'blocked', pendingId: 'p1', sessionId: 'sid-1' })
    expect(svc.get('n1')?.turn.state).toBe('needs_input')
    expect(svc.get('n1')?.turn.pendingId).toBe('p1')
    // Replacement approval hook updates pendingId immediately before the next sweep.
    svc.observeHookEvent({ nodeId: 'n1', agentId: 'claude', kind: 'state', state: 'blocked', pendingId: 'p2', sessionId: 'sid-1' })
    expect(svc.get('n1')?.turn.pendingId).toBe('p2')
    svc.observeHookEvent({ nodeId: 'n1', agentId: 'claude', kind: 'state', state: 'done', sessionId: 'sid-1' })
    await svc.refreshNow()
    expect(svc.get('n1')?.turn.state).toBe('ended')
  })

  it('prunes absent dead entries after the 7-day retention window even with periodic sweeps', async () => {
    const dataDir = makeTempDir()
    let now = 1_796_852_000_000
    let present = true
    const obs: PaneObservation = {
      probeStatus: 'ok',
      pane: 'agent',
      provider: 'claude',
      incarnation: { pid: 10, startTicks: '20' },
      processStartedAt: now,
      logStatus: 'ok',
      session: { provider: 'claude', sessionId: 'sid-old' },
      turn: { id: 'sid-old:u1', state: 'ended', endReason: 'normal', startedAt: now, updatedAt: now, endedAt: now, initiatedBy: 'unknown' }
    }
    const svc = createCanonicalNodeStateService({
      dataDir,
      listPanes: async () => (present ? [{ nodeId: 'n-old', dead: false, panePid: 9, command: 'claude' }] : []),
      observePane: async () => obs,
      now: () => now
    })
    await svc.refreshNow()
    present = false
    now += 60_000
    await svc.refreshNow()
    expect(svc.get('n-old')?.process.status).toBe('dead')
    now += 4 * 24 * 60 * 60_000
    await svc.refreshNow()
    expect(svc.get('n-old')).toBeDefined()
    now += 4 * 24 * 60 * 60_000
    await svc.refreshNow()
    expect(svc.get('n-old')).toBeUndefined()
  })

  it('ends Antigravity turn on a closing reply even when an earlier background command step stays RUNNING', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { readConversationDetailed } = await import('./antigravity-session')
    const dbPath = join(makeTempDir(), 'conv.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(0, 14, 3, Buffer.from('go'))
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(1, 132, 2, Buffer.from('bg cmd'))
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(2, 15, 3, Buffer.from('watching'))
    db.close()

    const withChild = await readConversationDetailed(dbPath, true)
    expect(withChild.turn).toBe('idle')
    expect(withChild.backgroundShellCount).toBe(1)

    const withoutChild = await readConversationDetailed(dbPath, false)
    expect(withoutChild.turn).toBe('idle')
    expect(withoutChild.backgroundShellCount).toBe(0)
  })

  it('reads appended Claude JSONL bytes incrementally across partial split lines and resets on truncation', async () => {
    const { appendFileSync } = await import('node:fs')
    const { createTranscriptTailReader, feedClaudeLines } = await import('./node-state-adapters')
    const reader = createTranscriptTailReader()
    const file = join(makeTempDir(), 'session.jsonl')
    const u1 = JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-09T21:00:00.000Z', message: { content: 'hi' } }) + '\n'
    const a1 = JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T21:00:02.000Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }] } }) + '\n'
    writeFileSync(file, u1 + a1.slice(0, 20))
    const r1 = await reader.read(file, 's1', feedClaudeLines)
    expect(r1.kind === 'ok' && r1.parsed.turn.state).toBe('working')

    appendFileSync(file, a1.slice(20))
    const r2 = await reader.read(file, 's1', feedClaudeLines)
    expect(r2.kind === 'ok' && r2.parsed.turn.state).toBe('ended')
    expect(r2.kind === 'ok' && r2.parsed.turn.lastReplyPreview).toBe('hello')

    // Truncation / rewrite resets cleanly.
    writeFileSync(file, u1)
    const r3 = await reader.read(file, 's1', feedClaudeLines)
    expect(r3.kind === 'ok' && r3.parsed.turn.state).toBe('working')
  })
})
