import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLaneStatus } from './lane-status'

describe('lane status file', () => {
  const collected_at = '2026-12-01T16:00:00Z'
  let dir: string
  let file: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nt-lanes-'))
    file = join(dir, 'lanes.json')
  })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('keeps only project rows and the fields the board draws, with hostile strings preserved as bounded text', async () => {
    const hostile = '<img src=x onerror="alert(1)">javascript:alert(1)'
    const long = hostile.repeat(10)
    const capped = long.slice(0, 300)
    const ask = { key: 'D-1', owner: 'person-1', question: long, via: 'session', private: hostile }
    const earlier = { ...ask, key: 'D-0', via: 'earlier' }
    const row = {
      node: 'term-one', state: 'waiting', needs_person: true, reason: long, waiting_on: long, clears: 'An answer', next: hostile,
      asks: [earlier, earlier, earlier, earlier, earlier, earlier, ask, null, {}, ask, ask, ask, ask, ask],
      note: { state: hostile, next: long, waiting_on: hostile, clears: hostile, outcome: hostile, at: collected_at, source: 'note', private: hostile },
      turn: { ended_at: null, text: { head: long, tail: long, full: hostile }, private: hostile },
      lane: 'one', task: 'W-1', task_title: long, title: long, provider: 'test', model: 'gpt-6.2-sol', area: 'Tools', pane: '%1', idle_s: 1.5,
      hints: [long, { private: hostile }], private: hostile
    }
    await writeFile(file, JSON.stringify({
      schema: 1, collected_at, errors: { private: hostile },
      rows: [row, { ...row, node: 'term-foreign' }, { ...row, node: hostile },
        { ...row, state: 'duplicate' }, { node: 'term-unknown', state: 'future', needs_person: 'yes', turn: null, note: null },
        { node: 'term-bare', state: 'idle', turn: { ended_at: null } },
        { node: 'term-missing-state' }, null]
    }))
    const sent = { key: 'D-1', owner: 'person-1', question: capped, via: 'session' }
    expect(await readLaneStatus(file, new Set(['term-one', 'term-unknown', 'term-bare', 'term-missing-state', hostile]))).toEqual({
      collected_at,
      rows: [{
        node: 'term-one', state: 'waiting', needs_person: true, reason: capped, waiting_on: capped,
        model: 'gpt-6.2-sol', area: 'Tools', next: hostile,
        asks: [sent, sent, sent, sent, sent],
        note: { state: hostile, waiting_on: hostile, outcome: hostile },
        turn: { text: { head: capped } }
      }, { node: 'term-unknown', state: 'idle', turn: null, note: null }, { node: 'term-bare', state: 'idle', turn: {} }]
    })
  })

  it('resolves parent lanes only when they identify one other node in the project', async () => {
    await writeFile(file, JSON.stringify({ schema: 1, collected_at, rows: [
      { node: 'term-parent', state: 'working', lane: 'parent' },
      { node: 'term-child', state: 'waiting', lane: 'child', parent: 'parent' },
      { node: 'term-foreign', state: 'working', lane: 'foreign' },
      { node: 'term-unlinked', state: 'waiting', lane: 'unlinked', parent: 'foreign' },
      { node: 'term-self', state: 'working', lane: 'self', parent: 'self' },
      { node: 'term-first', state: 'working', lane: 'duplicate' },
      { node: 'term-second', state: 'working', lane: 'duplicate' },
      { node: 'term-ambiguous', state: 'waiting', lane: 'ambiguous', parent: 'duplicate' }
    ] }))
    const nodes = new Set(['term-parent', 'term-child', 'term-unlinked', 'term-self', 'term-first', 'term-second', 'term-ambiguous'])
    const result = await readLaneStatus(file, nodes)
    expect(result?.rows.filter(row => row.parentNodeId)).toEqual([
      { node: 'term-child', state: 'waiting', parentNodeId: 'term-parent', agent_opened: true }
    ])
    expect(result?.rows.some(row => Object.hasOwn(row, 'lane') || Object.hasOwn(row, 'parent'))).toBe(false)
  })

  it('never cuts a string through the middle of a character', async () => {
    const waiting_on = 'a'.repeat(299) + '\u{1F600}'
    await writeFile(file, JSON.stringify({ schema: 1, collected_at, rows: [{ node: 'term-one', state: 'waiting', waiting_on }] }))
    expect((await readLaneStatus(file, new Set(['term-one'])))?.rows[0].waiting_on).toBe('a'.repeat(299))
  })

  it('goes by the bytes it read, not by the size the file claimed', async () => {
    // A file that grows between the size check and the read: the size says small, the bytes say otherwise.
    await writeFile(file, JSON.stringify({ schema: 1, collected_at, rows: [] }).padEnd(2 * 1024 * 1024 + 1))
    const handle = await open(file)
    const stat = vi.spyOn(Object.getPrototypeOf(handle), 'stat')
    try {
      const real = await handle.stat()
      stat.mockResolvedValue(Object.assign(Object.create(Object.getPrototypeOf(real)), real, { size: 10 }))
      expect(await readLaneStatus(file, new Set())).toBeUndefined()
    } finally {
      stat.mockRestore()
      await handle.close()
    }
  })

  it.each([
    ['malformed JSON', '{'],
    ['wrong schema', JSON.stringify({ schema: 2, collected_at, rows: [] })],
    ['invalid timestamp', JSON.stringify({ schema: 1, collected_at: '0', rows: [] })],
    ['missing rows', JSON.stringify({ schema: 1, collected_at })],
    ['oversized file', JSON.stringify({ schema: 1, collected_at, rows: [] }).padEnd(2 * 1024 * 1024 + 1)]
  ])('treats %s as unavailable', async (_label, contents) => {
    await writeFile(file, contents)
    expect(await readLaneStatus(file, new Set())).toBeUndefined()
  })

  it('handles a missing file, a directory, and a path with an unexpanded tilde', async () => {
    for (const path of [file, dir, '~/lanes.json']) {
      expect(await readLaneStatus(path, new Set())).toBeUndefined()
    }
  })

  it.skipIf(process.platform === 'win32')('rejects an absolute Windows path on a POSIX host', async () => {
    expect(await readLaneStatus('C:\\Users\\operator\\lanes.json', new Set())).toBeUndefined()
  })

  it('caps the project at 500 rows', async () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({ node: `term-${i}`, state: 'done' }))
    await writeFile(file, JSON.stringify({ schema: 1, collected_at, rows }))
    expect((await readLaneStatus(file, new Set(rows.map(row => row.node))))?.rows).toEqual(rows.slice(0, 500))
  })

  it('forwards unseen flags, summary/quote fields, and turn_ended_at (with turn.ended_at fallback)', async () => {
    const long = 'x'.repeat(350)
    await writeFile(file, JSON.stringify({
      schema: 1,
      collected_at,
      rows: [
        {
          node: 'term-a',
          state: 'idle',
          unseen: true,
          unseen_pinned: true,
          seen_at: '2026-12-01T15:00:00Z',
          reply_summary: long,
          reply_quote: 'Short quote',
          turn_ended_at: '2026-12-01T15:55:00Z',
          turn: { ended_at: '2026-12-01T15:40:00Z', text: { head: 'Raw head' } }
        },
        {
          node: 'term-b',
          state: 'done',
          unseen: 'yes',
          unseen_pinned: 1,
          turn: { ended_at: '2026-12-01T15:59:00Z' }
        }
      ]
    }))
    expect(await readLaneStatus(file, new Set(['term-a', 'term-b']))).toEqual({
      collected_at,
      rows: [
        {
          node: 'term-a',
          state: 'idle',
          unseen: true,
          unseen_pinned: true,
          seen_at: '2026-12-01T15:00:00Z',
          reply_summary: 'x'.repeat(300),
          reply_quote: 'Short quote',
          turn_ended_at: '2026-12-01T15:55:00Z',
          turn: { text: { head: 'Raw head' } }
        },
        {
          node: 'term-b',
          state: 'done',
          turn_ended_at: '2026-12-01T15:59:00Z',
          turn: {}
        }
      ]
    })
  })

  it('forwards urgent only when the recorder says so with a true boolean', async () => {
    await writeFile(file, JSON.stringify({
      schema: 1,
      collected_at,
      rows: [
        { node: 'term-urgent', state: 'working', urgent: true },
        { node: 'term-normal', state: 'working', urgent: false },
        { node: 'term-text', state: 'working', urgent: 'true' }
      ]
    }))
    const result = await readLaneStatus(file, new Set(['term-urgent', 'term-normal', 'term-text']))
    expect(result?.rows).toEqual([
      { node: 'term-urgent', state: 'working', urgent: true },
      { node: 'term-normal', state: 'working' },
      { node: 'term-text', state: 'working' }
    ])
  })

  it('forwards agent_opened and person_prompt booleans without leaking opener identifiers', async () => {
    await writeFile(file, JSON.stringify({
      schema: 1,
      collected_at,
      rows: [
        { node: 'term-manual', state: 'idle', person_prompt: true },
        { node: 'term-worker', state: 'working', opened_by: 'orchestrator-pane', person_prompt: false },
        { node: 'term-child', state: 'done', parent: 'external-director', person_prompt: true },
        { node: 'term-blank-opener', state: 'idle', opened_by: '   ', parent: '' }
      ]
    }))
    const result = await readLaneStatus(file, new Set(['term-manual', 'term-worker', 'term-child', 'term-blank-opener']))
    expect(result).toEqual({
      collected_at,
      rows: [
        { node: 'term-manual', state: 'idle', person_prompt: true },
        { node: 'term-worker', state: 'working', person_prompt: false, agent_opened: true },
        { node: 'term-child', state: 'done', person_prompt: true, agent_opened: true },
        { node: 'term-blank-opener', state: 'idle' }
      ]
    })
    expect(result?.rows.some(row => Object.hasOwn(row, 'opened_by') || Object.hasOwn(row, 'parent'))).toBe(false)
  })
})
