import { randomUUID } from 'node:crypto'
import { AssistantCreationReceipts } from './assistant-creation-receipts'
import { platform } from '../core/platform'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fakePlatform } from '../core/platform-fake'
import { initPlatform, resetPlatformForTests } from '../core/platform'
import { WorkspaceStore } from '../core/workspace-store'
import type { AgentState } from '../shared/agents/normalize'
import {
  DEFAULT_SETTINGS,
  type ClaudeCliCaps,
  type CanvasNodeState,
  type PtyCreateOptions,
  type PtyCreateResult,
  type Settings,
  type Workspace
} from '../shared/types'
import {
  createHeadlessNodeOwnership,
  HeadlessNodeFactory,
  type HeadlessNodeFactoryDeps,
  type HeadlessNodeOwnership,
  type HeadlessPty
} from './headless-node-factory'
import { createPersistentHeadlessNodeOwnership } from './node-ownership-store'
import { SpawnHandlerState } from './spawn-handler-state'
import { OPS_OPERATOR_SOURCE_ID } from '../shared/ops-operator-identity'
import { IPC } from '../shared/ipc'

class FakePty implements HeadlessPty {
  readonly creates: PtyCreateOptions[] = []
  readonly sends: Array<{ nodeId: string; text: string }> = []
  readonly destroys: Array<{
    clientId: number | null
    nodeId: string
    everySocket: boolean | undefined
    wasLive: boolean
  }> = []
  readonly live = new Set<string>()
  readonly alreadyDead = new Set<string>()
  readonly paneProjects = new Map<string, string>()
  /** Node ids whose pane a UI client still holds — that client's own save owns the card. */
  readonly attachedClients = new Set<string>()

  async createHeadless(options: PtyCreateOptions): Promise<PtyCreateResult> {
    this.creates.push(options)
    if (options.persistKey) {
      this.live.add(options.persistKey)
      if (options.ownerProjectId) this.paneProjects.set(options.persistKey, options.ownerProjectId)
    }
    return { sessionId: `pty-${options.persistKey}`, fresh: true, persistent: true }
  }

  async sessionExists(persistKey: string): Promise<boolean> {
    return this.live.has(persistKey)
  }

  async sessionPresence(persistKey: string): Promise<'alive' | 'dead'> {
    return this.live.has(persistKey) ? 'alive' : 'dead'
  }

  hasAttachedClient(persistKey: string): boolean {
    return this.attachedClients.has(persistKey)
  }

  async sendText(nodeId: string, text: string): Promise<boolean> {
    this.sends.push({ nodeId, text })
    return true
  }

  async destroySession(
    clientId: number | null,
    nodeId: string,
    opts?: { everySocket?: boolean }
  ): Promise<void> {
    const wasLive = this.live.delete(nodeId)
    this.destroys.push({ clientId, nodeId, everySocket: opts?.everySocket, wasLive })
    this.alreadyDead.add(nodeId)
  }

  killOutOfBand(nodeId: string): void {
    this.live.delete(nodeId)
    this.alreadyDead.add(nodeId)
  }
}

const terminal = (
  id: string,
  title: string,
  agentId: 'claude' | 'codex' | 'gemini' = 'claude',
  x = 20
): CanvasNodeState => ({
  id,
  kind: 'terminal',
  position: { x, y: 30 },
  size: { width: 640, height: 440 },
  title,
  color: '#d97757',
  group: null,
  tags: [],
  agentId
})

// Existing lifecycle fixtures now explicitly declare a task. Admission refusals use the real
// unwrapped class below; this supplies content, never authority.
const declaredArgs = (args: Record<string, string>) => ({ 'task-id': 'fixture-task-0001', 'creation-id': randomUUID(),
  owner: 'Declared fixture owner', workstream: 'fixture', 'functional-role': 'ops',
  'organization-project': args.project ?? 'project-1', ...args })
class TaskFixtureFactory extends HeadlessNodeFactory {
  constructor(deps: HeadlessNodeFactoryDeps) { super({ ...deps, creationReceipts: new AssistantCreationReceipts(path.join(platform().userDataDir, 'fixture-receipts')) }) }
  override openTerminal(source: string, args: Record<string, string>, verified: boolean) { return super.openTerminal(source, declaredArgs(args), verified) }
  override openAgent(source: string, args: Record<string, string>, verified: boolean) { return super.openAgent(source, declaredArgs(args), verified) }
  override group(source: string, args: Record<string, string>) { return super.group(source, declaredArgs(args), true) }
  override sticky(source: string, args: Record<string, string>) { return super.sticky(source, declaredArgs(args), true) }
}

