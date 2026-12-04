// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttentionRail } from './AttentionRail'
import { nextAttentionNodeId } from '../lib/attentionRail'
import { useAgentStatus } from '../state/agentStatus'
import { useExternalBoard } from '../state/externalTaskBoard'
import { useProjects } from '../state/projects'
import { matchesShortcut } from '@shared/shortcut'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = Date.parse('2026-12-03T12:30:00Z')
const PROJECT_ID = 'attention-rail-test'

describe('AttentionRail', () => {
  let host: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    useProjects.setState({ activeProjectId: PROJECT_ID })
    useAgentStatus.setState({ byId: {}, lastSeenById: {} })
    useExternalBoard.setState({
      project: PROJECT_ID,
      available: true,
      laneStatusConfigured: true,
      laneStatus: undefined,
      tasks: new Map()
    })
  })

  afterEach(() => {
    act(() => root.render(null))
    host.remove()
    useAgentStatus.setState({ byId: {}, lastSeenById: {} })
  })

  it('stays hidden when there are no attention items', () => {
    act(() => {
      root.render(
        <AttentionRail
          nodes={[{ id: 'n1', title: 'Quiet shell' }]}
          onFocusNode={vi.fn()}
          onJumpNext={vi.fn()}
          now={NOW}
        />
      )
    })
    expect(host.querySelector('.attention-rail')).toBeNull()
  })

  it('groups Needs you and Unread replies newest-first, highlights >15m age warm, focuses on click, and marks seen inline without panning', () => {
    const onFocusNode = vi.fn()
    const onJumpNext = vi.fn()
    const nodes = [
      { id: 'working', title: 'Active build' },
      { id: 'blocked', title: 'Permission ask' },
      { id: 'lane-ask', title: 'Lane wait' },
      { id: 'unread-old', title: 'Older reply' },
      { id: 'unread-new', title: 'Newest reply' }
    ]
    act(() => {
      useAgentStatus.setState({
        byId: {
          working: { state: 'working', unread: true, stateAt: NOW - 60_000, lastEventAt: NOW - 60_000 },
          blocked: { state: 'blocked', unread: true, reason: 'Approve bash command', stateAt: NOW - 3 * 60_000, lastEventAt: NOW - 3 * 60_000 },
          'unread-new': { state: 'done', unread: true, reason: 'Hook fallback line', stateAt: NOW - 2 * 60_000, lastEventAt: NOW - 2 * 60_000 }
        },
        lastSeenById: {}
      })
      useExternalBoard.setState({
        project: PROJECT_ID,
        laneStatus: {
          collected_at: new Date(NOW).toISOString(),
          rows: [
            { node: 'lane-ask', state: 'waiting', needs_person: true, waiting_on: 'Confirm deploy', turn_ended_at: new Date(NOW - 20 * 60_000).toISOString() },
            { node: 'unread-old', state: 'done', unseen: true, reply_summary: 'Tests are green', turn_ended_at: new Date(NOW - 18 * 60_000).toISOString() },
            { node: 'unread-new', state: 'idle', unseen: true, reply_summary: 'Ready for review', turn_ended_at: new Date(NOW - 2 * 60_000).toISOString() }
          ]
        }
      })
      root.render(
        <AttentionRail
          nodes={nodes}
          onFocusNode={onFocusNode}
          onJumpNext={onJumpNext}
          shortcutHint="Alt+N"
          now={NOW}
        />
      )
    })

    // Working nodes never appear in the rail.
    expect(host.querySelector('[data-node-id="working"]')).toBeNull()

    const needsSection = host.querySelector('section[aria-label="Needs you"]')!
    const unreadSection = host.querySelector('section[aria-label="Unread replies"]')!
    expect([...needsSection.querySelectorAll('.attention-rail__item')].map((el) => el.getAttribute('data-node-id'))).toEqual([
      'blocked',
      'lane-ask'
    ])
    expect([...unreadSection.querySelectorAll('.attention-rail__item')].map((el) => el.getAttribute('data-node-id'))).toEqual([
      'unread-new',
      'unread-old'
    ])

    // Summary preview and compact relative ages (+ amber warm class past 15m).
    const newRow = unreadSection.querySelector('[data-node-id="unread-new"]')!
    const oldRow = unreadSection.querySelector('[data-node-id="unread-old"]')!
    expect(newRow.querySelector('.attention-rail__item-preview')?.textContent).toBe('Ready for review')
    expect(newRow.querySelector('.attention-rail__age')?.textContent).toBe('2m')
    expect(newRow.querySelector('.attention-rail__age')?.classList.contains('attention-rail__age--warm')).toBe(false)
    expect(oldRow.querySelector('.attention-rail__item-preview')?.textContent).toBe('Tests are green')
    expect(oldRow.querySelector('.attention-rail__age')?.textContent).toBe('18m')
    expect(oldRow.querySelector('.attention-rail__age')?.classList.contains('attention-rail__age--warm')).toBe(true)

    // Clicking an item focuses that card on the canvas.
    act(() => {
      newRow.querySelector<HTMLButtonElement>('.attention-rail__item-main')!.click()
    })
    expect(onFocusNode).toHaveBeenCalledTimes(1)
    expect(onFocusNode).toHaveBeenCalledWith('unread-new')

    // Clicking inline mark-seen marks the item read in place without calling onFocusNode or shifting the list.
    act(() => {
      oldRow.querySelector<HTMLButtonElement>('.attention-rail__mark-seen')!.click()
    })
    expect(onFocusNode).toHaveBeenCalledTimes(1)
    expect([...host.querySelectorAll('section[aria-label="Unread replies"] .attention-rail__item')].map((el) => el.getAttribute('data-node-id'))).toEqual([
      'unread-new',
      'unread-old'
    ])
    const heldOld = host.querySelector('[data-node-id="unread-old"]')!
    expect(heldOld.classList.contains('attention-rail__item--read')).toBe(true)
    expect(heldOld.querySelector('.attention-rail__read-pill')?.textContent).toBe('READ')
    const resortBtn = host.querySelector<HTMLButtonElement>('.attention-rail__resort')!
    expect(resortBtn.textContent).toBe('Re-sort · 1')

    // Collapse to compact pill shows active count (3) and expands back.
    act(() => {
      host.querySelector<HTMLButtonElement>('.attention-rail__toggle')!.click()
    })
    const pill = host.querySelector<HTMLButtonElement>('.attention-rail__pill')!
    expect(pill.textContent).toContain('Attention · 3')
    expect(pill.classList.contains('attention-rail__pill--unread')).toBe(true)

    act(() => {
      pill.click()
    })
    expect(host.querySelector('.attention-rail__body')).not.toBeNull()

    // Clicking Re-sort sweeps the held read item cleanly.
    act(() => {
      host.querySelector<HTMLButtonElement>('.attention-rail__resort')!.click()
    })
    expect(host.querySelector('[data-node-id="unread-old"]')).toBeNull()
    expect(host.querySelector('.attention-rail__resort')).toBeNull()
  })

  it('uses live Antigravity turnUpdatedAt to show turn age and warm highlight on Neon cards', () => {
    act(() => {
      useAgentStatus.setState({
        byId: {
          'neon-1': {
            unread: true,
            antigravity: { active: true, observedAt: NOW, turn: 'idle', turnUpdatedAt: NOW - 45 * 60_000 }
          }
        },
        lastSeenById: {}
      })
      root.render(
        <AttentionRail
          nodes={[{ id: 'neon-1', title: 'Neon lane' }]}
          onFocusNode={vi.fn()}
          onJumpNext={vi.fn()}
          now={NOW}
        />
      )
    })
    const row = host.querySelector('[data-node-id="neon-1"]')!
    expect(row.querySelector('.attention-rail__age')?.textContent).toBe('45m')
    expect(row.querySelector('.attention-rail__age')?.classList.contains('attention-rail__age--warm')).toBe(true)
  })

  it('cycles cleanly across Needs you and Unread items and matches Alt+N across platforms', () => {
    const ordered = ['ask-1', 'unread-1', 'unread-2']
    expect(nextAttentionNodeId(ordered, null)).toBe('ask-1')
    expect(nextAttentionNodeId(ordered, 'ask-1')).toBe('unread-1')
    expect(nextAttentionNodeId(ordered, 'unread-1')).toBe('unread-2')
    expect(nextAttentionNodeId(ordered, 'unread-2')).toBe('ask-1')
    expect(nextAttentionNodeId([], 'ask-1')).toBeNull()

    // Linux/Windows Alt+N and macOS Option+N dead-key fallback (code: 'KeyN').
    expect(matchesShortcut({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: true, key: 'n' }, 'Alt+N', false)).toBe(true)
    expect(matchesShortcut({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: true, key: 'Dead', code: 'KeyN' }, 'Alt+N', true)).toBe(true)
  })
})
