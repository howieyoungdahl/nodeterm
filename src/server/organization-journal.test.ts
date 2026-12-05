import { expect, it } from 'vitest'
import { ORGANIZATION_CREATION_KEEP, OrganizationJournal, type OrganizationJournalState, type OrganizationReceipt } from './organization-journal'

const receipt = (nodeId: string, over: Partial<OrganizationReceipt> = {}): OrganizationReceipt => ({
  id: `r-${nodeId}`, nodeId, projectId: 'p1', at: 1, kind: 'create',
  before: { columnId: null, index: -1, previous: null, next: null },
  after: { columnId: null, index: -1, previous: null, next: null },
  organization: {} as OrganizationReceipt['organization'], committed: true, published: true, ...over })

function journalWith(count: number): OrganizationJournalState {
  const state: OrganizationJournalState = { version: 1, creations: {}, receipts: {}, placements: {} }
  for (let i = 0; i < count; i++) {
    const nodeId = `term-${i}`
    state.creations[`key-${i}`] = { id: `c-${i}`, nodeId, projectId: 'p1', fingerprint: 'f'.repeat(64), assistant: true, stage: 'finished', outcome: 'success' }
    state.receipts[nodeId] = [receipt(nodeId)]
    state.placements![nodeId] = { projectId: 'p1', receiptId: `r-${nodeId}`, columnId: null, index: -1 }
  }
  return state
}

it('forgets finished creations whose card is gone, beyond the newest ones, with their audit rows and positions', () => {
  const state = journalWith(ORGANIZATION_CREATION_KEEP + 5)
  // Among the five oldest: one card still exists, one launch never finished, one event is unpublished.
  state.creations['key-1'].stage = 'launch_claimed'
  state.receipts['term-3'] = [receipt('term-3', { published: false })]
  const removed = new OrganizationJournal('unused').prune(state, new Set(['term-0']))
  expect(removed).toBe(3)
  expect(Object.keys(state.creations).slice(0, 3)).toEqual(['key-0', 'key-1', 'key-5'])
  expect(Object.keys(state.creations)).toHaveLength(ORGANIZATION_CREATION_KEEP + 2)
  // The live card and the unfinished launch keep everything. The unpublished event keeps its rows
  // and position although its creation is forgotten. Cards gone and settled keep nothing.
  for (const kept of ['term-0', 'term-1', 'term-3']) {
    expect(state.receipts[kept]).toHaveLength(1)
    expect(state.placements![kept]).toBeDefined()
  }
  for (const gone of ['term-2', 'term-4']) {
    expect(state.receipts[gone]).toBeUndefined()
    expect(state.placements![gone]).toBeUndefined()
  }
})

it('forgets nothing while the journal is no larger than what it always keeps', () => {
  const state = journalWith(ORGANIZATION_CREATION_KEEP)
  expect(new OrganizationJournal('unused').prune(state, new Set())).toBe(0)
  expect(Object.keys(state.creations)).toHaveLength(ORGANIZATION_CREATION_KEEP)
  expect(Object.keys(state.receipts)).toHaveLength(ORGANIZATION_CREATION_KEEP)
})

it('never forgets a creation whose key is all digits, because its age cannot be told', () => {
  const state = journalWith(ORGANIZATION_CREATION_KEEP + 3)
  // Written last, yet a JavaScript object lists an all-digit key first.
  state.creations['20261205'] = { id: 'c-digits', nodeId: 'term-digits', projectId: 'p1', fingerprint: 'f'.repeat(64), assistant: true, stage: 'finished', outcome: 'success' }
  expect(Object.keys(state.creations)[0]).toBe('20261205')
  expect(new OrganizationJournal('unused').prune(state, new Set())).toBe(3)
  expect(state.creations['20261205']).toBeDefined()
})
