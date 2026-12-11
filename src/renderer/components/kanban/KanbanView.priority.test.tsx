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

it('uses Lanes for configured projects and shares model, label and workflow filters with Lights', () => {
  const project = 'lanes-view-test'
  const previousBoard = useExternalBoard.getState()
  const previousProject = useProjects.getState().activeProjectId
  const previousView = useViewMode.getState().kanbanColumnsByProject
  const board: ProjectKanban = {
    columns: [{ id: 'ops', title: 'Ops', color: '#fff' }],
    assignments: [{ nodeId: 'working', columnId: 'ops' }],
    manualAssignments: { working: true },
    labels: [{ id: 'in-review', name: 'In review', color: 'blue' }],
    meta: [{ nodeId: 'waiting', labels: ['in-review'] }]
  }
  const original = JSON.stringify(board)
  let saved = original
  const onChange = vi.fn((next: ProjectKanban) => { saved = JSON.stringify(next) })
  const onModalNodeChange = vi.fn()
  const summary = '<img src=x onerror="alert(1)"> A very long synthetic lane summary'
  const collected_at = new Date(2020, 0, 1, 9, 5).toISOString()
  const boardModeButtons = () => [...host.querySelectorAll<HTMLButtonElement>('.kanban-board-view button')]
  const select = (mode: string) => act(() => boardModeButtons().find(button => button.textContent === mode)!.click())
  const filter = (label: string, value: string) => act(() => {
    const input = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
    input.value = value
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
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
      { ...session('unseen-agent'), kind: 'terminal' as const, agentId: 'claude', agentModel: 'claude-sonnet-4-5' },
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
      useViewMode.setState({ kanbanColumnsByProject: { [project]: 'stage' } })
      useExternalBoard.setState({
        project, url: 'https://example.test/board', available: true, linkPage: 'https://example.test/link',
        columns: { workflows: ['Ops'], stages: ['Waiting'] },
        tasks: new Map([['waiting', { nodeId: 'waiting', task: 'W-1', workflow: 'Ops', stage: 'Waiting', urgency: null, reason: null, priority: null }]]),
        featuredSession: { label: 'Current', nodeId: 'featured' },
        laneStatusConfigured: true, laneStatus: undefined, reading: true
      })
      root.render(<KanbanView {...props} sessions={sessions} board={board} onChange={onChange} onModalNodeChange={onModalNodeChange} />)
    })
    expect(boardModeButtons().map(button => button.textContent)).toEqual(['Columns', 'Lights'])
    expect(boardModeButtons()[0].getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.kanban-lanes-reading')?.textContent).toBe('Reading lane status…')
    expect(host.querySelector('.kanban-board__columns--lanes')).toBeNull()
    expect(host.textContent).not.toContain('Agents & more')
    expect(host.querySelector('.kanban-header a')).toBeNull()

    act(() => useExternalBoard.setState({ reading: false, laneStatus: { collected_at, rows: [
      { node: 'working', state: 'working', model: 'claude-opus-5-5[1m]', turn: { text: { head: summary } }, area: 'Tools' },
      { node: 'waiting', state: 'waiting', waiting_on: 'a build queue', model: 'gpt-6.2-sol', area: 'Tools', next: 'Open the build', parentNodeId: 'working' },
      { node: 'featured', state: 'done' },
      { node: 'lead', state: 'working' },
      { node: 'helper', state: 'waiting', needs_person: true, waiting_on: 'an answer' }
    ] } }))
    expect(boardModeButtons().map(button => button.textContent)).toEqual(['Columns', 'Lights'])
    expect(host.textContent).toContain('Lanes as of 9:05')
    expect(host.textContent).toContain('the lane recorder may have stopped')
    expect(card('working').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Working')
    expect(card('waiting').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Waiting')
    // Every session is a lane: the featured one sits in its own state's column, and nothing can be moved here.
    // A finished card rests in Parked.
    expect(card('featured').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Parked')
    // A supporting session that needs a person must not hide inside its lead's card.
    expect(card('helper').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Needs you')
    expect(card('lead').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Working')
    expect(card('lead').textContent).not.toContain('supporting sessions')
    expect(host.querySelectorAll('[data-node-id="helper"]')).toHaveLength(1)
    // Fixed lane columns include Terminals so plain shells stay visible on the board.
    expect([...host.querySelectorAll('.kanban-board__columns--lanes .kanban-col')].map(column => column.getAttribute('aria-label'))).toEqual(
      ['Working', 'Needs you', 'Unseen replies', 'Your turn', 'Waiting', 'Parked', 'Replaced', 'Stopped', 'Terminals'])
    // Stopped counts the cards the recorder knows no reason for; an agent it has not listed yet is not one.
    expect(host.querySelector('.kanban-col__unexplained')).toBeNull()
    expect(card('unseen-agent').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Needs you')
    expect(card('unseen-agent').querySelector('.kanban-card__lane-summary')?.textContent).toBe('Not in the lane record yet')
    // A plain non-agentic terminal appears in the Terminals column instead of disappearing behind the board.
    expect(card('plain-shell').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Terminals')
    expect(card('plain-shell').querySelector('.kanban-card__lane-summary')?.textContent).toBe('Plain terminal')
    act(() => useAgentStatus.setState({ byId: { 'unseen-agent': { state: 'working', stateAt: Date.now(), unread: false } } }))
    expect(card('unseen-agent').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Working')
    expect(menuText('working')).not.toContain('Move to')
    expect(menuText('working')).not.toContain('Open workflow board')
    const line = card('working').querySelector('.kanban-card__lane-summary')
    expect(line?.textContent).toBe(summary)
    expect(line?.getAttribute('title')).toBe(summary)
    expect(line?.querySelector('img')).toBeNull()
    // A stopped card says why it stopped, and one stopped for no known reason is counted in the header.
    act(() => useExternalBoard.setState({ laneStatus: { collected_at, rows: [
      { node: 'working', state: 'working', model: 'claude-opus-5-5[1m]', turn: { text: { head: summary } }, area: 'Tools' },
      { node: 'waiting', state: 'waiting', waiting_on: 'a build queue', model: 'gpt-6.2-sol', area: 'Tools', next: 'Open the build', parentNodeId: 'working' },
      { node: 'featured', state: 'idle', reason: 'unknown' },
      { node: 'lead', state: 'idle', reason: 'turn ended in an error' },
      { node: 'helper', state: 'waiting', needs_person: true, waiting_on: 'an answer' }
    ] } }))
    expect(card('lead').closest('.kanban-col')?.getAttribute('aria-label')).toBe('Stopped')
    expect(card('lead').querySelector('.kanban-card__lane-summary')?.textContent).toBe('Turn ended in an error')
    expect(card('featured').querySelector('.kanban-card__lane-summary')?.textContent).toBe('No reason known')
    expect(host.querySelector('.kanban-col[aria-label="Stopped"] .kanban-col__unexplained')?.textContent).toBe('1 with no reason known')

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

    filter('Model', 'model:gpt-6.2-sol')
    expect(titles()).toEqual(['waiting'])
    select('Lights')
    const lights = () => [...host.querySelectorAll<HTMLButtonElement>('.lane-lights__node')]
    expect(lights().map(light => light.getAttribute('aria-label'))).toEqual(['waiting, Waiting'])
    act(() => lights()[0].click())
    const detail = host.querySelector('.lane-lights__detail')!
    expect(detail.textContent).toContain('a build queue')
    expect(detail.textContent).toContain('Open the build')
    expect(host.querySelector('.lane-lights__edge')).toBeNull()
    act(() => [...detail.querySelectorAll('button')].find(button => button.textContent === 'Open terminal')!.click())
    expect(onModalNodeChange).toHaveBeenLastCalledWith('waiting')
    filter('Model', '')
    expect(host.querySelectorAll('.lane-lights__edge')).toHaveLength(1)
    act(() => host.querySelector<HTMLButtonElement>('.kanban-filter-btn')!.click())
    act(() => [...host.querySelectorAll<HTMLButtonElement>('.kanban-filter-row')]
      .find(button => button.textContent === 'In review')!.click())
    expect(lights().map(light => light.textContent)).toEqual(['waiting'])
    select('Columns')
    expect(titles()).toEqual(['waiting'])
    act(() => host.querySelector<HTMLButtonElement>('.kanban-filter-clear')!.click())
    act(() => host.querySelector<HTMLButtonElement>('.kanban-filter-btn')!.click())
    select('Lights')
    filter('Workflow', 'Ops')
    expect(lights().map(light => light.textContent)).toEqual(['waiting'])
    select('Columns')
    expect(titles()).toEqual(['waiting'])
    filter('Model', 'model:Opus 5.5')
    expect(titles()).toEqual([])
    select('Lights')
    expect(host.textContent).toContain('No lanes match the current filters.')

    act(() => useExternalBoard.setState({ laneStatus: undefined }))
    expect(host.textContent).toContain('Lane directory unavailable')
    expect(boardModeButtons().map(button => button.textContent)).toEqual(['Columns', 'Lights'])
    act(() => useExternalBoard.setState({ project: 'another-project' }))
    expect(host.querySelector('.kanban-board__columns--lanes')).toBeNull()
    expect(card('working').closest('.kanban-col')?.textContent).toContain('Ops')
    expect(useViewMode.getState().kanbanColumnsByProject[project]).toBe('stage')
  } finally {
    act(() => {
      useExternalBoard.setState(previousBoard)
      useProjects.setState({ activeProjectId: previousProject })
      useViewMode.setState({ kanbanColumnsByProject: previousView })
      useAgentStatus.setState({ byId: {}, lastSeenById: {} })
    })
    vi.unstubAllGlobals()
  }
})

it('shows Unseen replies lane, neon UNREAD badge, and inline mark-seen button', () => {
  const project = 'lanes-unseen-test'
  const previousBoard = useExternalBoard.getState()
  const previousProject = useProjects.getState().activeProjectId
  const board: ProjectKanban = { columns: [], assignments: [] }
  const sessions = [
    { ...session('older'), kind: 'terminal' as const },
    { ...session('newer'), kind: 'terminal' as const }
  ]
  const onModalNodeChange = vi.fn()
  try {
    act(() => {
      useProjects.setState({ activeProjectId: project })
      useAgentStatus.setState({ byId: {}, lastSeenById: {} })
      useExternalBoard.setState({
        project,
        available: true,
        laneStatusConfigured: true,
        reading: false,
        laneStatus: {
          collected_at: '2026-12-03T12:00:00Z',
          rows: [
            { node: 'older', state: 'done', unseen: true, reply_summary: 'Older reply', turn_ended_at: '2026-12-03T11:00:00Z' },
            { node: 'newer', state: 'idle', unseen: true, reply_summary: 'Newer reply', turn_ended_at: '2026-12-03T11:55:00Z' }
          ]
        }
      })
      root.render(<KanbanView {...props} sessions={sessions} board={board} onChange={noop} onModalNodeChange={onModalNodeChange} />)
    })

    const unseenCol = host.querySelector('.kanban-col[aria-label="Unseen replies"]')!
    const lanesGrid = host.querySelector<HTMLElement>('.kanban-board__columns--lanes')!
    expect(lanesGrid.style.getPropertyValue('--lane-columns')).toBe('9')
    const unseenIds = [...unseenCol.querySelectorAll('.kanban-card')].map(el => el.getAttribute('data-node-id'))
    expect(unseenIds).toEqual(['newer', 'older'])
    const newerCard = unseenCol.querySelector('[data-node-id="newer"]')!
    expect(newerCard.classList.contains('kanban-card--unread')).toBe(true)
    expect(newerCard.querySelector('.kanban-card__unread')?.textContent).toBe('UNREAD')
    expect(newerCard.querySelector('.kanban-card__lane-summary')?.textContent).toBe('Newer reply')
    // Age and staleness live on the single shared NodeStatusBadge, never a duplicate card-level age line.
    expect(newerCard.querySelector('.kanban-card__lane-age')).toBeNull()

    // Inline mark-seen clears UNREAD immediately without opening the modal, AND keeps the card in the same spot until Re-sort.
    act(() => {
      newerCard.querySelector<HTMLButtonElement>('.kanban-card__mark-seen')!.click()
    })
    expect(onModalNodeChange).not.toHaveBeenCalledWith('newer')
    const heldOrder = [...host.querySelectorAll('.kanban-col[aria-label="Unseen replies"] .kanban-card')].map(
      el => el.getAttribute('data-node-id')
    )
    expect(heldOrder).toEqual(['newer', 'older'])
    const readNewerCard = host.querySelector('[data-node-id="newer"]')!
    expect(readNewerCard.classList.contains('kanban-card--unread')).toBe(false)
    expect(readNewerCard.querySelector('.kanban-card__read-pill')?.textContent).toBe('READ')
    const resortBtn = host.querySelector<HTMLButtonElement>('.kanban-lanes-resort')!
    expect(resortBtn.textContent).toBe('Re-sort · 1')

    // Keep unread restores UNREAD right in place.
    act(() => {
      readNewerCard.querySelector<HTMLButtonElement>('.kanban-card__keep-unread')!.click()
    })
    expect(host.querySelector('[data-node-id="newer"]')?.classList.contains('kanban-card--unread')).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('.kanban-lanes-resort')!.textContent).toBe('Re-sort')

    // Clicking the card itself opens the modal, marks it read, and still holds its exact slot until Re-sort.
    act(() => {
      host.querySelector<HTMLElement>('[data-node-id="newer"]')!.click()
    })
    expect(onModalNodeChange).toHaveBeenCalledWith('newer')
    expect([...host.querySelectorAll('.kanban-col[aria-label="Unseen replies"] .kanban-card')].map(
      el => el.getAttribute('data-node-id')
    )).toEqual(['newer', 'older'])
    expect(host.querySelector<HTMLButtonElement>('.kanban-lanes-resort')!.textContent).toBe('Re-sort · 1')

    // Clicking Re-sort releases held read cards into their underlying columns and re-sorts cleanly.
    act(() => {
      host.querySelector<HTMLButtonElement>('.kanban-lanes-resort')!.click()
    })
    expect([...host.querySelectorAll('.kanban-col[aria-label="Unseen replies"] .kanban-card')].map(
      el => el.getAttribute('data-node-id')
    )).toEqual(['older'])
    expect(host.querySelector('[data-node-id="newer"]')?.classList.contains('kanban-card--unread')).toBe(false)

    // Lane sort dropdown supports re-sorting (e.g., Stalest first / Unread first).
    const sortSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Lane sort"]')!
    expect(sortSelect.value).toBe('unread')
    act(() => {
      sortSelect.value = 'oldest'
      sortSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(sortSelect.value).toBe('oldest')
  } finally {
    act(() => {
      useExternalBoard.setState(previousBoard)
      useProjects.setState({ activeProjectId: previousProject })
      useAgentStatus.setState({ byId: {}, lastSeenById: {}, lastUserInputById: {} })
      useViewMode.setState({ laneOriginByProject: {} })
    })
  }
})

it('filters Lanes Columns and Lights by card origin (All, Typed by me, Agent-started)', () => {
  const project = 'lanes-origin-test'
  const previousBoard = useExternalBoard.getState()
  const previousProject = useProjects.getState().activeProjectId
  const previousOrigin = useViewMode.getState().laneOriginByProject
  const board: ProjectKanban = { columns: [], assignments: [] }
  const sessions: KanbanSession[] = [
    { ...session('manual-card'), kind: 'terminal' },
    { ...session('agent-worker'), kind: 'terminal', agentCreated: true },
    { ...session('agent-stepped-in'), kind: 'terminal', agentCreated: true },
    { ...session('recorder-opened'), kind: 'terminal' }
  ]
  const pickOrigin = (label: string) => act(() => {
    const btn = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Lane origin"] button')]
      .find((b) => b.textContent === label)!
    btn.click()
  })
  const pickLaneView = (label: string) => act(() => {
    const btn = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Lanes view"] button')]
      .find((b) => b.textContent === label)!
    btn.click()
  })
  try {
    act(() => {
      useProjects.setState({ activeProjectId: project })
      useViewMode.setState({ laneOriginByProject: {} })
      useAgentStatus.setState({ byId: {}, lastSeenById: {}, lastUserInputById: {} })
      useExternalBoard.setState({
        project,
        available: true,
        laneStatusConfigured: true,
        reading: false,
        laneStatus: {
          collected_at: '2026-12-03T12:00:00Z',
          rows: [
            { node: 'manual-card', state: 'working', person_prompt: true },
            { node: 'agent-worker', state: 'working', agent_opened: true, person_prompt: false },
            { node: 'agent-stepped-in', state: 'done', agent_opened: true, person_prompt: true },
            { node: 'recorder-opened', state: 'waiting', agent_opened: true, person_prompt: false }
          ]
        }
      })
      root.render(<KanbanView {...props} sessions={sessions} board={board} onChange={noop} />)
    })

    expect(titles().sort()).toEqual(['agent-stepped-in', 'agent-worker', 'manual-card', 'recorder-opened'])

    pickOrigin('Typed by me')
    expect(titles().sort()).toEqual(['agent-stepped-in', 'manual-card'])
    expect(useViewMode.getState().laneOriginByProject[project]).toBe('typed')

    // Lights view shares the same origin filter.
    pickLaneView('Lights')
    const lightLabels = () => [...host.querySelectorAll<HTMLButtonElement>('.lane-lights__node')].map((el) => el.textContent).sort()
    expect(lightLabels()).toEqual(['agent-stepped-in', 'manual-card'])

    // Typing into an agent-started card makes it appear under Typed by me too.
    act(() => {
      useAgentStatus.getState().recordUserInput('agent-worker', Date.parse('2026-12-03T12:01:00Z'))
    })
    expect(lightLabels()).toEqual(['agent-stepped-in', 'agent-worker', 'manual-card'])

    pickLaneView('Columns')
    pickOrigin('Agent-started')
    expect(titles().sort()).toEqual(['agent-stepped-in', 'agent-worker', 'recorder-opened'])
    expect(useViewMode.getState().laneOriginByProject[project]).toBe('agent')

    pickOrigin('All')
    expect(titles().sort()).toEqual(['agent-stepped-in', 'agent-worker', 'manual-card', 'recorder-opened'])
  } finally {
    act(() => {
      useExternalBoard.setState(previousBoard)
      useProjects.setState({ activeProjectId: previousProject })
      useViewMode.setState({ laneOriginByProject: previousOrigin })
      useAgentStatus.setState({ byId: {}, lastSeenById: {}, lastUserInputById: {} })
    })
  }
})

it('shows plain non-agentic terminals in Lanes Columns, Lights, origin filters, and promotes them when an agent starts', () => {
  const project = 'lanes-plain-terminal-test'
  const previousBoard = useExternalBoard.getState()
  const previousProject = useProjects.getState().activeProjectId
  const previousOrigin = useViewMode.getState().laneOriginByProject
  const board: ProjectKanban = { columns: [], assignments: [] }
  const sessions: KanbanSession[] = [
    { ...session('agent-1'), kind: 'terminal', agentId: 'claude', agentModel: 'claude-sonnet-4-5' },
    { ...session('plain-user'), kind: 'terminal' },
    { ...session('plain-agent'), kind: 'terminal', agentCreated: true },
    session('sticky-note')
  ]
  const onModalNodeChange = vi.fn()
  const onCreateNode = vi.fn(() => 'plain-user')
  const pickOrigin = (label: string) => act(() => {
    const btn = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Lane origin"] button')]
      .find((b) => b.textContent === label)!
    btn.click()
  })
  const pickLaneView = (label: string) => act(() => {
    const btn = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Lanes view"] button')]
      .find((b) => b.textContent === label)!
    btn.click()
  })
  try {
    act(() => {
      useProjects.setState({ activeProjectId: project })
      useViewMode.setState({ laneOriginByProject: {} })
      useAgentStatus.setState({ byId: {}, lastSeenById: {}, lastUserInputById: {} })
      useExternalBoard.setState({
        project,
        available: true,
        laneStatusConfigured: true,
        reading: false,
        laneStatus: {
          collected_at: '2026-12-11T05:00:00Z',
          rows: [{ node: 'agent-1', state: 'working', model: 'claude-sonnet-4-5' }]
        }
      })
      root.render(
        <KanbanView
          {...props}
          sessions={sessions}
          board={board}
          onChange={noop}
          onCreateNode={onCreateNode}
          onModalNodeChange={onModalNodeChange}
        />
      )
    })

    const terminalsCol = host.querySelector('.kanban-col[aria-label="Terminals"]')!
    expect([...terminalsCol.querySelectorAll('.kanban-card')].map((el) => el.getAttribute('data-node-id'))).toEqual([
      'plain-user',
      'plain-agent'
    ])
    // Non-terminal notes still stay off the Lanes board.
    expect(host.querySelector('[data-node-id="sticky-note"]')).toBeNull()
    // Plain terminals do not pollute the Model filter with an "Unknown model" option.
    const modelOptions = [...host.querySelectorAll<HTMLOptionElement>('select[aria-label="Model"] option')].map(
      (opt) => opt.value
    )
    expect(modelOptions).not.toContain('unknown')

    // Clicking + New terminal opens its modal immediately while keeping it visible in Terminals.
    act(() => {
      host.querySelector<HTMLButtonElement>('.kanban-header__new-terminal')!.click()
    })
    expect(onCreateNode).toHaveBeenCalledWith({ kind: 'terminal' }, null)
    expect(onModalNodeChange).toHaveBeenLastCalledWith('plain-user')

    // Origin filter includes manually opened plain terminals under Typed by me and agent-opened under Agent-started.
    pickOrigin('Typed by me')
    expect([...host.querySelectorAll('.kanban-col[aria-label="Terminals"] .kanban-card')].map((el) => el.getAttribute('data-node-id'))).toEqual(['plain-user'])
    pickOrigin('Agent-started')
    expect([...host.querySelectorAll('.kanban-col[aria-label="Terminals"] .kanban-card')].map((el) => el.getAttribute('data-node-id'))).toEqual(['plain-agent'])
    pickOrigin('All')

    // Lights view groups plain terminals into a Terminals district with Plain terminal summary.
    pickLaneView('Lights')
    const lightBtn = [...host.querySelectorAll<HTMLButtonElement>('.lane-lights__node')].find(
      (el) => el.textContent === 'plain-user'
    )!
    expect(lightBtn.closest('.lane-lights__district')?.getAttribute('aria-label')).toBe('Terminals')
    act(() => lightBtn.click())
    expect(host.querySelector('.lane-lights__detail')?.textContent).toContain('Plain terminal')

    // When an agent starts inside a plain terminal, it promotes out of Terminals to Working.
    pickLaneView('Columns')
    act(() => {
      useAgentStatus.setState({
        byId: { 'plain-user': { agentId: 'claude', state: 'working', stateAt: Date.now(), unread: false } }
      })
    })
    expect(host.querySelector('[data-node-id="plain-user"]')?.closest('.kanban-col')?.getAttribute('aria-label')).toBe('Working')
    expect([...host.querySelectorAll('.kanban-col[aria-label="Terminals"] .kanban-card')].map((el) => el.getAttribute('data-node-id'))).toEqual(['plain-agent'])
  } finally {
    act(() => {
      useExternalBoard.setState(previousBoard)
      useProjects.setState({ activeProjectId: previousProject })
      useViewMode.setState({ laneOriginByProject: previousOrigin })
      useAgentStatus.setState({ byId: {}, lastSeenById: {}, lastUserInputById: {} })
    })
  }
})

it('opens the modal immediately when creating a plain terminal from board column or Agents & more menus', () => {
  const project = 'kanban-create-terminal-modal-test'
  const previousBoard = useExternalBoard.getState()
  const previousProject = useProjects.getState().activeProjectId
  const board: ProjectKanban = { columns: [{ id: 'todo', title: 'To Do', color: '#fff' }], assignments: [] }
  const sessions: KanbanSession[] = [{ ...session('created-term'), kind: 'terminal' }]
  const onModalNodeChange = vi.fn()
  const onCreateNode = vi.fn(() => 'created-term')
  try {
    act(() => {
      useProjects.setState({ activeProjectId: project })
      useExternalBoard.setState({ project, url: null, available: false, laneStatusConfigured: false, laneStatus: undefined })
      root.render(
        <KanbanView
          {...props}
          sessions={sessions}
          board={board}
          onChange={noop}
          onCreateNode={onCreateNode}
          onModalNodeChange={onModalNodeChange}
        />
      )
    })

    // Open column "+ New session" menu and choose Terminal.
    act(() => {
      host.querySelector<HTMLButtonElement>('.kanban-col__new')!.click()
    })
    const terminalOption = [...host.querySelectorAll<HTMLButtonElement>('.kanban-col__newmenu button')].find(
      (btn) => btn.textContent?.trim() === 'Terminal'
    )!
    act(() => terminalOption.click())
    expect(onCreateNode).toHaveBeenCalledWith({ kind: 'terminal' }, null)
    expect(onModalNodeChange).toHaveBeenLastCalledWith('created-term')
  } finally {
    act(() => {
      useExternalBoard.setState(previousBoard)
      useProjects.setState({ activeProjectId: previousProject })
    })
  }
})
