// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { KanbanView, type KanbanSession } from './KanbanView'
import { useAgentStatus } from '../../state/agentStatus'
import { useViewMode } from '../../state/viewMode'
import { useGitHubIssues } from '../../state/githubIssues'
import type { GitHubIssueCardView } from '@shared/github-issues'
import { useProjects } from '../../state/projects'
import { useExternalBoard } from '../../state/externalTaskBoard'
import { defaultTaskPlanning } from '@shared/task-planning'
import { setCardPriority } from '../../lib/kanban'
import type { ProjectKanban } from '@shared/types'

vi.mock('../../session/session', () => ({ useSession: () => ({ api: { githubIssues: {} } }) }))
vi.mock('./GitHubIssueCard', () => ({ GitHubIssueCard: ({ issue }: { issue: GitHubIssueCardView }) => <article className="provider-test">{issue.title}</article> }))
vi.mock('./CardModal', () => ({ CardModal: () => null }))
vi.mock('./CardMetaBar', () => ({ PRIORITIES: ['low', 'medium', 'high', 'urgent'].map(id => ({ id, label: id, color: '#fff' })) }))
vi.mock('./GitHubIssueSummaryModal', () => ({ GitHubIssueSummaryModal: () => null }))
vi.mock('../AccountChip', () => ({ AccountChip: () => null, useAccountChip: () => null }))
vi.mock('../ContextMeter', () => ({ ContextMeter: () => null }))
vi.mock('../../nodes/NodeStatusBadge', () => ({ NodeStatusBadge: () => null }))
vi.mock('../TaskPlanningBadge', () => ({ TaskPlanningBadge: () => null }))
vi.mock('../OrganizationBadge', () => ({ OrganizationBadge: () => null }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const host = document.createElement('div')
document.body.append(host)
const root = createRoot(host)
afterEach(() => act(() => root.render(null)))
const session = (id: string): KanbanSession => ({ id, title: id, kind: 'sticky', color: '#fff', spawn: {} })
const noop = vi.fn()
const props = { onOpenNode: noop, onCreateNode: noop, onRenameNode: noop, onEditSticky: noop,
  onDeleteNode: noop, onModalNodeChange: noop, onBrowserNav: noop }
const titles = () => [...host.querySelectorAll('.kanban-card__title')].map(el => el.textContent)
const choose = (mode: string) => act(() => { const select = host.querySelector<HTMLSelectElement>('[aria-label="Card order"]')!; select.value = mode; select.dispatchEvent(new Event('change', { bubbles: true })) })
it('derives visible session priority order and restores exact manual order without board writes', () => {
  useProjects.setState({ activeProjectId: 'synthetic' })
  useViewMode.setState({ kanbanSortByProject: {} })
  const sessions = [session('low'), session('high'), session('none')]
  const board: ProjectKanban = { columns: [{ id: 'c', title: 'Work', color: '#fff' }], assignments: sessions.map(s => ({ nodeId: s.id, columnId: 'c' })), meta: [{ nodeId: 'low', priority: 'low' }, { nodeId: 'high', priority: 'high' }] }
  const original = JSON.stringify(board), onChange = vi.fn()
  act(() => root.render(<KanbanView {...props} sessions={sessions} board={board} onChange={onChange} />))
  expect(titles()).toEqual(['low', 'high', 'none'])
  choose('priority')
  expect(titles()).toEqual(['high', 'low', 'none'])
  expect([...host.querySelectorAll('.kanban-card--session')].every(el => el.getAttribute('draggable') === 'true')).toBe(true)
  act(() => root.render(<KanbanView {...props} sessions={sessions} board={setCardPriority(board, 'none', 'urgent')} onChange={onChange} />))
  expect(titles()).toEqual(['none', 'high', 'low'])
  choose('manual')
  expect(titles()).toEqual(['low', 'high', 'none'])
  expect(onChange).not.toHaveBeenCalled()
  expect(JSON.stringify(board)).toBe(original)
})
it('sorts after support folding and category filtering, without promoting a parent', () => {
  useProjects.setState({ activeProjectId: 'synthetic' })
  useViewMode.setState({ kanbanSortByProject: { synthetic: 'priority' } })
  const parent = { ...session('parent'), taskPlanning: defaultTaskPlanning('parent-task-1234', 'implementation') }
  const child = { ...session('child'), taskPlanning: { ...defaultTaskPlanning('child-task-1234', 'research'), relationship: 'support' as const, parentTaskId: 'parent-task-1234' } }
  const pinned = { ...session('pinned'), pinned: true, taskPlanning: child.taskPlanning }
  const board: ProjectKanban = { columns: [], assignments: [], meta: [{ nodeId: 'child', priority: 'urgent' }, { nodeId: 'pinned', priority: 'high' }] }
  act(() => root.render(<KanbanView {...props} sessions={[parent, child, pinned, session('unrelated')]} board={board} onChange={noop} />))
  expect(titles()).toEqual(['pinned', 'parent', 'unrelated'])
  expect(host.textContent).toContain('1 urgent')
  act(() => { const select = host.querySelector<HTMLSelectElement>('[aria-label="Work category"]')!; select.value = 'research'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(titles()).toEqual(['pinned', 'parent'])
})

it('keeps provider lane and pagination order while changing only session order', () => {
  useProjects.setState({ activeProjectId: 'provider-synthetic' })
  useViewMode.setState({ kanbanSortByProject: {} })
  const issue = (id: number): GitHubIssueCardView => ({ id, number: id, title: `issue-${id}`, body: '', state: 'open', stateReason: null, htmlUrl: 'https://example.test', apiUrl: 'https://example.test', labels: [], assignees: [], createdAt: '2026-10-13', updatedAt: '2026-10-13', locked: false, columnId: null, conflict: null })
  useGitHubIssues.setState({ connect: async () => () => {}, projects: { 'provider-synthetic': {
    pages: { ungrouped: { items: [issue(8), issue(2)], counts: { ungrouped: 7 }, partial: false, readOnly: false, nextCursor: 'cursor' } },
    columns: [], moving: {}, loading: false, labelFilter: [], issueStatus: {}, generation: 1, loadGeneration: 1
  } } })
  const board: ProjectKanban = { columns: [], assignments: [], github: { repository: 'synthetic/repository', columnMappings: [] }, meta: [{ nodeId: 'second', priority: 'urgent' }] }
  act(() => root.render(<KanbanView {...props} sessions={[session('first'), session('second')]} board={board} onChange={noop} />))
  const laneOrder = () => [...host.querySelectorAll('.kanban-col__cards .kanban-card__title, .kanban-col__cards .provider-test')].map(el => el.textContent)
  expect(laneOrder()).toEqual(['first', 'second', 'issue-8', 'issue-2'])
  choose('priority')
  expect(laneOrder()).toEqual(['second', 'first', 'issue-8', 'issue-2'])
  expect(host.textContent).toContain('Show more issues')
  choose('manual')
  expect(laneOrder()).toEqual(['first', 'second', 'issue-8', 'issue-2'])
})

it('groups native cards by the live task field and preserves saved canvas assignments', () => {
  const project = 'task-columns-test'
  const previous = useExternalBoard.getState()
  const previousProject = useProjects.getState().activeProjectId
  const parentPlan = defaultTaskPlanning('parent-outcome', 'implementation')
  const sessions = [
    { ...session('parent'), taskPlanning: parentPlan },
    { ...session('child'), taskPlanning: { ...defaultTaskPlanning('child-outcome', 'research'),
      relationship: 'support' as const, parentTaskId: parentPlan.taskId } },
    session('unlinked')
  ]
  const board: ProjectKanban = { columns: [{ id: 'ops', title: 'Ops', color: '#fff' }],
    assignments: sessions.map(s => ({ nodeId: s.id, columnId: 'ops' })) }
  const parent = { nodeId: 'parent', task: 'one', workflow: 'Product', stage: 'Working',
    urgency: 'Soon', priority: null, reason: null }
  const child = { ...parent, nodeId: 'child', task: 'two', workflow: 'Tools', stage: 'Waiting' }
  const onChange = vi.fn()
  const headings = () => Array.from(host.querySelectorAll('.kanban-col__title'), el => el.textContent)
  const cardsIn = (column: string, row: string) => {
    const tr = Array.from(host.querySelectorAll('tbody tr')).find(tr => tr.querySelector('th')?.textContent === row)
    return Array.from(tr!.querySelectorAll(`td[data-column="${column}"] .kanban-card`), el => el.getAttribute('data-node-id'))
  }
  const changeColumns = (label: string) => act(() => {
    Array.from(host.querySelectorAll<HTMLButtonElement>('[aria-label="Board view"] button'))
      .find(button => button.textContent === label)!.click()
  })
  try {
    useProjects.setState({ activeProjectId: project })
    useExternalBoard.setState({ project, url: 'https://example.test/board', homeUrl: 'https://workspace.example/work-board', available: true,
      columns: { workflows: ['Product', 'Tools', 'Empty workflow'], stages: ['Ready', 'Working', 'Waiting'] },
      tasks: new Map([['parent', parent], ['child', child]]) })
    act(() => root.render(<KanbanView {...props} board={board} sessions={sessions} onChange={onChange} />))
    expect(host.querySelector<HTMLAnchorElement>('a[href="https://workspace.example/work-board"]')?.textContent?.trim()).toBe('Work Board ↗')
    expect(headings()).toEqual(['Ungrouped', 'Ops'])
    expect(host.querySelector('[data-node-id="parent"]')?.getAttribute('draggable')).toBe('true')
    changeColumns('Workflow')
    expect(headings()).toEqual(['Product', 'Tools', 'Empty workflow'])
    expect(cardsIn('Tools', 'Waiting')).toEqual(['child'])
    expect(host.querySelector('section[aria-label="No linked task"] .kanban-card')?.getAttribute('data-node-id')).toBe('unlinked')
    changeColumns('Stage')
    expect(headings()).toEqual(['Ready', 'Working', 'Waiting'])
    expect(cardsIn('Waiting', 'Tools')).toEqual(['child'])
    act(() => useExternalBoard.setState({ tasks: new Map([['parent', parent], ['child', { ...child, stage: 'Ready' }]]) }))
    expect(cardsIn('Ready', 'Tools')).toEqual(['child'])
    expect(cardsIn('Waiting', 'Tools')).toEqual([])
    changeColumns('Groups')
    expect(headings()).toEqual(['Ungrouped', 'Ops'])
    expect(onChange).not.toHaveBeenCalled()
  } finally {
    act(() => { useExternalBoard.setState(previous); useProjects.setState({ activeProjectId: previousProject }) })
  }
})

it('restores a project’s Lanes selection, falls back to Groups, and keeps group bytes intact after a drag', () => {
  const project = 'lanes-view-test'
  const previousBoard = useExternalBoard.getState()
  const previousProject = useProjects.getState().activeProjectId
  const previousView = useViewMode.getState().kanbanColumnsByProject
  const previousStorage = localStorage.getItem('nodeterm.projectKanbanColumns')
  const board: ProjectKanban = {
    columns: [{ id: 'ops', title: 'Ops', color: '#fff' }],
    assignments: [{ nodeId: 'working', columnId: 'ops' }],
    manualAssignments: { working: true }
  }
  const original = JSON.stringify(board)
  let saved = original
  const onChange = vi.fn((next: ProjectKanban) => { saved = JSON.stringify(next) })
  const onModalNodeChange = vi.fn()
  const summary = '<img src=x onerror="alert(1)"> A very long synthetic lane summary'
  const collected_at = new Date(2020, 0, 1, 9, 5).toISOString()
  const boardModeButtons = () => [...host.querySelectorAll<HTMLButtonElement>('.kanban-board-view button')]
  const select = (mode: string) => act(() => boardModeButtons().find(button => button.textContent === mode)!.click())
  const card = (id: string) => host.querySelector(`[data-node-id="${id}"]`)!
  const drag = (target: Element, type: string, dataTransfer: object) => {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
    act(() => { target.dispatchEvent(event) })
    return event
  }

  try {
    const sessions = [{ ...session('working'), kind: 'terminal' as const }, { ...session('waiting'), kind: 'terminal' as const },
      { ...session('featured'), kind: 'terminal' as const },
      { ...session('lead'), kind: 'terminal' as const, taskPlanning: defaultTaskPlanning('lead-task-1234', 'implementation') },
      { ...session('helper'), kind: 'terminal' as const, taskPlanning: { ...defaultTaskPlanning('helper-task-1234', 'research'),
        relationship: 'support' as const, parentTaskId: 'lead-task-1234' } },
      // The recorder lists neither of these. One is an agent this app can see asking for an answer, the other a bare shell.
      { ...session('unseen-agent'), kind: 'terminal' as const, agentId: 'claude' },
      { ...session('plain-shell'), kind: 'terminal' as const }]
    act(() => useAgentStatus.setState({ byId: { 'unseen-agent': { state: 'blocked', stateAt: Date.now(), unread: false } } }))
    // The card menu measures itself. The test DOM has nothing to measure with.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const menuText = (id: string) => {
      act(() => { card(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })) })
      const text = document.body.textContent ?? ''
      act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      return text
    }
    act(() => {
      useProjects.setState({ activeProjectId: project })
      useViewMode.setState({ kanbanColumnsByProject: { [project]: 'lanes' } })
      useExternalBoard.setState({
        project, url: 'https://example.test/board', available: true, linkPage: 'https://example.test/link',
        columns: { workflows: ['Ops'], stages: ['Waiting'] },
        tasks: new Map([['waiting', { nodeId: 'waiting', task: 'W-1', workflow: 'Ops', stage: 'Waiting', urgency: null, reason: null, priority: null }]]),
        featuredSession: { label: 'Current', nodeId: 'featured' },
        laneStatus: undefined
      })
      root.render(<KanbanView {...props} sessions={sessions} board={board} onChange={onChange} onModalNodeChange={onModalNodeChange} />)
    })
    expect(boardModeButtons().map(button => button.textContent)).toEqual(['Groups', 'Workflow', 'Stage'])
    expect(boardModeButtons()[0].getAttribute('aria-pressed')).toBe('true')
    expect(card('working').closest('.kanban-col')?.textContent).toContain('Ops')
    // The featured session is held out of the groups, and a card can be moved between them.
    expect(host.querySelector('[data-node-id="featured"]')).toBeNull()
    // A supporting session is folded into its lead's card.
    expect(card('lead').textContent).toContain('1 supporting sessions')
    expect(host.querySelector('[data-node-id="helper"]')).toBeNull()
    expect(menuText('working')).toContain('Move to')

    act(() => useExternalBoard.setState({ laneStatus: { collected_at, rows: [
      { node: 'working', state: 'working', turn: { text: { head: summary } } },
      { node: 'waiting', state: 'waiting', waiting_on: 'a build queue' },
      { node: 'featured', state: 'done' },
      { node: 'lead', state: 'working' },
      { node: 'helper', state: 'waiting', needs_person: true, waiting_on: 'an answer' }
    ] } }))
    expect(boardModeButtons().map(button => button.textContent)).toEqual(['Groups', 'Workflow', 'Stage', 'Lanes'])
    expect(boardModeButtons()[3].getAttribute('aria-pressed')).toBe('true')
    expect(host.textContent).toContain('Lanes as of 9:05')
    expect(host.textContent).toContain('the lane recorder may have stopped')
    expect(card('working').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Working')
    expect(card('waiting').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Waiting')
    // Every session is a lane: the featured one sits in its own state's column, and nothing can be moved here.
    expect(card('featured').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Done')
    // A supporting session that needs a person must not hide inside its lead's card.
    expect(card('helper').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Needs you')
    expect(card('lead').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Working')
    expect(card('lead').textContent).not.toContain('supporting sessions')
    expect(host.querySelectorAll('[data-node-id="helper"]')).toHaveLength(1)
    // No catch-all column. An agent the recorder cannot see goes by its own badge, and says its detail is missing.
    expect([...host.querySelectorAll('.kanban-board__columns--lanes .kanban-col')].map(column => column.getAttribute('aria-label'))).toEqual(
      ['Working', 'Needs you', 'Waiting', 'Parked', 'Done', 'Idle, no reason known'])
    expect(card('unseen-agent').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Needs you')
    expect(card('unseen-agent').querySelector('.kanban-card__lane-summary')?.textContent).toBe('Not in the lane record yet')
    // A bare shell is not a lane: it is left to Groups and counted, never dropped without a word.
    expect(host.querySelector('[data-node-id="plain-shell"]')).toBeNull()
    expect(host.querySelector('.kanban-lanes-as-of')?.textContent).toContain('1 card that is not an agent is in Groups')
    act(() => useAgentStatus.setState({ byId: { 'unseen-agent': { state: 'working', stateAt: Date.now(), unread: false } } }))
    expect(card('unseen-agent').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Working')
    expect(menuText('working')).not.toContain('Move to')
    const line = card('working').querySelector('.kanban-card__lane-summary')
    expect(line?.textContent).toBe(summary)
    expect(line?.getAttribute('title')).toBe(summary)
    expect(line?.querySelector('img')).toBeNull()

    const transfer = { setData: vi.fn(), types: ['application/x-nodeterm-task-link'] }
    expect(card('working').getAttribute('draggable')).toBe('false')
    expect(drag(card('working'), 'dragstart', transfer).defaultPrevented).toBe(true)
    drag(card('waiting'), 'dragover', transfer)
    drag(card('waiting'), 'drop', transfer)
    drag(card('waiting').closest('.kanban-col')!, 'drop', transfer)
    drag(card('working'), 'dragend', transfer)
    expect(transfer.setData).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
    expect(saved).toBe(original)
    expect(JSON.stringify(board)).toBe(original)

    act(() => (card('working').querySelector('.kanban-card__title') as HTMLButtonElement).click())
    expect(onModalNodeChange).toHaveBeenLastCalledWith('working')
    select('Groups')
    expect(card('working').getAttribute('draggable')).toBe('true')
    expect(card('working').closest('.kanban-col')?.textContent).toContain('Ops')
    expect(card('working').querySelector('.kanban-card__lane-summary')).toBeNull()
    expect(host.querySelector('[data-node-id="plain-shell"]')).not.toBeNull()
    expect(card('unseen-agent').querySelector('.kanban-card__lane-summary')).toBeNull()
    select('Lanes')
    expect(JSON.parse(localStorage.getItem('nodeterm.projectKanbanColumns')!)[project]).toBe('lanes')

    // A remembered Lanes choice with nothing read yet says so, instead of drawing seven empty columns.
    act(() => useExternalBoard.setState({ laneStatus: undefined, reading: true }))
    expect(host.querySelector('.kanban-lanes-reading')?.textContent).toBe('Reading lane status…')
    expect(host.querySelector('.kanban-board__columns--lanes')).toBeNull()
    expect(boardModeButtons().map(button => button.textContent)).toContain('Groups')
    act(() => useExternalBoard.setState({ reading: false }))
    expect(host.querySelector('.kanban-lanes-reading')).toBeNull()

    act(() => useExternalBoard.setState({ project: 'another-project' }))
    expect(host.querySelector('.kanban-board__columns--lanes')).toBeNull()
    expect(card('working').closest('.kanban-col')?.textContent).toContain('Ops')
    expect(useViewMode.getState().kanbanColumnsByProject[project]).toBe('lanes')
  } finally {
    act(() => {
      useExternalBoard.setState(previousBoard)
      useProjects.setState({ activeProjectId: previousProject })
      useViewMode.setState({ kanbanColumnsByProject: previousView })
    })
    if (previousStorage === null) localStorage.removeItem('nodeterm.projectKanbanColumns')
    else localStorage.setItem('nodeterm.projectKanbanColumns', previousStorage)
    vi.unstubAllGlobals()
    useAgentStatus.setState({ byId: {} })
  }
})