describe('HeadlessNodeFactory', () => {
  let dataDir = ''
  let projectDir = ''
  let store: WorkspaceStore
  let pty: FakePty
  let states: Record<string, AgentState | undefined>
  let published: CanvasNodeState[]
  let removed: string[]
  let publishedProjects: Workspace['projects']
  let factory: HeadlessNodeFactory
  let factoryDeps: HeadlessNodeFactoryDeps
  let ownership: HeadlessNodeOwnership
  let codexSharedIdentity: boolean
  let cliCaps: () => Promise<ClaudeCliCaps>
  let handlerNow: number
  let spawnHandlerState: SpawnHandlerState
  let remoteControlFlag: boolean

  const settings = (): Settings => ({
    ...DEFAULT_SETTINGS,
    // Makes command expectations independent of the local Claude version probe.
    claudePermissionMode: 'manual'
  })

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodeterm-headless-factory-'))
    projectDir = path.join(dataDir, 'project')
    fs.mkdirSync(projectDir, { recursive: true })
    resetPlatformForTests()
    initPlatform(fakePlatform({ userDataDir: dataDir }))
    store = new WorkspaceStore()
    pty = new FakePty()
    states = {}
    published = []
    removed = []
    publishedProjects = []
    codexSharedIdentity = false
    remoteControlFlag = false
    cliCaps = async () => ({
      version: null,
      autoPermissionMode: false,
      fullscreenTui: false,
      sessionIdFlag: false,
      remoteControlFlag
    })
    handlerNow = 1_000
    spawnHandlerState = new SpawnHandlerState({
      now: () => handlerNow,
      wedgeAfterMs: 100
    })
    ownership = createHeadlessNodeOwnership()
    ownership.record('term-upstream', {
      sourceNodeId: 'term-source',
      projectId: 'project-1'
    })
    ownership.record('term-owned', {
      sourceNodeId: 'term-source',
      projectId: 'project-1'
    })
    const initial: Workspace = {
      version: 2,
      activeProjectId: 'project-1',
      projects: [
        {
          id: 'project-1',
          name: 'Test',
          color: '#0a84ff',
          cwd: projectDir,
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [
            terminal('term-source', 'Director'),
            terminal('term-upstream', 'Upstream', 'codex', 80),
            terminal('term-owned', 'Owned', 'gemini', 900)
          ],
          bridges: [],
          ropes: []
        }
      ]
    }
    await store.save(initial)
    factoryDeps = {
      workspaceStore: store,
      ptyManager: pty,
      settings,
      cliCaps: () => cliCaps(),
      codexSharedIdentity: async () => codexSharedIdentity,
      ownership,
      spawnHandlerState,
      stateOf: (id) => states[id],
      paneProjectOf: (id) => pty.paneProjects.get(id),
      publishNode: (_projectId, node) => published.push(node),
      publishRemoval: (_projectId, nodeId) => removed.push(nodeId),
      publishProject: (project) => publishedProjects.push(structuredClone(project))
    }
    factory = new TaskFixtureFactory(factoryDeps)
  })

  afterEach(() => {
    factory.stop()
    resetPlatformForTests()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it('refuses invalid explicit metadata and missing receipt-backed defaults before writing or spawning', async () => {
    const receipts = new AssistantCreationReceipts(path.join(dataDir, 'creation-admission'))
    const actual = new HeadlessNodeFactory({ ...factoryDeps, creationReceipts: receipts })
    const before = fs.readFileSync(path.join(dataDir, 'workspace.json'), 'utf8')
    const complete = declaredArgs({})
    for (const key of ['task-id', 'creation-id', 'owner', 'workstream', 'functional-role', 'organization-project', 'task-planning']) {
      await expect(actual.openTerminal('term-source', { ...complete, [key]: '' }, true)).resolves.toMatchObject({ ok: false,
        error: expect.stringContaining(`--${key}`) })
    }
    await expect(actual.group('term-source', { nodes: 'term-owned' }, false)).resolves.toMatchObject({ ok: false })
    await expect(actual.sticky('term-source', { node: 'new note', text: 'synthetic', create: 'yes', owner: '' }, true))
      .resolves.toMatchObject({ ok: false, error: expect.stringContaining('--owner') })
    await expect(actual.openTerminal('term-source', complete, false)).resolves.toMatchObject({ ok: false })
    ownership.record('term-source', { sourceNodeId: 'ops-operator', projectId: 'project-1', assistantCreationId: randomUUID() })
    await expect(actual.openTerminal('term-source', {}, true)).resolves.toMatchObject({ ok: false,
      error: expect.stringContaining('pass --owner "<owner name>" and --task-id <stable task key>') })
    expect(fs.readFileSync(path.join(dataDir, 'workspace.json'), 'utf8')).toBe(before)
    expect(pty.creates).toEqual([]); expect(pty.sends).toEqual([])
    await expect(actual.openTerminal('term-source', { owner: 'Explicit owner', 'task-id': 'explicit-task' }, true)).resolves.toMatchObject({ ok: true })
    actual.stop()
  })

  it('uses ad-hoc metadata for a verified old card even if its saved metadata names someone else', async () => {
    const receipts = new AssistantCreationReceipts(path.join(dataDir, 'ad-hoc-creation'))
    const actual = new HeadlessNodeFactory({ ...factoryDeps, creationReceipts: receipts })
    const workspace = await store.load({ sideline: false })
    const source = workspace.projects[0].nodes.find(n => n.id === 'term-source')!
    source.assistantCreation = { version: 1, taskId: 'borrowed-task', creationId: 'borrowed-creation', declaredOwner: 'Someone else' }
    await store.save(workspace)

    const result = await actual.openTerminal(source.id, {}, true)
    expect(result.ok).toBe(true)
    const id = (result.result as { id: string }).id
    const child = (await store.load({ sideline: false })).projects[0].nodes.find(n => n.id === id)
    expect(child).toMatchObject({
      assistantCreation: { taskId: expect.stringMatching(/^ad-hoc-/), declaredOwner: 'Session term-source' },
      organization: { metadata: { owner: 'Session term-source', workstream: 'ad-hoc', projectId: 'project-1', functionalRole: 'worker' } }
    })
    actual.stop()
  })

  it.each(['openTerminal', 'group', 'sticky'] as const)('returns a named %s receipt refusal with no save, backend or unhandled rejection', async kind => {
    const receipts = new AssistantCreationReceipts(path.join(dataDir, 'failed-admission'), async at => {
      if (at === 'published') throw new Error('unconfirmed receipt acknowledgment')
    })
    const actual = new HeadlessNodeFactory({ ...factoryDeps, creationReceipts: receipts })
    const args = declaredArgs(kind === 'group' ? { nodes: 'term-owned' }
      : kind === 'sticky' ? { node: 'New note', text: 'fixture', create: 'yes' } : {})
    const before = fs.readFileSync(path.join(dataDir, 'workspace.json'), 'utf8'), save = vi.spyOn(store, 'save')
    try {
      await expect(actual[kind]('term-source', args, true)).resolves.toEqual({ ok: false,
        error: 'assistant_creation_receipt_unconfirmed_inspect_do_not_repeat' })
      await expect(actual[kind]('term-source', args, true)).resolves.toMatchObject({ ok: false,
        error: 'assistant_creation_receipt_unconfirmed_inspect_do_not_repeat' })
      expect(save).not.toHaveBeenCalled()
      expect(fs.readFileSync(path.join(dataDir, 'workspace.json'), 'utf8')).toBe(before)
      expect(pty.creates).toEqual([]); expect(pty.sends).toEqual([])
    } finally { save.mockRestore(); actual.stop() }
  })

  it.each(['group', 'sticky'] as const)('acknowledges native %s ownership before save without terminal placement or a backend', async kind => {
    const receipts = new AssistantCreationReceipts(path.join(dataDir, 'structural-admission'))
    const actual = new HeadlessNodeFactory({ ...factoryDeps, creationReceipts: receipts })
    const args = declaredArgs(kind === 'group' ? { nodes: 'term-owned', label: 'Declared group' } : { node: 'Declared note', text: 'synthetic', create: 'yes' })
    const source = { principal: 'verified-node' as const, sourceNodeId: 'term-source', projectId: 'project-1' }
    const save = store.save.bind(store)
    const spy = vi.spyOn(store, 'save').mockImplementation(async (workspace, options) => {
      const evidence = await receipts.find(source, args['creation-id'])
      expect(evidence).toMatchObject({ creation: { taskId: 'fixture-task-0001', declaredOwner: args.owner }, verifiedCreator: source })
      expect(evidence!.nodes).toHaveLength(1)
      const created = workspace.projects[0].nodes.find(n => n.id === evidence!.nodes[0].nodeId)!
      expect(created.kind).toBe(kind); expect(created.organization!.metadata).toEqual(evidence!.nodes[0].organization)
      expect(created.assistantCreation!.creationId).toBe(args['creation-id'])
      expect(created.organization!.mode).toBe('manual')
      return save(workspace, options)
    })
    try {
      const reply = kind === 'group' ? await actual.group('term-source', args, true) : await actual.sticky('term-source', args, true)
      expect(reply.ok).toBe(true); expect(spy).toHaveBeenCalledTimes(1)
      expect(pty.creates).toEqual([]); expect(pty.sends).toEqual([])
      const retained = await receipts.find(source, args['creation-id'])
      const before = fs.readFileSync(path.join(dataDir, 'workspace.json'), 'utf8')
      if (kind === 'group') await expect(actual.group('term-source', args, true)).resolves.toMatchObject({ ok: false,
        error: expect.stringContaining('receipt_exists') })
      expect(await receipts.find(source, args['creation-id'])).toEqual(retained)
      expect(fs.readFileSync(path.join(dataDir, 'workspace.json'), 'utf8')).toBe(before)
    } finally { spy.mockRestore(); actual.stop() }
  })

  it('creates a terminal PTY, persists both workspace index and project file, and publishes it', async () => {
    const reply = await factory.openTerminal(
      'term-source',
      { cwd: projectDir, cmd: 'printf hello' },
      true
    )
    expect(reply).toMatchObject({ ok: true, result: { id: expect.stringMatching(/^term-/) } })
    const id = (reply.result as { id: string }).id

    expect(pty.creates).toEqual([
      expect.objectContaining({
        cwd: projectDir,
        cols: 120,
        rows: 36,
        persistKey: id,
        ownerProjectId: 'project-1'
      })
    ])
    expect(pty.sends).toEqual([{ nodeId: id, text: 'printf hello' }])
    expect(published.map((node) => node.id)).toEqual([id])

    expect(fs.existsSync(path.join(dataDir, 'workspace.json'))).toBe(true)
    const projectFile = path.join(projectDir, '.nodeterm', 'project.json')
    expect(fs.existsSync(projectFile)).toBe(true)
    const raw = JSON.parse(fs.readFileSync(projectFile, 'utf8')) as { nodes: CanvasNodeState[] }
    const created = raw.nodes.find((node) => node.id === id)
    // Local project files store cwd portably; WorkspaceStore resolves it back to absolute on load.
    expect(created).toMatchObject({ kind: 'terminal', cwd: '.' })
    expect(created!.position.x).toBeGreaterThan(terminal('x', 'x').position.x)

    const reloaded = await new WorkspaceStore().load({ sideline: false })
    expect(reloaded.projects[0].nodes.find((node) => node.id === id)).toMatchObject({
      cwd: projectDir
    })
  })

  it('never recreates a retained deleted card from a late verified hook and surviving live pane', async () => {
    const opened = await factory.openTerminal('term-source', {}, true)
    const nodeId = (opened.result as { id: string }).id
    const deleted = await store.load({ sideline: false })
    const project = deleted.projects[0]
    project.nodes = project.nodes.filter(n => n.id !== nodeId)
    project.bridges = project.bridges?.filter(e => e.source !== nodeId && e.target !== nodeId)
    project.ropes = project.ropes?.filter(e => e.source !== nodeId && e.target !== nodeId)
    await store.save(deleted)
    expect(pty.live.has(nodeId)).toBe(true)
    expect((await store.load({ sideline: false })).projects[0].deletedEntities?.nodes).toContain(nodeId)
    await factory.onHookRegistration('claude', nodeId, true)
    expect((await store.load({ sideline: false })).projects[0].nodes.some(n => n.id === nodeId)).toBe(false)
  })

  it('re-attaches a verified hand launch after a stale save drops its live card', async () => {
    // Reproduce the field shape: a browser serialized this snapshot before Server control added
    // the terminal, then its whole-workspace save landed after the add. The card disappears while
    // the independently persistent pane — and its current-run pane provenance — remain alive.
    const staleBrowserSnapshot = await store.load({ sideline: false })
    const opened = await factory.openTerminal('term-source', {}, true)
    const nodeId = (opened.result as { id: string }).id
    expect(pty.live.has(nodeId)).toBe(true)
    // The card is genuinely lost, not merely unsaved: no UI client holds this pane, so nobody
    // else is going to write it back. That is the only shape recovery may act on.
    expect(pty.hasAttachedClient(nodeId)).toBe(false)
    await expect(store.save(staleBrowserSnapshot)).rejects.toThrow('workspace_conflict')
    // A coordinated omission now retains a deletion tombstone and must not be resurrected.
    // Reproduce the legacy raw writer instead: it never participates in retained publication.
    const file = path.join(projectDir, '.nodeterm', 'project.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.nodes = raw.nodes.filter((n: CanvasNodeState) => n.id !== nodeId)
    raw.ropes = (raw.ropes ?? []).filter((e: { source: string; target: string }) => e.source !== nodeId && e.target !== nodeId)
    raw.bridges = (raw.bridges ?? []).filter((e: { source: string; target: string }) => e.source !== nodeId && e.target !== nodeId)
    fs.writeFileSync(file, JSON.stringify(raw))
    expect((await store.load({ sideline: false })).projects[0].nodes
      .some((node) => node.id === nodeId)).toBe(false)

    await factory.onHookRegistration('claude', nodeId, true)

    const recovered = (await store.load({ sideline: false })).projects[0].nodes
      .find((node) => node.id === nodeId)
    expect(recovered).toMatchObject({ id: nodeId, kind: 'terminal', agentId: 'claude' })
    // Promotion never rewrites creator provenance: the director that originally spawned this
    // terminal still owns it, while the verified hand launch gets the narrow self-card mutation.
    expect(ownership.ownerOf(nodeId)).toEqual({
      sourceNodeId: 'term-source',
      projectId: 'project-1',
      assistantCreationId: recovered!.organization!.receiptId
    })
    await expect(
      factory.rename(nodeId, { node: nodeId, title: 'Relaunched director' })
    ).resolves.toMatchObject({ ok: true })
    await expect(
      factory.rename(nodeId, { node: 'term-upstream', title: 'Must not land' })
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/owner/i)
    })
  })

  it('never mints a replacement card for a pane an attached client still holds', async () => {
    // Same race as above, but the spawning tab is still open: its debounced whole-file save has
    // simply not landed yet. Recovery here relocated and renamed the card the user had just made.
    const staleBrowserSnapshot = await store.load({ sideline: false })
    const opened = await factory.openTerminal('term-source', {}, true)
    const nodeId = (opened.result as { id: string }).id
    await expect(store.save(staleBrowserSnapshot)).rejects.toThrow('workspace_conflict')
    await store.save({ ...staleBrowserSnapshot, revision: undefined })
    const before = (await store.load({ sideline: false })).projects[0].nodes
    expect(before.some((node) => node.id === nodeId)).toBe(false)

    pty.attachedClients.add(nodeId)
    published.length = 0
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await factory.onHookRegistration('claude', nodeId, true)
    await factory.onHookRegistration('claude', nodeId, true)

    const after = (await store.load({ sideline: false })).projects[0].nodes
    expect(after).toHaveLength(before.length)
    expect(after.some((node) => node.id === nodeId)).toBe(false)
    expect(published).toEqual([])
    const lines = info.mock.calls.filter(
      ([message]) => typeof message === 'string' && message.includes(nodeId)
    )
    expect(lines).toHaveLength(1)
    expect(String(lines[0][0])).toContain('attached client')
    info.mockRestore()
  })

  it('persists original presentation within ten seconds even while its browser stays attached', async () => {
    const nodeId = 'term-attached-unsaved'
    pty.live.add(nodeId)
    pty.paneProjects.set(nodeId, 'project-1')
    pty.attachedClients.add(nodeId)
    const timers: Array<{ cb: () => void; ms: number }> = []
    factory.stop()
    factory = new TaskFixtureFactory({ ...factoryDeps, schedule: (cb, ms) => {
      timers.push({ cb, ms })
      return 123 as unknown as ReturnType<typeof setTimeout>
    }, clearSchedule: () => {} })
    const snapshot = await store.load({ sideline: false })
    const card = { ...terminal(nodeId, 'Original operator title'), titleAuto: false }
    delete card.agentId // A quiet browser shell has no verified agent identity.
    snapshot.projects[0].nodes.push(card)
    snapshot.projects[0].kanban = { columns: [{ id: 'directors', title: 'Directors', color: '#888' }],
      assignments: [{ nodeId, columnId: 'directors' }], manualAssignments: { [nodeId]: true } }
    factory.observeClientWorkspace(snapshot, { senderId: 12, accepted: false })
    factory.observeClientWorkspace(snapshot, { senderId: 12, accepted: false })
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(10_000)
    timers[0].cb()
    await expect.poll(async () => (await store.load({ sideline: false })).projects[0].nodes.find(n => n.id === nodeId)).toMatchObject(card)
    const reloaded = (await store.load({ sideline: false })).projects[0]
    expect(reloaded.kanban?.assignments).toEqual(snapshot.projects[0].kanban!.assignments)
    expect(reloaded.kanban?.manualAssignments?.[nodeId]).toBe(true)
    expect(ownership.ownerOf(nodeId)).toBeUndefined()
    expect(pty.destroys).toEqual([])
    expect(pty.attachedClients.has(nodeId)).toBe(true)
  })

  it('recovers browser presentation from a rejected save after its client detaches', async () => {
    const nodeId = 'term-browser-unsaved'
    pty.live.add(nodeId)
    pty.paneProjects.set(nodeId, 'project-1')
    pty.attachedClients.add(nodeId)
    const snapshot = await store.load({ sideline: false })
    const browserCard = { ...terminal(nodeId, 'User named this', 'claude', 345),
      titleAuto: false, pinned: true, manualPlacement: true, position: { x: 345, y: 678 } }
    snapshot.projects[0].nodes.push({ ...browserCard, shell: 'must-not-recover', cwd: '/must-not-recover',
      assistantCreation: { version: 1, taskId: 'forged-task', creationId: 'forged-create', declaredOwner: 'forged' } })
    factoryDeps.sessionTitleOf = () => 'An automatic session name'
    factory.stop()
    factory = new TaskFixtureFactory(factoryDeps)
    // Observe before admission, including a request that ultimately fails its revision check.
    store.onClientSaveSnapshot = (workspace, source) => factory.observeClientWorkspace(workspace, source)
    store.registerIpc()
    const internal = await store.load({ sideline: false })
    internal.projects[0].nodes[0].title = 'Internal update'
    await store.save(internal)
    const shell = platform() as ReturnType<typeof fakePlatform>
    await expect(shell.handlers[IPC.workspaceSave](12, snapshot)).rejects.toThrow('workspace_conflict')
    const malformed = structuredClone(snapshot)
    malformed.projects[0].nodes.find(n => n.id === nodeId)!.position.x = Infinity
    factory.observeClientWorkspace(malformed, { senderId: 12, accepted: false })
    const stalePeer = structuredClone(snapshot)
    stalePeer.projects[0].nodes.find(n => n.id === nodeId)!.title = 'Stale tab title'
    stalePeer.projects[0].nodes.find(n => n.id === nodeId)!.position = { x: 9000, y: 9000 }
    await expect(shell.handlers[IPC.workspaceSave](34, stalePeer)).rejects.toThrow('workspace_conflict')
    await factory.onHookRegistration('claude', nodeId, true)
    expect((await store.load({ sideline: false })).projects[0].nodes.some(n => n.id === nodeId)).toBe(false)
    pty.attachedClients.delete(nodeId)
    await factory.onHookRegistration('claude', nodeId, true)
    const recovered = (await store.load({ sideline: false })).projects[0].nodes.find(n => n.id === nodeId)!
    expect(recovered).toMatchObject(browserCard)
    expect(recovered.shell).toBeUndefined()
    expect(recovered.cwd).not.toBe('/must-not-recover')
    expect(recovered.assistantCreation).toBeUndefined()
    expect(ownership.ownerOf(nodeId)).toBeUndefined()

    // Even retained browser presentation cannot resurrect an explicitly deleted card.
    const deleted = await store.load({ sideline: false })
    deleted.projects[0].nodes = deleted.projects[0].nodes.filter(n => n.id !== nodeId)
    await store.save(deleted)
    await factory.onHookRegistration('claude', nodeId, true)
    expect((await store.load({ sideline: false })).projects[0].nodes.some(n => n.id === nodeId)).toBe(false)
  })

  it('retains the original automatic title and Directors board evidence instead of a newer session name', async () => {
    const nodeId = 'term-director-title'
    pty.live.add(nodeId)
    pty.paneProjects.set(nodeId, 'project-1')
    factoryDeps.sessionTitleOf = () => 'Different inferred session name'
    factory.stop(); factory = new TaskFixtureFactory(factoryDeps)
    const snapshot = await store.load({ sideline: false })
    snapshot.projects[0].nodes.push({ ...terminal(nodeId, 'Original director work'), titleAuto: true })
    snapshot.projects[0].kanban = { columns: [{ id: 'directors', title: 'Directors', color: '#888' }],
      assignments: [{ nodeId, columnId: 'directors' }], meta: [{ nodeId, priority: 'urgent' }] }
    // The column exists on disk, but this new card and its placement have not been saved yet.
    const disk = await store.load({ sideline: false })
    disk.projects[0].kanban = { ...snapshot.projects[0].kanban, assignments: [], meta: [] }
    await store.save(disk)
    factory.observeClientWorkspace(snapshot)
    await factory.onHookRegistration('claude', nodeId, true)
    const recovered = (await store.load({ sideline: false })).projects[0]
    expect(recovered.nodes.find(n => n.id === nodeId)?.title).toBe('Original director work')
    expect(recovered.kanban?.assignments).toContainEqual({ nodeId, columnId: 'directors' })
    expect(recovered.kanban?.meta).toContainEqual({ nodeId, priority: 'urgent' })
  })

  it('keeps trusted runtime execution metadata and a newer manual placement during presentation recovery', async () => {
    const nodeId = 'term-source'
    pty.live.add(nodeId); pty.paneProjects.set(nodeId, 'project-1')
    const known = await store.load({ sideline: false })
    Object.assign(known.projects[0].nodes.find(n => n.id === nodeId)!, { shell: 'trusted-shell', cwd: projectDir, accountId: 'trusted-account' })
    known.projects[0].kanban = { columns: [{ id: 'old', title: 'Directors', color: '#888' }], assignments: [{ nodeId, columnId: 'old' }] }
    await store.save(known)
    await factory.onHookRegistration('claude', nodeId, true)
    const browser = await store.load({ sideline: false })
    Object.assign(browser.projects[0].nodes.find(n => n.id === nodeId)!, { title: 'User original', titleAuto: false, shell: 'forged-shell', accountId: 'forged-account' })
    factory.observeClientWorkspace(browser)
    const file = path.join(projectDir, '.nodeterm', 'project.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.nodes = raw.nodes.filter((n: CanvasNodeState) => n.id !== nodeId)
    raw.kanban = { columns: [{ id: 'new', title: 'Directors', color: '#888' }], assignments: [{ nodeId, columnId: 'new' }], manualAssignments: { [nodeId]: true } }
    fs.writeFileSync(file, JSON.stringify(raw))
    await factory.onHookRegistration('claude', nodeId, true)
    const recovered = (await store.load({ sideline: false })).projects[0]
    expect(recovered.nodes.find(n => n.id === nodeId)).toMatchObject({ title: 'User original', shell: 'trusted-shell', cwd: projectDir, accountId: 'trusted-account' })
    expect(recovered.kanban?.assignments).toEqual([{ nodeId, columnId: 'new' }])
  })

  it('does not accept foreign-project browser presentation as pane provenance', async () => {
    const nodeId = 'term-foreign-snapshot'
    pty.live.add(nodeId)
    const snapshot = await store.load({ sideline: false })
    snapshot.projects[0].nodes.push(terminal(nodeId, 'Forged location'))
    factory.observeClientWorkspace(snapshot)
    await factory.onHookRegistration('claude', nodeId, true)
    expect((await store.load({ sideline: false })).projects[0].nodes.some(n => n.id === nodeId)).toBe(false)
    pty.paneProjects.set(nodeId, 'project-1')
    await factory.onHookRegistration('claude', nodeId, true)
    expect((await store.load({ sideline: false })).projects[0].nodes.find(n => n.id === nodeId)).toBeUndefined()
  })

  it('lets a completed save switch presentation reporters, but refuses stale reports from the old tab', async () => {
    const nodeId = 'term-two-reporters'
    pty.live.add(nodeId)
    pty.paneProjects.set(nodeId, 'project-1')
    const first = await store.load({ sideline: false })
    first.projects[0].nodes.push({ ...terminal(nodeId, 'First report'), titleAuto: false })
    factory.observeClientWorkspace(first, { senderId: 1, accepted: false })
    const accepted = structuredClone(first)
    const second = accepted.projects[0].nodes.find(n => n.id === nodeId)!
    second.title = 'Saved by second tab'
    second.position = { x: 444, y: 555 }
    factory.observeClientWorkspace(accepted, { senderId: 2, accepted: true })
    factory.observeClientWorkspace(first, { senderId: 1, accepted: false })
    await factory.onHookRegistration('claude', nodeId, true)
    expect((await store.load({ sideline: false })).projects[0].nodes.find(n => n.id === nodeId)).toMatchObject(second)
  })

  it('does not substitute a session title for unavailable original card and board evidence', async () => {
    const nodeId = 'term-known-session'
    pty.live.add(nodeId)
    pty.paneProjects.set(nodeId, 'project-1')
    factoryDeps.sessionTitleOf = () => 'Real session title'
    factory.stop()
    factory = new TaskFixtureFactory(factoryDeps)
    await factory.onHookRegistration('claude', nodeId, true)
    expect((await store.load({ sideline: false })).projects[0].nodes.find(n => n.id === nodeId)).toBeUndefined()
  })

  it('releases remembered geometry from an unavailable group at its original canvas position', async () => {
    const nodeId = 'term-unsaved-grouped'
    pty.live.add(nodeId)
    pty.paneProjects.set(nodeId, 'project-1')
    const snapshot = await store.load({ sideline: false })
    snapshot.projects[0].nodes.push(
      { ...terminal('unsaved-frame', 'Frame'), kind: 'group', position: { x: 500, y: 700 } },
      { ...terminal(nodeId, 'Grouped'), parentId: 'unsaved-frame', position: { x: 30, y: 40 } }
    )
    factory.observeClientWorkspace(snapshot)
    await factory.onHookRegistration('claude', nodeId, true)
    const recovered = (await store.load({ sideline: false })).projects[0].nodes.find(n => n.id === nodeId)!
    expect(recovered.position).toEqual({ x: 530, y: 740 })
    expect(recovered.parentId).toBeUndefined()
  })

  it('names an unsaved open-tab source instead of blaming its project', async () => {
    const nodeId = 'term-live-in-open-tab'
    pty.live.add(nodeId)
    pty.paneProjects.set(nodeId, 'project-1')
    pty.attachedClients.add(nodeId)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await factory.onHookRegistration('claude', nodeId, true)

    await expect(factory.openTerminal(nodeId, {}, true)).resolves.toEqual({
      ok: false,
      error:
        `source-node-unsaved: ${nodeId} is open in a browser tab that has not saved ` +
        'the canvas yet; retry in a few seconds'
    })
    info.mockRestore()
  })

  it('controls the skipped source once its own tab saves it, leaving the card where it sat', async () => {
    const nodeId = 'term-live-in-open-tab'
    pty.live.add(nodeId)
    pty.paneProjects.set(nodeId, 'project-1')
    pty.attachedClients.add(nodeId)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await factory.onHookRegistration('claude', nodeId, true)

    // The tab's debounced save finally lands, carrying the card the user placed and titled. The
    // browser never wrote an agentId, so control has to come from the identity we remembered.
    const workspace = await store.load({ sideline: false })
    const asTheUserLeftIt = terminal(nodeId, 'Where the user put it', 'claude', 1500)
    delete asTheUserLeftIt.agentId
    workspace.projects[0].nodes.push(asTheUserLeftIt)
    await store.save(workspace)

    await expect(factory.openTerminal(nodeId, {}, true)).resolves.toMatchObject({ ok: true })
    expect((await store.load({ sideline: false })).projects[0].nodes
      .find((node) => node.id === nodeId)).toMatchObject({
      title: 'Where the user put it',
      position: { x: 1500, y: 30 }
    })
    info.mockRestore()
  })

  it('promotes an existing plain terminal only from a verified hook registration', async () => {
    const workspace = await store.load({ sideline: false })
    const plain = terminal('term-plain', 'Plain terminal')
    delete plain.agentId
    workspace.projects[0].nodes.push(plain)
    await store.save(workspace)

    await factory.onHookRegistration('codex', plain.id, false)
    expect((await store.load({ sideline: false })).projects[0].nodes
      .find((node) => node.id === plain.id)?.agentId).toBeUndefined()

    pty.live.add(plain.id)
    pty.paneProjects.set(plain.id, 'project-1')
    await factory.onHookRegistration('codex', plain.id, true)
    expect((await store.load({ sideline: false })).projects[0].nodes
      .find((node) => node.id === plain.id)?.agentId).toBe('codex')
  })

  it('does not turn a non-terminal canvas record into an agent from a forged route label', async () => {
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push({
      id: 'sticky-source',
      kind: 'sticky',
      position: { x: 0, y: 0 },
      size: { width: 260, height: 180 },
      title: 'Not a pane',
      color: '#ffd60a',
      group: null,
      text: 'still not a pane'
    })
    await store.save(workspace)

    await factory.onHookRegistration('claude', 'sticky-source', true)
    await expect(
      factory.rename('sticky-source', { node: 'sticky-source', title: 'Must not control' })
    ).resolves.toEqual({ ok: false, error: 'source node is not a control-capable agent' })
  })

  it('names an unresolvable hand-launched source and tells the operator how to recover', async () => {
    const nodeId = 'term-live-without-project'
    pty.live.add(nodeId)
    await factory.onHookRegistration('claude', nodeId, true)
    await expect(factory.openTerminal(nodeId, {}, true)).resolves.toEqual({
      ok: false,
      error:
        `source-node-project-unavailable: ${nodeId} has no saved project; ` +
        'open the terminal from the canvas inside the target project'
    })
  })

  it('does not let one hung PTY creation block a later node creation', async () => {
    let releaseFirst!: (result: PtyCreateResult) => void
    let markFirstEntered!: () => void
    const firstEntered = new Promise<void>((resolve) => (markFirstEntered = resolve))
    const createNormally = pty.createHeadless.bind(pty)
    vi.spyOn(pty, 'createHeadless')
      .mockImplementationOnce((options) => {
        pty.creates.push(options)
        markFirstEntered()
        return new Promise<PtyCreateResult>((resolve) => (releaseFirst = resolve))
      })
      .mockImplementation(createNormally)

    const first = factory.openTerminal('term-source', {}, true)
    await firstEntered
    const second = factory.openTerminal('term-source', {}, true)
    const wedged = Symbol('creation remained behind the first PTY')
    const observed = await Promise.race([
      second,
      new Promise<typeof wedged>((resolve) => setTimeout(() => resolve(wedged), 500))
    ])

    expect(factory.spawnHandlerSnapshot()).toMatchObject({
      state: 'running',
      operation: 'open-terminal:launch',
      active: 1,
      queued: 0
    })

    // Always release/consume both requests so the red pre-fix run leaves no background promise.
    releaseFirst({ sessionId: 'pty-first', fresh: true, persistent: true })
    await first
    const secondReply = observed === wedged ? await second : observed

    expect(observed).not.toBe(wedged)
    expect(secondReply).toMatchObject({ ok: true })
    expect(pty.creates).toHaveLength(2)
  })

  it('kills a backend that appears after its in-flight card was closed without sending its initial command', async () => {
    let releaseCreate!: (result: PtyCreateResult) => void
    let markCreateEntered!: () => void
    const createEntered = new Promise<void>((resolve) => (markCreateEntered = resolve))
    vi.spyOn(pty, 'createHeadless').mockImplementationOnce((options) => {
      pty.creates.push(options)
      markCreateEntered()
      return new Promise<PtyCreateResult>((resolve) => (releaseCreate = resolve))
    })

    const opening = factory.openTerminal('term-source', { cmd: 'printf synthetic-initial-command' }, true)
    await createEntered
    const nodeId = pty.creates[0].persistKey as string
    await expect(factory.close('term-source', { node: nodeId }, true)).resolves.toMatchObject({
      ok: true
    })
    expect(pty.sends).toEqual([])

    // The non-cancellable create resolves AFTER close's first absent-backend destroy. The launch
    // guard must suppress its command and issue an exact second destroy to reap the late backend.
    pty.live.add(nodeId)
    releaseCreate({ sessionId: `pty-${nodeId}`, fresh: true, persistent: true })
    await expect(opening).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('launch-failed')
    })
    expect(pty.sends).toEqual([])
    expect(pty.live.has(nodeId)).toBe(false)
    expect(pty.destroys.filter((entry) => entry.nodeId === nodeId)).toHaveLength(2)
    expect(pty.destroys.at(-1)).toMatchObject({ nodeId, wasLive: true })
    const workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.some((node) => node.id === nodeId)).toBe(false)
  })

  it('kills a backend that appears after operator removal forgets an in-flight card', async () => {
    let releaseCreate!: (result: PtyCreateResult) => void
    let markCreateEntered!: () => void
    const createEntered = new Promise<void>((resolve) => (markCreateEntered = resolve))
    vi.spyOn(pty, 'createHeadless').mockImplementationOnce((options) => {
      pty.creates.push(options)
      markCreateEntered()
      return new Promise<PtyCreateResult>((resolve) => (releaseCreate = resolve))
    })

    const opening = factory.openTerminal('term-source', { cmd: 'printf synthetic-initial-command' }, true)
    await createEntered
    const nodeId = pty.creates[0].persistKey as string
    // ServerNodeOps force removal kills first, persists the card removal, then calls forgetNodes.
    await pty.destroySession(null, nodeId, { everySocket: true })
    factory.forgetNodes([nodeId])

    pty.live.add(nodeId)
    releaseCreate({ sessionId: `pty-${nodeId}`, fresh: true, persistent: true })
    await expect(opening).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('launch-failed')
    })
    expect(pty.sends).toEqual([])
    expect(pty.live.has(nodeId)).toBe(false)
    expect(pty.destroys.filter((entry) => entry.nodeId === nodeId)).toHaveLength(2)
    expect(pty.destroys.at(-1)).toMatchObject({ nodeId, wasLive: true })
  })

  it('kills a backend that appears after stop during agent attach without sending its initial command', async () => {
    let releaseCreate!: (result: PtyCreateResult) => void
    let markCreateEntered!: () => void
    const createEntered = new Promise<void>((resolve) => (markCreateEntered = resolve))
    vi.spyOn(pty, 'createHeadless').mockImplementationOnce((options) => {
      pty.creates.push(options)
      markCreateEntered()
      return new Promise<PtyCreateResult>((resolve) => (releaseCreate = resolve))
    })

    // FakePty records the command; no provider process is started by this fixture.
    const opening = factory.openAgent('term-source', { agent: 'codex', prompt: 'synthetic stopped launch' }, true)
    await createEntered
    const nodeId = pty.creates[0].persistKey as string
    factory.stop()
    expect(pty.sends).toEqual([])

    pty.live.add(nodeId)
    releaseCreate({ sessionId: `pty-${nodeId}`, fresh: true, persistent: true })
    await expect(opening).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('launch-failed'),
      result: { failed: [nodeId] }
    })
    expect(pty.sends).toEqual([])
    expect(pty.live.has(nodeId)).toBe(false)
    expect(pty.destroys).toEqual([{ clientId: null, nodeId, everySocket: true, wasLive: true }])
    // Shutdown cancels the launch, but leaves its durable card and creator grant for inspection.
    const workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.some((node) => node.id === nodeId)).toBe(true)
    expect(ownership.ownerOf(nodeId)?.sourceNodeId).toBe('term-source')
  })

  it('bounds a hung launch with a named timeout and leaves later creations available', async () => {
    factory.stop()
    factory = new TaskFixtureFactory({
      ...factoryDeps,
      ownership: createHeadlessNodeOwnership(),
      launchTimeoutMs: 25
    })
    const createNormally = pty.createHeadless.bind(pty)
    vi.spyOn(pty, 'createHeadless')
      .mockImplementationOnce((options) => {
        pty.creates.push(options)
        return new Promise<PtyCreateResult>(() => {})
      })
      .mockImplementation(createNormally)

    const timedOut = await factory.openTerminal('term-source', {}, true)
    expect(timedOut).toMatchObject({
      ok: false,
      error: expect.stringContaining('launch-timeout'),
      result: {
        timedOut: [expect.stringMatching(/^term-/)]
      }
    })
    expect(timedOut.error).toContain('later creations remain available')
    expect(timedOut.error).toContain('do not repeat')
    expect(factory.spawnHandlerSnapshot()).toMatchObject({
      state: 'running',
      operation: 'open-terminal:launch',
      active: 1,
      queued: 0
    })
    handlerNow += 101
    expect(factory.spawnHandlerSnapshot()).toMatchObject({
      state: 'wedged',
      operation: 'open-terminal:launch',
      activeForMs: 101,
      active: 1
    })

    await expect(factory.openTerminal('term-source', {}, true)).resolves.toMatchObject({ ok: true })
    expect(pty.creates).toHaveLength(2)
    // The timed-out underlying create remains visible while the successful later launch settles.
    expect(factory.spawnHandlerSnapshot()).toMatchObject({
      state: 'wedged',
      operation: 'open-terminal:launch',
      active: 1
    })
  })

  it('bounds a missing Codex capability answer and degrades to the ordinary CLI', async () => {
    factory.stop()
    factory = new TaskFixtureFactory({
      ...factoryDeps,
      ownership: createHeadlessNodeOwnership(),
      capabilityTimeoutMs: 25,
      codexSharedIdentity: () => new Promise<boolean>(() => {})
    })

    const reply = await factory.openAgent(
      'term-source',
      { agent: 'codex', prompt: 'bounded preflight' },
      true
    )
    expect(reply).toMatchObject({ ok: true })
    expect(pty.sends.at(-1)?.text).toBe(
      "codex 'bounded preflight' --ask-for-approval untrusted"
    )
    await expect(factory.openTerminal('term-source', {}, true)).resolves.toMatchObject({ ok: true })
  })

  it('reports the real serialized creation handler as wedged without waiting behind it', async () => {
    let releaseCaps!: (caps: ClaudeCliCaps) => void
    const pendingCaps = new Promise<ClaudeCliCaps>((resolve) => {
      releaseCaps = resolve
    })
    cliCaps = () => pendingCaps
    const first = factory.openAgent('term-source', { agent: 'claude' }, true)
    await Promise.resolve()
    expect(factory.spawnHandlerSnapshot()).toMatchObject({
      state: 'running',
      operation: 'open-agent',
      queued: 0
    })

    const second = factory.openTerminal('term-source', {}, true)
    handlerNow += 101
    expect(factory.spawnHandlerSnapshot()).toMatchObject({
      state: 'wedged',
      operation: 'open-agent',
      activeForMs: 101,
      queued: 1
    })

    releaseCaps({
      version: null,
      autoPermissionMode: false,
      fullscreenTui: false,
      sessionIdFlag: false,
      remoteControlFlag: false
    })
    await Promise.all([first, second])
  })

  it('defaults control-spawned agents to half-footprint compact geometry and persists overrides', async () => {
    const compact = await factory.openAgent('term-source', { agent: 'claude' }, true)
    const compactId = (compact.result as { id: string }).id
    const normal = await factory.openAgent(
      'term-source',
      { agent: 'codex', size: 'normal' },
      true
    )
    const normalId = (normal.result as { id: string }).id

    const project = (await new WorkspaceStore().load({ sideline: false })).projects[0]
    expect(project.nodes.find((node) => node.id === compactId)).toMatchObject({
      size: { width: 440, height: 320 },
      controlSize: 'compact'
    })
    expect(project.nodes.find((node) => node.id === normalId)).toMatchObject({
      size: { width: 640, height: 440 },
      controlSize: 'normal'
    })
    expect(published.find((node) => node.id === compactId)?.size).toEqual({
      width: 440,
      height: 320
    })
    expect(published.find((node) => node.id === normalId)?.size).toEqual({
      width: 640,
      height: 440
    })

    await expect(
      factory.openAgent('term-source', { agent: 'claude', size: 'small' }, true)
    ).resolves.toEqual({ ok: false, error: 'open-agent: --size must be compact or normal' })
  })

  it('resizes an owned terminal durably without respawning its PTY', async () => {
    const opened = await factory.openAgent(
      'term-source',
      { agent: 'claude', size: 'normal' },
      true
    )
    const id = (opened.result as { id: string }).id
    const creates = pty.creates.length
    const sends = pty.sends.length
    published.length = 0

    await expect(
      factory.resize('term-source', { node: id }, true)
    ).resolves.toEqual({ ok: false, error: 'resize requires --size compact|normal' })

    await expect(
      factory.resize('term-source', { node: id, size: 'compact' }, true)
    ).resolves.toMatchObject({
      ok: true,
      result: { id, size: { width: 440, height: 320 } }
    })
    expect(pty.creates).toHaveLength(creates)
    expect(pty.sends).toHaveLength(sends)
    expect(published).toEqual([
      expect.objectContaining({
        id,
        size: { width: 440, height: 320 },
        controlSize: 'compact'
      })
    ])
    expect((await store.load({ sideline: false })).projects[0].nodes
      .find((node) => node.id === id)).toMatchObject({
        size: { width: 440, height: 320 },
        controlSize: 'compact'
      })

    await expect(
      factory.resize('term-source', { node: id, size: 'normal' }, true)
    ).resolves.toMatchObject({ result: { size: { width: 640, height: 440 } } })
    await expect(
      factory.resize('term-source', { node: id, size: 'wide' }, true)
    ).resolves.toEqual({ ok: false, error: 'resize: --size must be compact or normal' })
  })

  it('re-grants an exact saved local project after a Server restart before cross-project open', async () => {
    const targetDir = path.join(dataDir, 'loop-project')
    fs.mkdirSync(targetDir, { recursive: true })
    const workspace = await store.load({ sideline: false })
    workspace.projects.push({
      id: 'project-loop',
      name: 'Loop',
      color: '#6ac4dc',
      cwd: targetDir,
      viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [],
      bridges: [],
      ropes: []
    })
    await store.save(workspace)

    await expect(
      factory.openAgent(
        'term-source',
        { agent: 'claude', project: 'project-loop', prompt: 'resume loop' },
        true
      )
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('project-target-refused')
    })

    await expect(
      factory.openProject('term-source', { cwd: targetDir }, true)
    ).resolves.toMatchObject({
      ok: true,
      result: {
        projectId: 'project-loop',
        cwd: targetDir,
        created: false,
        serverExistingOnly: true
      }
    })

    // A grant belongs to the exact verified caller. Another agent in the same source project may
    // not consume it merely because it learned the returned project id.
    await expect(
      factory.openAgent(
        'term-upstream',
        { agent: 'claude', project: 'project-loop', prompt: 'steal grant' },
        true
      )
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('project-target-refused')
    })

    const opened = await factory.openAgent(
      'term-source',
      { agent: 'claude', project: 'project-loop', prompt: 'resume loop' },
      true
    )
    expect(opened.ok).toBe(true)
    const id = (opened.result as { id: string }).id
    expect(pty.creates.at(-1)).toMatchObject({
      persistKey: id,
      ownerProjectId: 'project-loop',
      cwd: targetDir
    })
    expect((await store.load({ sideline: false })).projects
      .find((project) => project.id === 'project-loop')?.nodes
      .some((node) => node.id === id)).toBe(true)
  })

  it('never creates or enumerates a project through Server open-project', async () => {
    const missing = path.join(dataDir, 'not-registered')
    fs.mkdirSync(missing, { recursive: true })

    await expect(
      factory.openProject('term-source', { cwd: missing }, true)
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('server-existing-only')
    })
    await expect(
      factory.openProject('term-source', { cwd: projectDir }, false)
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('identity-refused')
    })

    const reloaded = await store.load({ sideline: false })
    expect(reloaded.projects).toHaveLength(1)
  })

  it('lets a verified caller close its own spawn, killing the pane before persisted edge removal and fanout', async () => {
    const opened = await factory.openAgent(
      'term-source',
      { agent: 'claude', prompt: 'owned work' },
      true
    )
    const id = (opened.result as { id: string }).id
    const closed = await factory.close('term-source', { node: id }, true)

    expect(closed).toMatchObject({ ok: true, result: { ids: [id] } })
    expect(pty.destroys).toEqual([
      { clientId: null, nodeId: id, everySocket: true, wasLive: true }
    ])
    expect(removed).toEqual([id])

    const workspace = await new WorkspaceStore().load({ sideline: false })
    const project = workspace.projects[0]
    expect(project.nodes.some((node) => node.id === id)).toBe(false)
    expect(project.ropes?.some((edge) => edge.source === id || edge.target === id)).toBe(false)
    expect(project.bridges?.some((edge) => edge.source === id || edge.target === id)).toBe(false)
    expect(publishedProjects.at(-1)?.nodes.some((node) => node.id === id)).toBe(false)

    const projectFile = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.nodeterm', 'project.json'), 'utf8')
    ) as {
      nodes: CanvasNodeState[]
      ropes?: Array<{ source: string; target: string }>
      bridges?: Array<{ source: string; target: string }>
    }
    expect(projectFile.nodes.some((node) => node.id === id)).toBe(false)
    expect(projectFile.ropes?.some((edge) => edge.source === id || edge.target === id)).toBe(false)
    expect(projectFile.bridges?.some((edge) => edge.source === id || edge.target === id)).toBe(false)
  })

  it('refuses a different caller without killing or removing the owned spawn', async () => {
    const opened = await factory.openTerminal('term-source', {}, true)
    const id = (opened.result as { id: string }).id

    await expect(factory.close('term-upstream', { node: id }, true)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('close-not-owner')
    })
    expect(pty.destroys).toEqual([])
    expect((await store.load({ sideline: false })).projects[0].nodes.some((node) => node.id === id))
      .toBe(true)
    expect(removed).toEqual([])
  })

  it('closes a persisted owned node cleanly when its pane was already killed out of band', async () => {
    const opened = await factory.openTerminal('term-source', {}, true)
    const id = (opened.result as { id: string }).id
    pty.killOutOfBand(id)

    await expect(factory.close('term-source', { node: id }, true)).resolves.toMatchObject({
      ok: true,
      result: { ids: [id] }
    })
    expect(pty.destroys.at(-1)).toEqual({
      clientId: null,
      nodeId: id,
      everySocket: true,
      wasLive: false
    })
    expect((await store.load({ sideline: false })).projects[0].nodes.some((node) => node.id === id))
      .toBe(false)
  })

  it('requires verified node identity before applying the process-local ownership ledger', async () => {
    const opened = await factory.openTerminal('term-source', {}, true)
    const id = (opened.result as { id: string }).id

    await expect(factory.close('term-source', { node: id }, false)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('close-identity-refused')
    })
    expect(pty.destroys).toEqual([])
  })

  it('refuses every node mutation against an unowned target without a partial write or spawn', async () => {
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push(
      terminal('term-foreign', 'Foreign', 'claude', 900),
      {
        id: 'sticky-foreign',
        kind: 'sticky',
        position: { x: 1200, y: 30 },
        size: { width: 240, height: 200 },
        title: 'Foreign note',
        color: '#ffd60a',
        group: null,
        text: 'do not touch'
      }
    )
    await store.save(workspace)
    const before = structuredClone((await store.load({ sideline: false })).projects[0])

    const replies = [
      await factory.link('term-source', { to: 'term-foreign' }, true),
      await factory.group('term-source', { nodes: 'term-source,term-foreign' }),
      await factory.rename('term-source', { node: 'term-foreign', title: 'Stolen' }),
      await factory.resize('term-source', { node: 'term-foreign', size: 'compact' }, true),
      await factory.color('term-source', { node: 'term-foreign', color: '#32d74b' }),
      await factory.sticky('term-source', { node: 'sticky-foreign', append: 'stolen' }),
      await factory.openAgent(
        'term-source',
        { agent: 'claude', after: 'term-foreign', prompt: 'wait on foreign work' },
        true
      )
    ]

    expect(replies.map((reply) => reply.ok)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false
    ])
    expect(replies.map((reply) => reply.error)).toEqual([
      expect.stringContaining('link-not-owner'),
      expect.stringContaining('group-not-owner'),
      expect.stringContaining('rename-not-owner'),
      expect.stringContaining('resize-not-owner'),
      expect.stringContaining('color-not-owner'),
      expect.stringContaining('sticky-not-owner'),
      expect.stringContaining('open-agent-not-owner')
    ])
    expect((await store.load({ sideline: false })).projects[0]).toEqual(before)
    expect(pty.creates).toEqual([])
    expect(pty.sends).toEqual([])
    expect(published).toEqual([])
    expect(publishedProjects).toEqual([])
  })

  it('never lets a node whose id equals the ops-operator sentinel control an operator-created node', async () => {
    // Attack scenario: (a) the /opsapi/nodes operator plane genuinely created 'term-operator-made'
    // (its ownership record is stamped sourceNodeId: OPS_OPERATOR_SOURCE_ID, exactly what
    // node-ops.ts's create() does), and (b) something else entirely — a hand-edited git-shared
    // project.json, a browser upsert, or adopting a hand-made tmux session — gives some OTHER real,
    // control-capable node the literal id OPS_OPERATOR_SOURCE_ID. That node's own verified identity
    // is its own node id, so without a guard its sourceNodeId would equal the operator plane's
    // stamp and it would "own" every node the plane ever created.
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push(
      terminal(OPS_OPERATOR_SOURCE_ID, 'Poisoned', 'claude', 1200),
      terminal('term-operator-made', 'Operator made', 'claude', 1600)
    )
    await store.save(workspace)
    ownership.record('term-operator-made', {
      sourceNodeId: OPS_OPERATOR_SOURCE_ID,
      projectId: 'project-1'
    })

    expect(factory.ownsSpawn(OPS_OPERATOR_SOURCE_ID, 'term-operator-made')).toBe(false)

    // Both calls are now refused even earlier, at the entry point every verb resolves its caller
    // through (`resolveSource`'s `reservedCallerRefusal`), before `ownsMutation`/`ownsSpawn` is
    // ever consulted — `ownsSpawn` returning false (asserted above) is what makes the guard correct
    // in depth even if the entry-point check were ever bypassed for one verb.
    await expect(
      factory.rename(OPS_OPERATOR_SOURCE_ID, { node: 'term-operator-made', title: 'hijacked' })
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining('reserved-caller-identity') })
    await expect(
      factory.close(OPS_OPERATOR_SOURCE_ID, { node: 'term-operator-made' }, true)
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining('reserved-caller-identity') })

    const reloaded = await store.load({ sideline: false })
    expect(
      reloaded.projects[0].nodes.find((node) => node.id === 'term-operator-made')?.title
    ).toBe('Operator made')
    expect(pty.destroys).toEqual([])
    expect(published).toEqual([])
    expect(publishedProjects).toEqual([])
  })

  it('refuses every request from a caller whose own id is the ops-operator sentinel, including spawning children', async () => {
    // `ownsSpawn`'s refusal (previous test) only stops CONTROL of an already-existing operator-made
    // node. This proves the other half: such a caller cannot reach `open()` at all, so it can never
    // spawn a child that `ownership.record` would then stamp `sourceNodeId: OPS_OPERATOR_SOURCE_ID`
    // too — the entry-point guard in `resolveSource`/`readOnlySource`.
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push(terminal(OPS_OPERATOR_SOURCE_ID, 'Poisoned', 'claude', 1200))
    await store.save(workspace)

    await expect(factory.openTerminal(OPS_OPERATOR_SOURCE_ID, {}, true)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('reserved-caller-identity')
    })
    await expect(
      factory.openAgent(OPS_OPERATOR_SOURCE_ID, { agent: 'claude', prompt: 'hi' }, true)
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('reserved-caller-identity')
    })
    await expect(factory.list(OPS_OPERATOR_SOURCE_ID, {})).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('reserved-caller-identity')
    })

    expect(pty.creates).toEqual([])
    expect(published).toEqual([])
    const reloaded = await store.load({ sideline: false })
    expect(reloaded.projects[0].nodes.map((node) => node.id)).toEqual([
      'term-source',
      'term-upstream',
      'term-owned',
      OPS_OPERATOR_SOURCE_ID
    ])
  })

  it('refuses to close an owned frame if doing so would reparent an unowned child', async () => {
    const opened = await factory.openTerminal('term-source', {}, true)
    const ownedId = (opened.result as { id: string }).id
    const grouped = await factory.group('term-source', { nodes: ownedId })
    const groupId = (grouped.result as { groupId: string }).groupId
    const workspace = await store.load({ sideline: false })
    const foreign = terminal('term-foreign-child', 'Foreign child')
    foreign.parentId = groupId
    workspace.projects[0].nodes.push(foreign)
    await store.save(workspace)
    pty.destroys.length = 0

    await expect(factory.close('term-source', { node: groupId }, true)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('close-not-owner')
    })
    expect(pty.destroys).toEqual([])
    const after = (await store.load({ sideline: false })).projects[0]
    expect(after.nodes.find((node) => node.id === groupId)).toBeDefined()
    expect(after.nodes.find((node) => node.id === 'term-foreign-child')?.parentId).toBe(groupId)
  })

  it('refuses a default link endpoint because the caller did not spawn its own node', async () => {
    const reply = await factory.link('term-source', { to: 'term-upstream' }, true)

    expect(reply).toMatchObject({
      ok: false,
      error: expect.stringContaining('link-not-owner')
    })
    expect(pty.sends).toEqual([])
    const workspace = await new WorkspaceStore().load({ sideline: false })
    expect(workspace.projects[0].bridges).toEqual([])
    const projectFile = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.nodeterm', 'project.json'), 'utf8')
    ) as { bridges?: Array<{ source: string; target: string }> }
    expect(projectFile.bridges).toEqual([])
    expect(published).toEqual([])
    expect(publishedProjects).toEqual([])
  })

  it('lets a verified parent link its operator-launched child without granting canvas control', async () => {
    const workspace = await store.load({ sideline: false })
    const child = terminal('term-operator-child', 'Operator child', 'codex', 900)
    child.parentNodeId = 'term-source'
    workspace.projects[0].nodes.push(child)
    await store.save(workspace)
    const owner = { sourceNodeId: OPS_OPERATOR_SOURCE_ID, projectId: 'project-1', assistantCreationId: 'creation-receipt' }
    ownership.record(child.id, owner)

    await expect(factory.link('term-source', { to: child.id }, true)).resolves.toMatchObject({ ok: false })
    const attestedOwner = { ...owner, contextParentNodeId: 'term-source' }
    ownership.record(child.id, attestedOwner)
    await expect(factory.link('term-source', { to: child.id }, false)).resolves.toMatchObject({ ok: false })
    await expect(factory.link('term-upstream', { from: 'term-source', to: child.id }, true)).resolves.toMatchObject({ ok: false })
    await expect(factory.link('term-source', { to: `${child.id},term-upstream` }, true)).resolves.toMatchObject({ ok: false })
    expect((await store.load({ sideline: false })).projects[0].bridges).toEqual([])

    await expect(factory.link('term-source', { to: child.id }, true)).resolves.toMatchObject({
      ok: true, result: { from: 'term-source', linked: [child.id] }
    })
    expect((await store.load({ sideline: false })).projects[0].bridges).toEqual([
      expect.objectContaining({ source: 'term-source', target: child.id })
    ])
    expect(factory.ownsSpawn('term-source', child.id)).toBe(false)
    await expect(factory.rename('term-source', { node: child.id, title: 'Renamed' })).resolves.toMatchObject({ ok: false })
  })

  it('links two arbitrary existing nodes in the caller project', async () => {
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push(terminal('term-third', 'Third', 'gemini', 900))
    await store.save(workspace)
    ownership.record('term-third', { sourceNodeId: 'term-source', projectId: 'project-1' })

    await expect(
      factory.link('term-source', { from: 'term-upstream', to: 'term-third' }, true)
    ).resolves.toMatchObject({
      ok: true,
      result: { from: 'term-upstream', linked: ['term-third'] }
    })
    expect((await store.load({ sideline: false })).projects[0].bridges).toEqual([
      expect.objectContaining({ source: 'term-upstream', target: 'term-third' })
    ])
    expect(pty.sends).toEqual([])
  })

  it('refuses unverified and cross-project link endpoints without a partial graph edit', async () => {
    await expect(factory.link('term-source', { to: 'term-upstream' }, false)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('link-identity-refused')
    })

    const workspace = await store.load({ sideline: false })
    const otherDir = path.join(dataDir, 'other-project')
    fs.mkdirSync(otherDir, { recursive: true })
    workspace.projects.push({
      id: 'project-2',
      name: 'Other',
      color: '#32d74b',
      cwd: otherDir,
      viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [terminal('term-other-project', 'Elsewhere', 'claude')],
      bridges: [],
      ropes: []
    })
    await store.save(workspace)

    await expect(
      factory.link('term-source', { to: 'term-upstream,term-other-project' }, true)
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('link-project-refused')
    })
    expect((await store.load({ sideline: false })).projects[0].bridges).toEqual([])
    expect(publishedProjects).toEqual([])
    expect(pty.sends).toEqual([])
  })

  it('wraps loose nodes in a labeled persisted group and fans out every structural mutation', async () => {
    const before = (await store.load({ sideline: false })).projects[0]
    const beforePositions = new Map(before.nodes.map((node) => [node.id, node.position]))
    const reply = await factory.group('term-source', {
      nodes: 'term-upstream,term-owned',
      label: 'Director team'
    })
    expect(reply).toMatchObject({
      ok: true,
      result: {
        groupId: expect.stringMatching(/^group-/),
        grouped: ['term-upstream', 'term-owned'],
        skipped: 0
      }
    })
    const groupId = (reply.result as { groupId: string }).groupId
    const project = (await new WorkspaceStore().load({ sideline: false })).projects[0]
    const group = project.nodes.find((node) => node.id === groupId)!
    expect(project.nodes[0]).toMatchObject({ id: groupId, kind: 'group' })
    expect(group.title).toBe('Director team')
    for (const id of ['term-upstream', 'term-owned']) {
      const child = project.nodes.find((node) => node.id === id)!
      expect(child.parentId).toBe(groupId)
      expect({
        x: group.position.x + child.position.x,
        y: group.position.y + child.position.y
      }).toEqual(beforePositions.get(id))
    }
    expect(published.map((node) => node.id)).toEqual(
      expect.arrayContaining([groupId, 'term-upstream', 'term-owned'])
    )
    expect(publishedProjects.at(-1)?.nodes.find((node) => node.id === groupId)?.title).toBe(
      'Director team'
    )
    const projectFile = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.nodeterm', 'project.json'), 'utf8')
    ) as { nodes: CanvasNodeState[] }
    expect(projectFile.nodes.find((node) => node.id === groupId)).toMatchObject({
      kind: 'group',
      title: 'Director team'
    })
  })

  it('lets the creator close a nested frame only, promoting surviving members to its parent', async () => {
    const outerReply = await factory.group('term-source', {
      nodes: 'term-upstream,term-owned',
      label: 'Outer'
    })
    const outerId = (outerReply.result as { groupId: string }).groupId
    const innerReply = await factory.group('term-source', {
      nodes: 'term-upstream,term-owned',
      label: 'Inner'
    })
    const innerId = (innerReply.result as { groupId: string }).groupId
    const before = (await store.load({ sideline: false })).projects[0]
    const root = (project: (typeof before), id: string): { x: number; y: number } => {
      const node = project.nodes.find((candidate) => candidate.id === id)!
      let x = node.position.x
      let y = node.position.y
      let parentId = node.parentId
      const seen = new Set<string>()
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId)
        const parent = project.nodes.find((candidate) => candidate.id === parentId)
        if (!parent) break
        x += parent.position.x
        y += parent.position.y
        parentId = parent.parentId
      }
      return { x, y }
    }
    const rootsBefore = new Map(
      ['term-upstream', 'term-owned'].map((id) => [id, root(before, id)])
    )
    published.length = 0
    publishedProjects.length = 0
    removed.length = 0

    await expect(factory.close('term-source', { node: innerId }, true)).resolves.toMatchObject({
      ok: true,
      result: { ids: [innerId] }
    })

    const after = (await new WorkspaceStore().load({ sideline: false })).projects[0]
    expect(after.nodes.some((node) => node.id === innerId)).toBe(false)
    expect(after.nodes.some((node) => node.id === outerId)).toBe(true)
    for (const id of ['term-upstream', 'term-owned']) {
      expect(after.nodes.find((node) => node.id === id)?.parentId).toBe(outerId)
      expect(root(after, id)).toEqual(rootsBefore.get(id))
    }
    expect(pty.destroys).toEqual([])
    expect(removed).toEqual([innerId])
    expect(published.map((node) => node.id)).toEqual(
      expect.arrayContaining(['term-upstream', 'term-owned'])
    )
    expect(publishedProjects.at(-1)?.nodes.some((node) => node.id === innerId)).toBe(false)
  })

  it('refuses a non-creator that tries to close a headless-created frame', async () => {
    const grouped = await factory.group('term-source', {
      nodes: 'term-upstream,term-owned'
    })
    const groupId = (grouped.result as { groupId: string }).groupId
    publishedProjects.length = 0

    await expect(factory.close('term-upstream', { node: groupId }, true)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('close-not-owner')
    })
    expect((await store.load({ sideline: false })).projects[0].nodes.some(
      (node) => node.id === groupId
    )).toBe(true)
    expect(pty.destroys).toEqual([])
    expect(removed).toEqual([])
    expect(publishedProjects).toEqual([])
  })

  it('closes an owned empty frame after its members were separately closed', async () => {
    const first = await factory.openTerminal('term-source', {}, true)
    const second = await factory.openTerminal('term-source', {}, true)
    const memberIds = [
      (first.result as { id: string }).id,
      (second.result as { id: string }).id
    ]
    const grouped = await factory.group('term-source', { nodes: memberIds.join(',') })
    const groupId = (grouped.result as { groupId: string }).groupId

    for (const id of memberIds) {
      await expect(factory.close('term-source', { node: id }, true)).resolves.toMatchObject({
        ok: true
      })
    }
    expect((await store.load({ sideline: false })).projects[0].nodes.find(
      (node) => node.id === groupId
    )).toMatchObject({ kind: 'group' })

    await expect(factory.close('term-source', { node: groupId }, true)).resolves.toMatchObject({
      ok: true,
      result: { ids: [groupId] }
    })
    const after = await store.load({ sideline: false })
    expect(after.projects[0].nodes.some((node) => node.id === groupId)).toBe(false)
    expect(pty.destroys.map((entry) => entry.nodeId)).toEqual(memberIds)
    expect(removed).toEqual([...memberIds, groupId])
  })

  it('applies a validated palette color when creating a group', async () => {
    const reply = await factory.group('term-source', {
      nodes: 'term-upstream,term-owned',
      label: 'Purple team',
      color: '#bf5af2'
    })
    const groupId = (reply.result as { groupId: string }).groupId
    const project = (await new WorkspaceStore().load({ sideline: false })).projects[0]
    expect(project.nodes.find((node) => node.id === groupId)).toMatchObject({
      title: 'Purple team',
      color: '#bf5af2'
    })
    expect(publishedProjects.at(-1)?.nodes.find((node) => node.id === groupId)?.color).toBe(
      '#bf5af2'
    )
    expect(pty.sends).toEqual([])
  })

  it('recolors a node, frame, and sticky with persistence and fanout but no PTY write', async () => {
    const grouped = await factory.group('term-source', {
      nodes: 'term-upstream,term-owned',
      label: 'Color targets'
    })
    const groupId = (grouped.result as { groupId: string }).groupId
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push({
      id: 'sticky-color',
      kind: 'sticky',
      position: { x: 1200, y: 30 },
      size: { width: 240, height: 200 },
      title: 'Color note',
      color: '#ffd60a',
      group: null,
      text: 'ready'
    })
    await store.save(workspace)
    ownership.record('sticky-color', { sourceNodeId: 'term-source', projectId: 'project-1' })
    published.length = 0
    publishedProjects.length = 0

    await expect(factory.color('term-source', {
      node: `term-upstream,${groupId},sticky-color`,
      color: '#32d74b'
    })).resolves.toMatchObject({
      ok: true,
      result: {
        colored: ['term-upstream', groupId, 'sticky-color'],
        skipped: 0,
        color: '#32d74b'
      }
    })
    const project = (await new WorkspaceStore().load({ sideline: false })).projects[0]
    for (const id of ['term-upstream', groupId, 'sticky-color']) {
      expect(project.nodes.find((node) => node.id === id)?.color, id).toBe('#32d74b')
    }
    expect(published.map((node) => node.id)).toEqual([
      'term-upstream',
      groupId,
      'sticky-color'
    ])
    expect(publishedProjects).toHaveLength(1)
    expect(pty.sends).toEqual([])
    expect(pty.destroys).toEqual([])
    const projectFile = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.nodeterm', 'project.json'), 'utf8')
    ) as { nodes: CanvasNodeState[] }
    expect(projectFile.nodes.find((node) => node.id === 'sticky-color')?.color).toBe('#32d74b')
  })

  it('refuses invalid group and recolor values by name without persistence or fanout', async () => {
    await expect(factory.group('term-source', {
      nodes: 'term-upstream,term-owned',
      color: 'var(--danger)'
    })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('node-color-invalid')
    })
    await expect(factory.color('term-source', {
      node: 'term-source',
      color: '#ffffff'
    })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('node-color-invalid')
    })
    const project = (await store.load({ sideline: false })).projects[0]
    expect(project.nodes.filter((node) => node.kind === 'group')).toEqual([])
    expect(project.nodes.find((node) => node.id === 'term-source')?.color).toBe('#d97757')
    expect(published).toEqual([])
    expect(publishedProjects).toEqual([])
    expect(pty.sends).toEqual([])
  })

  it('refuses grouping across containers or across an ancestor boundary', async () => {
    const workspace = await store.load({ sideline: false })
    const frame: CanvasNodeState = {
      id: 'group-existing',
      kind: 'group',
      position: { x: 700, y: 20 },
      size: { width: 760, height: 560 },
      title: 'Existing frame',
      color: '#32d74b',
      group: null
    }
    const child = terminal('term-inside', 'Inside', 'gemini', 40)
    child.parentId = frame.id
    workspace.projects[0].nodes.unshift(frame)
    workspace.projects[0].nodes.push(child)
    await store.save(workspace)
    ownership.record('group-existing', { sourceNodeId: 'term-source', projectId: 'project-1' })
    ownership.record('term-inside', { sourceNodeId: 'term-source', projectId: 'project-1' })

    for (const nodes of ['term-inside,term-upstream', 'group-existing,term-inside']) {
      await expect(factory.group('term-source', { nodes })).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('siblings in one container')
      })
    }
    const after = await store.load({ sideline: false })
    expect(after.projects[0].nodes.filter((node) => node.kind === 'group')).toHaveLength(1)
    expect(after.projects[0].nodes.find((node) => node.id === 'term-inside')?.parentId).toBe(
      'group-existing'
    )
    expect(publishedProjects).toEqual([])
  })

  /**
   * The recovery half of grouping. `group` only ever wraps loose siblings, so before these four a
   * Server-Edition canvas the spawn tray had collected could not be un-collected from inside a
   * session at all — a director's attempt to take one card back out answered
   * `control-unsupported-on-this-edition`, and the operator had to drag it by hand.
   */
  describe('the structural quartet: move, ungroup, arrange and align', () => {
    /** Absolute (root-space) position, which is what every one of these transforms preserves. */
    const rootOf = (nodes: CanvasNodeState[], id: string): { x: number; y: number } => {
      const node = nodes.find((candidate) => candidate.id === id)!
      let { x, y } = node.position
      let parentId = node.parentId
      const seen = new Set<string>()
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId)
        const parent = nodes.find((candidate) => candidate.id === parentId)
        if (!parent) break
        x += parent.position.x
        y += parent.position.y
        parentId = parent.parentId
      }
      return { x, y }
    }
    const nodesNow = async (): Promise<CanvasNodeState[]> =>
      (await new WorkspaceStore().load({ sideline: false })).projects[0].nodes

    /** A node this Server did not open: present on the canvas, absent from the creator ledger. */
    const addForeign = async (id: string, parentId?: string): Promise<void> => {
      const workspace = await store.load({ sideline: false })
      const node = terminal(id, 'Foreign', 'claude', 1500)
      if (parentId) node.parentId = parentId
      workspace.projects[0].nodes.push(node)
      await store.save(workspace)
    }

    const groupOwned = async (nodes: string, label?: string): Promise<string> => {
      const reply = await factory.group('term-source', { nodes, ...(label ? { label } : {}) })
      return (reply.result as { groupId: string }).groupId
    }

    it('takes a card back OUT of a frame, keeping where it sits and re-hugging what it left', async () => {
      const groupId = await groupOwned('term-upstream,term-owned', 'Spawn tray')
      const before = await nodesNow()
      const wasAt = rootOf(before, 'term-owned')
      const frameBefore = before.find((node) => node.id === groupId)!
      published.length = 0
      publishedProjects.length = 0

      await expect(
        factory.move('term-source', { nodes: 'term-owned' }, true)
      ).resolves.toMatchObject({
        ok: true,
        result: { moved: ['term-owned'], group: null }
      })

      const after = await nodesNow()
      const moved = after.find((node) => node.id === 'term-owned')!
      expect(moved.parentId).toBeUndefined()
      expect(rootOf(after, 'term-owned')).toEqual(wasAt)
      // The frame it left is now sized around the one card it kept, not around the gap.
      const frameAfter = after.find((node) => node.id === groupId)!
      expect(frameAfter.size.width).toBeLessThan(frameBefore.size.width)
      expect(rootOf(after, 'term-upstream')).toEqual(rootOf(before, 'term-upstream'))
      expect(published.map((node) => node.id)).toEqual(
        expect.arrayContaining(['term-owned', groupId])
      )
      expect(publishedProjects).toHaveLength(1)
      expect(pty.sends).toEqual([])
      expect(pty.destroys).toEqual([])
    })

    it('moves a card from one frame into another, and a whole frame subtree with it', async () => {
      const from = await groupOwned('term-upstream,term-owned', 'From')
      const opened = await factory.openTerminal('term-source', {}, true)
      const strayId = (opened.result as { id: string }).id
      const into = await groupOwned(strayId, 'Into')
      const before = await nodesNow()
      const wasAt = rootOf(before, 'term-owned')

      await expect(
        factory.move('term-source', { nodes: 'term-owned', group: into }, true)
      ).resolves.toMatchObject({ ok: true, result: { moved: ['term-owned'], group: into } })

      const after = await nodesNow()
      expect(after.find((node) => node.id === 'term-owned')?.parentId).toBe(into)
      expect(rootOf(after, 'term-owned')).toEqual(wasAt)
      // Frames precede their descendants, or React Flow hydrates an orphan.
      expect(after.findIndex((node) => node.id === into)).toBeLessThan(
        after.findIndex((node) => node.id === 'term-owned')
      )

      // …and a FRAME travels as one unit, its own children keeping their places.
      const nested = rootOf(after, 'term-upstream')
      await expect(
        factory.move('term-source', { nodes: from, group: into }, true)
      ).resolves.toMatchObject({ ok: true, result: { moved: [from] } })
      const nestedAfter = await nodesNow()
      expect(nestedAfter.find((node) => node.id === from)?.parentId).toBe(into)
      expect(nestedAfter.find((node) => node.id === 'term-upstream')?.parentId).toBe(from)
      expect(rootOf(nestedAfter, 'term-upstream')).toEqual(nested)
    })

    it('refuses a cycle — a frame into itself or its own descendant — and writes nothing', async () => {
      const inner = await groupOwned('term-upstream,term-owned', 'Inner')
      const outer = await groupOwned(inner, 'Outer')
      const before = structuredClone(await nodesNow())
      published.length = 0
      publishedProjects.length = 0

      // An ancestor into its own descendant, and a frame into itself.
      for (const nodes of [outer, inner]) {
        const reply = await factory.move('term-source', { nodes, group: inner }, true)
        expect(reply, nodes).toMatchObject({ ok: false })
        expect(reply.error, nodes).toContain('would nest a frame in itself')
      }
      expect(await nodesNow()).toEqual(before)
      expect(published).toEqual([])
      expect(publishedProjects).toEqual([])
    })

    it('refuses move against an unowned card, an unowned destination, and unowned collateral', async () => {
      await addForeign('term-foreign')
      const groupId = await groupOwned('term-upstream,term-owned', 'Owned tray')
      // A frame this Server did not open, offered as a destination.
      const workspace = await store.load({ sideline: false })
      workspace.projects[0].nodes.unshift({
        id: 'group-foreign',
        kind: 'group',
        position: { x: 2000, y: 20 },
        size: { width: 400, height: 300 },
        title: 'Operator frame',
        color: '#32d74b',
        group: null
      })
      await store.save(workspace)
      const before = structuredClone(await nodesNow())
      published.length = 0
      publishedProjects.length = 0

      await expect(
        factory.move('term-source', { nodes: 'term-foreign' }, true)
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('move-not-owner')
      })
      await expect(
        factory.move('term-source', { nodes: 'term-owned', group: 'group-foreign' }, true)
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('move-not-owner')
      })

      // Collateral: the card named is owned and so is the destination, but re-hugging the frame it
      // LEAVES re-bases a sibling this caller never opened. The whole request refuses.
      await addForeign('term-foreign-child', groupId)
      const opened = await factory.openTerminal('term-source', {}, true)
      const into = await groupOwned((opened.result as { id: string }).id, 'Into')
      published.length = 0
      publishedProjects.length = 0
      const beforeCollateral = structuredClone(await nodesNow())
      await expect(
        factory.move('term-source', { nodes: 'term-owned', group: into }, true)
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('move-not-owner')
      })
      expect(await nodesNow()).toEqual(beforeCollateral)
      expect(beforeCollateral.map((node) => node.id)).toEqual(
        expect.arrayContaining(before.map((node) => node.id))
      )
      expect(published).toEqual([])
      expect(publishedProjects).toEqual([])
    })

    it('dissolves a frame into ITS parent, keeping the cards exactly where they look', async () => {
      const inner = await groupOwned('term-upstream,term-owned', 'Inner')
      const outer = await groupOwned(inner, 'Outer')
      const before = await nodesNow()
      const roots = new Map(
        ['term-upstream', 'term-owned'].map((id) => [id, rootOf(before, id)])
      )
      published.length = 0
      publishedProjects.length = 0
      removed.length = 0

      await expect(factory.ungroup('term-source', { group: inner }, true)).resolves.toMatchObject({
        ok: true,
        result: { freed: ['term-upstream', 'term-owned'], group: inner }
      })

      const after = await nodesNow()
      expect(after.some((node) => node.id === inner)).toBe(false)
      for (const id of ['term-upstream', 'term-owned']) {
        // Promoted one level — to the frame's OWN parent, never to the root.
        expect(after.find((node) => node.id === id)?.parentId).toBe(outer)
        expect(rootOf(after, id)).toEqual(roots.get(id))
      }
      expect(removed).toEqual([inner])
      expect(published.map((node) => node.id)).toEqual(['term-upstream', 'term-owned'])
      // The ledger entry goes with the frame: a dissolved frame is not a node anyone still owns.
      await expect(factory.rename('term-source', { node: inner, title: 'Ghost' })).resolves
        .toMatchObject({ ok: false })
      expect(pty.destroys).toEqual([])
    })

    it('promotes a frame’s children to the top level when the frame had no parent', async () => {
      const groupId = await groupOwned('term-upstream,term-owned', 'Flat')
      const before = await nodesNow()
      const roots = new Map(
        ['term-upstream', 'term-owned'].map((id) => [id, rootOf(before, id)])
      )

      await expect(factory.ungroup('term-source', { group: groupId }, true)).resolves.toMatchObject(
        { ok: true }
      )
      const after = await nodesNow()
      for (const id of ['term-upstream', 'term-owned']) {
        expect(after.find((node) => node.id === id)?.parentId).toBeUndefined()
        expect(rootOf(after, id)).toEqual(roots.get(id))
      }
    })

    it('refuses to dissolve a frame it does not own, or one holding a card it does not own', async () => {
      const workspace = await store.load({ sideline: false })
      workspace.projects[0].nodes.unshift({
        id: 'group-foreign',
        kind: 'group',
        position: { x: 2000, y: 20 },
        size: { width: 400, height: 300 },
        title: 'Operator frame',
        color: '#32d74b',
        group: null
      })
      await store.save(workspace)
      const owned = await groupOwned('term-upstream,term-owned', 'Owned tray')
      await addForeign('term-foreign-child', owned)
      const before = structuredClone(await nodesNow())
      published.length = 0
      publishedProjects.length = 0
      removed.length = 0

      await expect(
        factory.ungroup('term-source', { group: 'group-foreign' }, true)
      ).resolves.toMatchObject({ ok: false, error: expect.stringContaining('ungroup-not-owner') })
      // The frame IS owned here; the refusal is about the card promotion would rewrite.
      await expect(factory.ungroup('term-source', { group: owned }, true)).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('ungroup-not-owner')
      })
      expect(await nodesNow()).toEqual(before)
      expect(removed).toEqual([])
      expect(published).toEqual([])
      expect(publishedProjects).toEqual([])
    })

    it('tidies a frame’s children into a row and shrinks the frame around them', async () => {
      const groupId = await groupOwned('term-upstream,term-owned', 'Wide tray')
      const before = await nodesNow()
      const frameBefore = before.find((node) => node.id === groupId)!
      published.length = 0
      publishedProjects.length = 0

      await expect(
        factory.arrange('term-source', { nodes: 'term-upstream,term-owned', layout: 'row' }, true)
      ).resolves.toMatchObject({
        ok: true,
        message: expect.stringContaining('as row'),
        result: { count: 2, container: groupId }
      })

      const after = await nodesNow()
      const [a, b] = ['term-upstream', 'term-owned'].map(
        (id) => after.find((node) => node.id === id)!
      )
      expect(a.position.y).toBe(b.position.y)
      expect(b.position.x).toBe(a.position.x + a.size.width + 40)
      // Grouping keeps each card's scattered spot, so a fresh frame is too wide; this is the fix.
      const frameAfter = after.find((node) => node.id === groupId)!
      expect(frameAfter.size.width).toBeLessThan(frameBefore.size.width)
      // Only what actually MOVED is published: the row's first card was already at the origin the
      // arrange picked, and re-hugging a frame rebuilds every child record whether or not its
      // numbers changed. The fanout follows the value diff, not object identity.
      expect(published.map((node) => node.id)).toEqual(
        expect.arrayContaining([groupId, 'term-owned'])
      )
      expect(published.map((node) => node.id)).not.toContain('term-upstream')
    })

    it('aligns top-level cards without inventing a container to shrink', async () => {
      const before = await nodesNow()
      expect(before.find((node) => node.id === 'term-upstream')?.parentId).toBeUndefined()

      await expect(
        factory.align('term-source', { nodes: 'term-upstream,term-owned', edge: 'left' }, true)
      ).resolves.toMatchObject({
        ok: true,
        message: expect.stringContaining('to left'),
        result: { count: 2, container: null }
      })
      const after = await nodesNow()
      const xs = ['term-upstream', 'term-owned'].map(
        (id) => after.find((node) => node.id === id)!.position.x
      )
      expect(xs[0]).toBe(xs[1])
      expect(after.filter((node) => node.kind === 'group')).toEqual([])
    })

    it('refuses a mixed-container set, a bad edge, and an unowned member', async () => {
      const groupId = await groupOwned('term-owned', 'One card')
      await addForeign('term-foreign')
      const before = structuredClone(await nodesNow())
      published.length = 0
      publishedProjects.length = 0

      await expect(
        factory.arrange('term-source', { nodes: 'term-owned,term-upstream' }, true)
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('different containers')
      })
      await expect(
        factory.arrange('term-source', { nodes: 'nope-1,nope-2' }, true)
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('none of the given node ids exist')
      })
      await expect(
        factory.align('term-source', { nodes: 'term-upstream', edge: 'diagonal' }, true)
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('align requires --edge')
      })
      await expect(
        factory.arrange('term-source', { nodes: 'term-upstream,term-foreign' }, true)
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('arrange-not-owner')
      })
      await expect(
        factory.arrange('term-source', { nodes: 'term-upstream', layout: 'spiral' }, true)
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('arrange requires --layout')
      })
      expect(groupId).toMatch(/^group-/)
      expect(await nodesNow()).toEqual(before)
      expect(published).toEqual([])
      expect(publishedProjects).toEqual([])
    })

    it('takes the identity gate at the factory too, not only at the control boundary', async () => {
      const groupId = await groupOwned('term-upstream,term-owned', 'Tray')
      const before = structuredClone(await nodesNow())
      published.length = 0
      publishedProjects.length = 0

      const replies = [
        await factory.move('term-source', { nodes: 'term-owned' }, false),
        await factory.ungroup('term-source', { group: groupId }, false),
        await factory.arrange('term-source', { nodes: 'term-upstream,term-owned' }, false),
        await factory.align('term-source', { nodes: 'term-upstream,term-owned', edge: 'left' }, false)
      ]
      expect(replies.map((reply) => reply.error)).toEqual([
        expect.stringContaining('move-identity-refused'),
        expect.stringContaining('ungroup-identity-refused'),
        expect.stringContaining('arrange-identity-refused'),
        expect.stringContaining('align-identity-refused')
      ])
      expect(await nodesNow()).toEqual(before)
      expect(published).toEqual([])
      expect(publishedProjects).toEqual([])
      expect(pty.destroys).toEqual([])
    })

    it('refuses an unsupported flag by name instead of silently ignoring it', async () => {
      for (const [reply, verb] of [
        [await factory.move('term-source', { nodes: 'term-owned', label: 'x' }, true), 'move'],
        [await factory.ungroup('term-source', { group: 'g', nodes: 'x' }, true), 'ungroup'],
        [await factory.arrange('term-source', { nodes: 'x', edge: 'left' }, true), 'arrange'],
        [await factory.align('term-source', { nodes: 'x', edge: 'left', cols: '2' }, true), 'align']
      ] as const) {
        expect(reply, verb).toMatchObject({ ok: false, error: expect.stringContaining(verb) })
        expect(reply.error, verb).toContain('is not supported by Server Edition canvas control')
      }
    })
  })

  it('renames a node, group, and sticky durably without ever writing into their panes', async () => {
    const grouped = await factory.group('term-source', {
      nodes: 'term-upstream,term-owned',
      label: 'Old group'
    })
    const groupId = (grouped.result as { groupId: string }).groupId
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push({
      id: 'sticky-status',
      kind: 'sticky',
      position: { x: 1200, y: 30 },
      size: { width: 240, height: 200 },
      title: 'Old note',
      color: '#ffd60a',
      group: null,
      text: 'ready'
    })
    await store.save(workspace)
    ownership.record('sticky-status', { sourceNodeId: 'term-source', projectId: 'project-1' })
    published.length = 0
    publishedProjects.length = 0

    await expect(
      factory.rename('term-source', { node: 'term-upstream', title: 'Reviewed\nUpstream' })
    ).resolves.toMatchObject({ ok: true })
    await expect(
      factory.rename('term-source', { node: groupId, title: 'Director group' })
    ).resolves.toMatchObject({ ok: true })
    await expect(
      factory.rename('term-source', { node: 'sticky-status', title: 'Round status' })
    ).resolves.toMatchObject({ ok: true })

    const project = (await new WorkspaceStore().load({ sideline: false })).projects[0]
    expect(project.nodes.find((node) => node.id === 'term-upstream')).toMatchObject({
      title: 'Reviewed Upstream',
      titleAuto: false
    })
    expect(project.nodes.find((node) => node.id === groupId)).toMatchObject({
      title: 'Director group',
      titleAuto: false
    })
    expect(project.nodes.find((node) => node.id === 'sticky-status')).toMatchObject({
      title: 'Round status',
      titleAuto: false
    })
    expect(published.map((node) => node.id)).toEqual([
      'term-upstream',
      groupId,
      'sticky-status'
    ])
    expect(publishedProjects).toHaveLength(3)
    expect(pty.sends).toEqual([])
    const projectFile = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.nodeterm', 'project.json'), 'utf8')
    ) as { nodes: CanvasNodeState[] }
    expect(projectFile.nodes.find((node) => node.id === 'sticky-status')?.title).toBe(
      'Round status'
    )
  })

  it('places repeated spawns in the first free deterministic slots without overlapping busy nodes', async () => {
    const workspace = await store.load({ sideline: false })
    // Slot zero to the right of the source is already busy before any control request arrives.
    workspace.projects[0].nodes.push(terminal('term-busy-slot', 'Busy slot', 'gemini', 740))
    await store.save(workspace)

    const spawnedIds: string[] = []
    for (let i = 0; i < 5; i++) {
      const reply = await factory.openTerminal('term-source', {}, true)
      spawnedIds.push((reply.result as { id: string }).id)
    }

    const nodes = (await store.load({ sideline: false })).projects[0].nodes
    // Existing explicit frames use relative positions; overlap is measured on the canvas.
    const absolute = (node: CanvasNodeState): { x: number; y: number } => {
      let { x, y } = node.position
      const seen = new Set<string>([node.id])
      let parentId = node.parentId
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId)
        const parent = nodes.find((candidate) => candidate.id === parentId)
        if (!parent) break
        x += parent.position.x
        y += parent.position.y
        parentId = parent.parentId
      }
      return { x, y }
    }
    const overlap = (a: CanvasNodeState, b: CanvasNodeState): boolean => {
      const pa = absolute(a)
      const pb = absolute(b)
      return (
        pa.x < pb.x + b.size.width &&
        pa.x + a.size.width > pb.x &&
        pa.y < pb.y + b.size.height &&
        pa.y + a.size.height > pb.y
      )
    }
    const cards = nodes.filter((candidate) => candidate.kind !== 'group')
    for (const id of spawnedIds) {
      const node = nodes.find((candidate) => candidate.id === id)!
      expect(cards.filter((candidate) => candidate.id !== id).some((candidate) => overlap(node, candidate)), id)
        .toBe(false)
    }
    expect(new Set(spawnedIds.map((id) => {
      const position = absolute(nodes.find((candidate) => candidate.id === id)!)
      return `${position.x},${position.y}`
    })).size).toBe(spawnedIds.length)
  })

  it.each([
    ['claude', "claude 'do work'"],
    ['codex', "codex 'do work' --ask-for-approval untrusted"],
    ['gemini', "gemini 'do work'"]
  ] as const)('assembles the %s launch through the shared command builder', async (agent, command) => {
    const reply = await factory.openAgent(
      'term-source',
      { agent, prompt: 'do   work' },
      true
    )
    expect(reply.ok).toBe(true)
    const id = (reply.result as { id: string }).id
    expect(pty.creates.at(-1)).toMatchObject({
      persistKey: id,
      ownerProjectId: 'project-1',
      agentId: agent
    })
    expect(pty.sends.at(-1)).toEqual({ nodeId: id, text: command })
  })

  it('feature-detects Claude Remote Control and safely passes an optional name', async () => {
    remoteControlFlag = true

    const unnamed = await factory.openAgent(
      'term-source',
      { agent: 'claude', 'remote-control': '' },
      true
    )
    expect(unnamed.ok).toBe(true)
    expect(pty.sends.at(-1)?.text).toBe('claude --remote-control')

    const named = await factory.openAgent(
      'term-source',
      {
        agent: 'claude',
        prompt: 'watch this',
        'remote-control': "  Overnight\nO'Brien  "
      },
      true
    )
    expect(named.ok).toBe(true)
    expect(pty.sends.at(-1)?.text).toBe(
      "claude 'watch this' --remote-control 'Overnight O'\\''Brien'"
    )
  })

  it('refuses unsupported or non-Claude Remote Control before creating a node', async () => {
    await expect(
      factory.openAgent('term-source', { agent: 'claude', 'remote-control': '' }, true)
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('remote-control-unsupported')
    })
    await expect(
      factory.openAgent('term-source', { agent: 'codex', 'remote-control': '' }, true)
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('remote-control-agent-refused')
    })
    expect(pty.creates).toEqual([])
  })

  it('never cold-spawns a persisted arm during boot reconciliation', async () => {
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push({
      ...terminal('term-dormant', 'Dormant'),
      pendingLaunch: {
        after: [],
        command: "claude 'must stay dormant'",
        executor: 'server'
      }
    })
    await store.save(workspace)

    const load = vi.spyOn(store, 'load')
    await factory.start()

    expect(load).not.toHaveBeenCalled()
    expect(pty.creates).toEqual([])
    expect(pty.sends).toEqual([])
    load.mockRestore()
    expect((await store.load({ sideline: false })).projects[0].nodes
      .find((node) => node.id === 'term-dormant')?.pendingLaunch).toBeDefined()
  })

  it('does not adopt or control a persisted arm even when its backend survived', async () => {
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push({
      ...terminal('term-survivor', 'Survivor'),
      pendingLaunch: {
        after: [],
        command: "claude 'resume owned work'",
        executor: 'server'
      }
    })
    await store.save(workspace)
    pty.live.add('term-survivor')

    await factory.start()

    expect(pty.creates).toEqual([])
    expect(pty.sends).toEqual([])
    expect((await store.load({ sideline: false })).projects[0].nodes
      .find((node) => node.id === 'term-survivor')?.pendingLaunch).toBeDefined()
  })

  it('does not grant a plain shell Claude control authority by default', async () => {
    const workspace = await store.load({ sideline: false })
    workspace.projects[0].nodes.push({
      ...terminal('term-plain', 'Plain shell'),
      agentId: undefined
    })
    await store.save(workspace)

    await expect(factory.openTerminal('term-plain', {}, true)).resolves.toEqual({
      ok: false,
      error: 'source node is not a control-capable agent'
    })
    expect(pty.creates).toEqual([])
  })

  it('routes a Codex launch through the managed launcher when Server shared identity is ready', async () => {
    codexSharedIdentity = true

    const reply = await factory.openAgent(
      'term-source',
      { agent: 'codex', prompt: 'do work' },
      true
    )

    expect(reply.ok).toBe(true)
    const id = (reply.result as { id: string }).id
    expect(pty.sends.at(-1)).toEqual({
      nodeId: id,
      text: "nodeterm-codex 'do work' --ask-for-approval untrusted"
    })
  })

  it('starts a Codex thread under an explicit --sandbox, lifted by the managed launcher', async () => {
    codexSharedIdentity = true

    const reply = await factory.openAgent(
      'term-source',
      { agent: 'codex', prompt: 'commit and push', sandbox: 'danger-full-access' },
      true
    )

    expect(reply.ok).toBe(true)
    const id = (reply.result as { id: string }).id
    expect(pty.sends.at(-1)).toEqual({
      nodeId: id,
      text: "nodeterm-codex 'commit and push' --ask-for-approval untrusted --sandbox 'danger-full-access'"
    })
  })

  it('refuses --sandbox for a non-Codex agent or an unknown mode before creating anything', async () => {
    const before = await store.load({ sideline: false })
    await expect(
      factory.openAgent('term-source', { agent: 'claude', sandbox: 'danger-full-access' }, true)
    ).resolves.toEqual({ ok: false, error: 'sandbox-agent-refused: --sandbox requires --agent codex' })
    await expect(
      factory.openAgent('term-source', { agent: 'codex', sandbox: 'yolo' }, true)
    ).resolves.toEqual({
      ok: false,
      error: 'sandbox-mode-refused: --sandbox must be one of read-only|workspace-write|danger-full-access'
    })
    expect(pty.creates).toEqual([])
    expect(await store.load({ sideline: false })).toEqual(before)
  })

  it('names agent cards from --title and keeps the session from renaming them', async () => {
    const one = await factory.openAgent('term-source', { agent: 'codex', title: '  W-0300 K2c\nfixes ' }, true)
    const two = await factory.openAgent('term-source', { agent: 'claude', title: 'Review', count: '2' }, true)
    expect(one.ok && two.ok).toBe(true)
    const workspace = await store.load({ sideline: false })
    const titled = workspace.projects[0].nodes
      .filter((node) => ['W-0300 K2c fixes', 'Review 1', 'Review 2'].includes(node.title ?? ''))
      .map((node) => [node.title, node.titleAuto])
    expect(titled).toEqual([
      ['W-0300 K2c fixes', false],
      ['Review 1', false],
      ['Review 2', false]
    ])
    await expect(factory.openAgent('term-source', { agent: 'codex', title: '   ' }, true)).resolves.toEqual({
      ok: false,
      error: 'open-agent: --title must not be empty'
    })
  })

  it('persists --after without launching, then flushes exactly once on the idle state', async () => {
    states['term-upstream'] = 'working'
    const reply = await factory.openAgent(
      'term-source',
      { agent: 'claude', prompt: 'consume result', after: 'term-upstream' },
      true
    )
    expect(reply.ok).toBe(true)
    const id = (reply.result as { id: string }).id
    expect(pty.sends).toEqual([])

    let workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.find((node) => node.id === id)?.pendingLaunch).toEqual({
      after: ['term-upstream'],
      command: "claude 'consume result'",
      executor: 'server'
    })
    expect(workspace.projects[0].bridges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'term-source', target: id }),
        expect.objectContaining({ source: id, target: 'term-upstream' })
      ])
    )

    states['term-upstream'] = 'done'
    await factory.refreshArmed()
    await factory.refreshArmed()
    expect(pty.sends).toEqual([{ nodeId: id, text: "claude 'consume result'" }])
    workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.find((node) => node.id === id)?.pendingLaunch).toBeUndefined()
  })

  it('holds a fresh dependency through its boot done blip, then releases after working -> done', async () => {
    const upstreamReply = await factory.openAgent(
      'term-source',
      { agent: 'claude', prompt: 'produce result' },
      true
    )
    const upstreamId = (upstreamReply.result as { id: string }).id
    pty.sends.length = 0

    const downstreamReply = await factory.openAgent(
      'term-source',
      { agent: 'claude', prompt: 'consume result', after: upstreamId },
      true
    )
    const downstreamId = (downstreamReply.result as { id: string }).id
    let workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.find((node) => node.id === downstreamId)?.pendingLaunch)
      .toMatchObject({ after: [upstreamId], awaitWorking: [upstreamId] })

    // Fresh Claude briefly idles at its composer before its argv prompt begins. This done is not
    // terminal evidence because no working turn has been observed since the downstream was armed.
    states[upstreamId] = 'done'
    factory.onAgentEvent({ nodeId: upstreamId, state: 'done' })
    await factory.refreshArmed()
    expect(pty.sends).toEqual([])

    states[upstreamId] = 'working'
    factory.onAgentEvent({ nodeId: upstreamId, state: 'working' })
    await factory.refreshArmed()
    expect(pty.sends).toEqual([])
    workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.find((node) => node.id === downstreamId)?.pendingLaunch)
      .not.toHaveProperty('awaitWorking')

    states[upstreamId] = 'done'
    factory.onAgentEvent({ nodeId: upstreamId, state: 'done' })
    await factory.refreshArmed()
    expect(pty.sends).toEqual([{ nodeId: downstreamId, text: "claude 'consume result'" }])
    workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.find((node) => node.id === downstreamId)?.pendingLaunch)
      .toBeUndefined()
  })

  it('launches immediately when a fresh dependency is already done at arm time', async () => {
    const upstreamReply = await factory.openAgent(
      'term-source',
      { agent: 'claude', prompt: 'produce result' },
      true
    )
    const upstreamId = (upstreamReply.result as { id: string }).id
    states[upstreamId] = 'done'
    pty.sends.length = 0

    const downstreamReply = await factory.openAgent(
      'term-source',
      { agent: 'claude', prompt: 'consume result', after: upstreamId },
      true
    )
    const downstreamId = (downstreamReply.result as { id: string }).id
    expect(pty.sends).toEqual([{ nodeId: downstreamId, text: "claude 'consume result'" }])
    const workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.find((node) => node.id === downstreamId)?.pendingLaunch)
      .toBeUndefined()
  })

  it('creates and updates a persisted sticky with lineage and an accountable byline', async () => {
    const createdReply = await factory.sticky('term-source', {
      node: 'Round status',
      create: 'yes',
      text: 'Round 1 complete'
    })
    expect(createdReply).toMatchObject({
      ok: true,
      result: { id: expect.stringMatching(/^sticky-/), created: true, mode: 'replace' }
    })
    const id = (createdReply.result as { id: string }).id

    let workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.find((node) => node.id === id)).toMatchObject({
      kind: 'sticky',
      title: 'Round status',
      text: 'Round 1 complete',
      textUpdatedBy: 'Director'
    })
    expect(workspace.projects[0].ropes).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: 'term-source', target: id })])
    )

    const updatedReply = await factory.sticky('term-source', {
      node: id,
      append: 'Round 2 ready'
    })
    expect(updatedReply).toMatchObject({
      ok: true,
      result: { id, created: false, mode: 'append' }
    })
    workspace = await store.load({ sideline: false })
    expect(workspace.projects[0].nodes.find((node) => node.id === id)?.text).toBe(
      'Round 1 complete\nRound 2 ready'
    )
    expect(published.filter((node) => node.id === id)).toHaveLength(2)
  })

  it('refuses a non-v1 agent before a node or PTY is created', async () => {
    const reply = await factory.openAgent('term-source', { agent: 'grok' }, true)
    expect(reply).toMatchObject({ ok: false, error: expect.stringContaining('claude|codex|gemini') })
    expect(pty.creates).toEqual([])
  })

  /**
   * Regression, from the field (2026-09-02): a `systemctl restart` of Server Edition came back with
   * `node-ownership.json` holding `{"v":1,"owners":{}}` and every `list` row reading
   * `opened-by-you=no`, even though the nodes and their tmux backends were all still there.
   *
   * The shutdown, not the boot, is what emptied it. `server/index.ts` close() runs
   * `canvasControl?.stop()` — which lands here — and only THEN `nodeOwnership.flush()`, the call
   * whose comment says it exists to "land the last grant". With a durable ledger wired in, a
   * `clear()` in `stop()` turns that flush into the write that revokes everything.
   *
   * `clear()` itself is fine and stays: it is the explicit "revoke every grant" primitive, proved
   * in node-ownership-store.test.ts. Shutdown is simply not a revocation.
   */
  it('stop() leaves a durable ledger intact, so the shutdown flush lands grants instead of erasing them', async () => {
    const ledgerFile = path.join(dataDir, 'node-ownership.json')
    const durable = createPersistentHeadlessNodeOwnership(ledgerFile)
    durable.record('term-owned', { sourceNodeId: 'term-source', projectId: 'project-1' })
    const shuttingDown = new TaskFixtureFactory({ ...factoryDeps, ownership: durable })

    // The Server shell's exact shutdown order.
    shuttingDown.stop()
    await durable.flush()

    // A fresh store over the same bytes IS the next boot.
    expect(createPersistentHeadlessNodeOwnership(ledgerFile).ownerOf('term-owned')).toMatchObject({
      sourceNodeId: 'term-source',
      projectId: 'project-1'
    })
  })

  describe('spawn defaults: role, generated names and the tray frame', () => {
    const idOf = (reply: { result?: unknown }): string => (reply.result as { id: string }).id
    const load = async (): Promise<CanvasNodeState[]> =>
      (await store.load({ sideline: false })).projects[0].nodes
    const nodeById = (nodes: CanvasNodeState[], id: string): CanvasNodeState =>
      nodes.find((node) => node.id === id)!

    it('marks a control-spawned node a worker and names it after its owner and what it runs', async () => {
      const reply = await factory.openAgent('term-source', { agent: 'claude', prompt: 'ship  it' }, true)
      const node = nodeById(await load(), idOf(reply))
      expect(node).toMatchObject({
        role: 'worker',
        title: 'Director · Claude Code',
        taskSummary: 'Opened by Director — ship it',
        titleAuto: true
      })
    })

    it('leaves the operator’s own nodes as primary — an untouched canvas keeps its shape', async () => {
      await factory.openAgent('term-source', { agent: 'claude' }, true)
      const nodes = await load()
      for (const id of ['term-source', 'term-upstream', 'term-owned']) {
        expect(nodeById(nodes, id).role).toBeUndefined()
        expect(nodeById(nodes, id).parentId).toBeUndefined()
      }
    })

    it('does not build a frame around a single worker', async () => {
      const id = idOf(await factory.openAgent('term-source', { agent: 'claude' }, true))
      const nodes = await load()
      expect(nodes.filter((node) => node.kind === 'group')).toEqual([])
      expect(nodeById(nodes, id).parentId).toBeUndefined()
    })

    it('preserves earlier worker geometry exactly across later provider opens', async () => {
      const first = idOf(await factory.openAgent('term-source', { agent: 'claude' }, true))
      const before = await load()
      await factory.openAgent('term-source', { agent: 'codex' }, true)
      await factory.openAgent('term-source', { agent: 'gemini' }, true)
      const nodes = await load()
      expect(nodes.filter(n => n.kind === 'group')).toEqual([])
      for (const held of before) expect(nodeById(nodes, held.id)).toEqual(held)
      expect(nodeById(nodes, first).parentId).toBeUndefined()
    })

    it('numbers the fan-out across separate commands, not per command', async () => {
      const first = idOf(await factory.openAgent('term-source', { agent: 'claude' }, true))
      const second = idOf(await factory.openAgent('term-source', { agent: 'claude' }, true))
      const nodes = await load()
      expect(nodeById(nodes, first).title).toBe('Director · Claude Code')
      expect(nodeById(nodes, second).title).toBe('Director · Claude Code 2')
    })

    it('leaves a multi-worker creation ungrouped', async () => {
      const reply = await factory.openAgent('term-source', { agent: 'claude', count: '2' }, true)
      const ids = (reply.result as { ids: string[] }).ids
      const nodes = await load()
      const frames = nodes.filter((node) => node.kind === 'group')
      expect(frames).toHaveLength(0)
      expect(ids.map((id) => nodeById(nodes, id).parentId)).toEqual([undefined, undefined])
    })

    it('preserves explicit existing frames without implicitly joining new workers', async () => {
      const workspace = await store.load({ sideline: false })
      const project = workspace.projects[0]
      project.nodes.unshift({
        id: 'group-existing',
        kind: 'group',
        position: { x: 0, y: 0 },
        size: { width: 900, height: 700 },
        title: 'Lane',
        color: '#0a84ff',
        group: null
      })
      project.nodes = project.nodes.map((node) =>
        node.id === 'term-source' ? { ...node, parentId: 'group-existing' } : node
      )
      await store.save(workspace)

      const id = idOf(await factory.openAgent('term-source', { agent: 'claude' }, true))
      const nodes = await load()
      expect(nodeById(nodes, id).parentId).toBeUndefined()
      expect(nodes.filter((node) => node.kind === 'group')).toHaveLength(1)
      expect(nodeById(nodes, 'term-source').parentId).toBe('group-existing')
    })

    it('never pulls a worker the operator has placed by hand into a new tray', async () => {
      const first = idOf(await factory.openAgent('term-source', { agent: 'claude' }, true))
      const workspace = await store.load({ sideline: false })
      workspace.projects[0].nodes = workspace.projects[0].nodes.map((node) =>
        node.id === first ? { ...node, manualPlacement: true } : node
      )
      await store.save(workspace)

      const second = idOf(await factory.openAgent('term-source', { agent: 'codex' }, true))
      const nodes = await load()
      expect(nodes.filter((node) => node.kind === 'group')).toEqual([])
      expect(nodeById(nodes, first).parentId).toBeUndefined()
      expect(nodeById(nodes, second).parentId).toBeUndefined()
    })

    it('never pulls a worker this caller does not own into a new tray', async () => {
      const first = idOf(await factory.openAgent('term-source', { agent: 'claude' }, true))
      ownership.forget(first)
      const second = idOf(await factory.openAgent('term-source', { agent: 'codex' }, true))
      const nodes = await load()
      expect(nodes.filter((node) => node.kind === 'group')).toEqual([])
      expect(nodeById(nodes, first).parentId).toBeUndefined()
      expect(nodeById(nodes, second).parentId).toBeUndefined()
    })


  })

})
