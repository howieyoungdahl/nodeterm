import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { AssistantCreationReceipts } from './assistant-creation-receipts'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  _resetForTest as resetAgentStatusMirrorForTests,
  recordAgentEvent
} from '../core/agent-status-mirror'
import { resetMessageFlow } from '../core/agents/agent-message-flow'
import { resetAgentMessageTraceForTests } from '../core/agents/agent-message-trace'
import { MANAGED_SCRIPT_REVISION } from '../core/agents/hooks/managed-script'
import {
  refreshCodexIdentityCaps,
  resetCodexIdentityCapsForTests
} from '../core/codex-identity-caps'
import {
  resetCodexThreadIdentityAuthSecret,
  setCodexThreadIdentityAuthSecret
} from '../core/codex-identity-proxy'
import {
  resetNodeTokenFilesForTests,
  writeNodeTokenFile
} from '../core/agents/node-token-files'
import {
  recordFreshSpawnOwner,
  resetPaneOwnershipForTests
} from '../core/agents/pane-ownership'
import { fakePlatform, type FakePlatform } from '../core/platform-fake'
import { initPlatform, resetPlatformForTests } from '../core/platform'
import type { PtyManager } from '../core/pty-manager'
import type { WorkspaceStore } from '../core/workspace-store'
import { IPC } from '../shared/ipc'
const managed = (creationId: string) => ({ 'task-id': 'explicit-fixture-task', 'creation-id': creationId,
  owner: 'Fixture assistant', workstream: 'test', 'functional-role': 'review', 'organization-project': 'p1' })
import { DEFAULT_SETTINGS, type Project, type Settings, type Workspace } from '../shared/types'
import { initServerCanvasControl, type ServerCanvasControl } from './canvas-control'
import { buildCompactCanvasControlInstructions, mergeCanvasControlBlock } from '../core/canvas-control-core'
import { buildCompactLinkedContextInstructions, mergeInstructionsBlock } from '../core/context-link-core'

describe('initServerCanvasControl', () => {
  let dataDir = ''
  let runtime: ServerCanvasControl | null = null
  let fake: FakePlatform

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodeterm-server-control-'))
    resetPlatformForTests()
    fake = fakePlatform({ userDataDir: dataDir })
    initPlatform(fake)
    resetPaneOwnershipForTests()
    resetMessageFlow()
    resetAgentMessageTraceForTests()
    resetAgentStatusMirrorForTests()
    resetNodeTokenFilesForTests()
    resetCodexIdentityCapsForTests()
    resetCodexThreadIdentityAuthSecret()
  })

  afterEach(() => {
    runtime?.stop()
    runtime = null
    resetPaneOwnershipForTests()
    resetAgentStatusMirrorForTests()
    resetNodeTokenFilesForTests()
    resetCodexIdentityCapsForTests()
    resetCodexThreadIdentityAuthSecret()
    resetPlatformForTests()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it('does not treat a plain terminal as an agent from a mirror entry older than six hours', async () => {
    // agentIdOf feeds sourceCanControl and source recovery. Mirror entries now live 7 days for the
    // badges; this authority input must keep the old 6 h horizon (W-0596 review round 3).
    const terminal = (id: string, agentId?: 'claude') => ({
      id, kind: 'terminal' as const, position: { x: 0, y: 0 }, size: { width: 640, height: 440 },
      title: id, color: '#d97757', group: null, ...(agentId ? { agentId } : {})
    })
    const workspace = {
      version: 2, activeProjectId: 'p1',
      projects: [{ id: 'p1', name: 'Project', color: '#0a84ff', viewport: { x: 0, y: 0, zoom: 1 },
        nodes: [terminal('source', 'claude'), terminal('plain-fresh'), terminal('plain-old')] }]
    } as unknown as Workspace
    const store = {
      load: vi.fn(async () => workspace), save: vi.fn(async () => undefined),
      persistedCanvases: () => [{ id: 'p1', nodes: workspace.projects[0].nodes }],
      capabilityProjectFor: () => ({})
    } as unknown as WorkspaceStore
    const pty = {
      createHeadless: vi.fn(async () => ({ sessionId: 'unused', fresh: true })),
      sendText: vi.fn(async () => true), destroySession: vi.fn(async () => undefined),
      paneOwner: vi.fn(async () => null), sendEnvelope: vi.fn(async () => true),
      hasLiveSession: () => true
    } as unknown as PtyManager
    const t0 = Date.now()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(t0 - 7 * 60 * 60_000)
      recordAgentEvent({ nodeId: 'plain-old', agentId: 'claude', kind: 'state', state: 'done' } as never)
      vi.setSystemTime(t0 - 60 * 60_000)
      recordAgentEvent({ nodeId: 'plain-fresh', agentId: 'claude', kind: 'state', state: 'done' } as never)
      vi.setSystemTime(t0)
      runtime = await initServerCanvasControl({
        workspaceStore: store, ptyManager: pty, settings: (): Settings => ({ ...DEFAULT_SETTINGS }),
        boardLog: { append: async () => false },
        cliCaps: async () => ({ version: null, autoPermissionMode: false, fullscreenTui: false,
          sessionIdFlag: false, remoteControlFlag: false }),
        codexSharedIdentity: async () => true,
        creationReceipts: new AssistantCreationReceipts(path.join(dataDir, 'creation-receipts')),
        installAgentIntegrations: false
      })
      const reply = await runtime.handler({ verb: 'list', nodeId: 'source', args: {}, verified: true })
      expect(reply).toMatchObject({ ok: true })
      const lines = String((reply as { message?: string }).message).split('\n')
      expect(lines.find((l) => l.startsWith('plain-fresh '))).toContain('agent=claude')
      expect(lines.find((l) => l.startsWith('plain-old '))).toContain('agent=-')
    } finally {
      vi.useRealTimers()
    }
  })

  it('gates installs/messaging and consumes the boot-populated Server Codex capability', async () => {
    const workspace: Workspace = {
      version: 2,
      activeProjectId: 'p1',
      projects: [
        {
          id: 'p1',
          name: 'Project',
          color: '#0a84ff',
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [
            {
              id: 'source',
              kind: 'terminal',
              position: { x: 0, y: 0 },
              size: { width: 640, height: 440 },
              title: 'Source',
              color: '#d97757',
              group: null,
              agentId: 'claude'
            },
            {
              id: 'target',
              kind: 'terminal',
              position: { x: 700, y: 0 },
              size: { width: 640, height: 440 },
              title: 'Target',
              color: '#10a37f',
              group: null,
              agentId: 'codex'
            }
          ]
        }
      ]
    }
    const store = {
      load: vi.fn(async () => workspace),
      save: vi.fn(async () => undefined),
      persistedCanvases: () => [{ id: 'p1', nodes: workspace.projects[0].nodes }],
      // No strict true flag and no machine-local `kept` ack: capability is off by default.
      capabilityProjectFor: () => ({})
    } as unknown as WorkspaceStore
    const paneOwner = vi.fn(async () => null)
    const sendEnvelope = vi.fn(async () => true)
    const sendText = vi.fn(async (_nodeId: string, _text: string) => true)
    const pty = {
      createHeadless: vi.fn(async () => ({ sessionId: 'unused', fresh: true })),
      sendText,
      destroySession: vi.fn(async () => undefined),
      paneOwner,
      sendEnvelope,
      hasLiveSession: () => true
    } as unknown as PtyManager
    const settings = (): Settings => ({ ...DEFAULT_SETTINGS })

    runtime = await initServerCanvasControl({
      workspaceStore: store,
      ptyManager: pty,
      settings,
      boardLog: { append: async () => false },
      cliCaps: async () => ({
        version: null,
        autoPermissionMode: false,
        fullscreenTui: false,
        sessionIdFlag: false,
        remoteControlFlag: false
      }),
      codexSharedIdentity: async () => true,
      creationReceipts: new AssistantCreationReceipts(path.join(dataDir, 'creation-receipts')),
      installAgentIntegrations: false
    })

    const shim = path.join(dataDir, 'canvas-control', 'nodeterm.sh')
    const shimBody = fs.readFileSync(shim, 'utf8')
    expect(shimBody).toContain('NODETERM_CANVAS_CONTROL')
    expect(shimBody).toContain('CODEX_THREAD_ID')
    expect(shimBody).toContain(path.join(dataDir, 'codex-thread-nodes'))
    expect(fs.statSync(shim).mode & 0o111).not.toBe(0)
    const accountDir = path.join(dataDir, 'test-account')
    runtime.installSkillInto(accountDir)
    const installedSkill = fs.readFileSync(
      path.join(accountDir, 'skills', 'manage-nodeterm-canvas', 'SKILL.md'),
      'utf8'
    )
    expect(installedSkill).toContain(shim)
    expect(installedSkill).toContain('/opsapi/*')
    expect(installedSkill).toContain('lanes tooling')
    expect(Buffer.byteLength(installedSkill, 'utf8')).toBeLessThanOrEqual(2500)

    const opened = await runtime.handler({
      verb: 'open-agent',
      nodeId: 'source',
      args: { agent: 'codex', prompt: 'identity proof', ...managed('identity-proof-creation') },
      verified: true
    })
    expect(opened).toMatchObject({ ok: true })
    const openedId = (opened.result as { id: string }).id
    expect(sendText.mock.calls.at(-1)?.[1]).toBe(
      "nodeterm-codex 'identity proof' --ask-for-approval on-request"
    )

    const unowned = await runtime.handler({
      verb: 'send',
      nodeId: 'source',
      args: { node: 'target', text: 'must not land' },
      verified: true
    })
    expect(unowned).toMatchObject({
      ok: false,
      error: expect.stringContaining('caller-not-owner')
    })
    expect(paneOwner).not.toHaveBeenCalled()

    // Prove pane ownership for the caller's own spawn so the next gate reached is specifically the
    // per-project capability switch.
    recordFreshSpawnOwner(openedId, 'p1')
    const reply = await runtime.handler({
      verb: 'send',
      nodeId: 'source',
      args: { node: openedId, text: 'hello' },
      verified: true
    })
    expect(reply).toMatchObject({
      ok: false,
      error: expect.stringContaining('notPermitted (switch-off)')
    })
    expect(paneOwner).not.toHaveBeenCalled()
    expect(sendEnvelope).not.toHaveBeenCalled()

    // Production Server refreshes this shared capability after arming its identity secret. Drive
    // that same core answer, then use the default (non-injected) canvas-control dependency. The
    // bounded factory await must both avoid the old wedge and retain the managed launcher.
    runtime.stop()
    setCodexThreadIdentityAuthSecret(randomBytes(32))
    await refreshCodexIdentityCaps(async () => true, async () => true)
    runtime = await initServerCanvasControl({
      workspaceStore: store,
      ptyManager: pty,
      settings,
      boardLog: { append: async () => false },
      cliCaps: async () => ({
        version: null,
        autoPermissionMode: false,
        fullscreenTui: false,
        sessionIdFlag: false,
        remoteControlFlag: false
      }),
      creationReceipts: new AssistantCreationReceipts(path.join(dataDir, 'creation-receipts')),
      installAgentIntegrations: false
    })
    sendText.mockClear()
    const deadline = Symbol('Server Codex capability did not settle')
    const managedOpen = runtime.handler({
      verb: 'open-agent',
      nodeId: 'source',
      args: { agent: 'codex', prompt: 'must not wedge', ...managed('not-wedged-creation') },
      verified: true
    })
    const managedReply = await Promise.race([
      managedOpen,
      new Promise<typeof deadline>((resolve) => setTimeout(() => resolve(deadline), 1_000))
    ])
    expect(managedReply).not.toBe(deadline)
    expect(managedReply).toMatchObject({ ok: true })
    expect(sendText.mock.calls.at(-1)?.[1]).toBe(
      "nodeterm-codex 'must not wedge' --ask-for-approval on-request"
    )
  })

  it('wires permitted delivery through paste-settle-submit on the first fresh pane message', async () => {
    const workspace: Workspace = {
      version: 2,
      activeProjectId: 'p1',
      projects: [
        {
          id: 'p1',
          name: 'Project',
          color: '#0a84ff',
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [
            {
              id: 'source',
              kind: 'terminal',
              position: { x: 0, y: 0 },
              size: { width: 640, height: 440 },
              title: 'Source',
              color: '#d97757',
              group: null,
              agentId: 'claude'
            },
            {
              id: 'target',
              kind: 'terminal',
              position: { x: 700, y: 0 },
              size: { width: 640, height: 440 },
              title: 'Target',
              color: '#d97757',
              group: null,
              agentId: 'claude'
            }
          ]
        }
      ]
    }
    const store = {
      load: vi.fn(async () => workspace),
      save: vi.fn(async () => undefined),
      persistedCanvases: () => [{ id: 'p1', nodes: workspace.projects[0].nodes }],
      capabilityProjectFor: () => ({
        agentMessaging: true,
        capabilityAck: { agentMessaging: 'kept' }
      })
    } as unknown as WorkspaceStore
    const writes: Array<{ text: string; enter: boolean | undefined }> = []
    let pasted = ''
    let submitted = false
    const legacySendEnvelope = vi.fn(async () => true)
    const pty = {
      createHeadless: vi.fn(async () => ({ sessionId: 'unused', fresh: true })),
      captureSession: vi.fn(async () =>
        submitted
          ? 'Claude working'
          : pasted ? `Claude composer\n${pasted.split('\n').at(-1)}` : 'Claude composer'),
      sendText: vi.fn(async (nodeId: string, text: string, opts?: { enter?: boolean }) => {
        writes.push({ text, enter: opts?.enter })
        if (text) pasted = text
        else {
          submitted = true
          queueMicrotask(() => runtime?.onAgentEvent({
            nodeId,
            agentId: 'claude',
            kind: 'state',
            state: 'working',
            newTurn: true,
            verified: true,
            clientRevision: MANAGED_SCRIPT_REVISION
          } as never))
        }
        return true
      }),
      destroySession: vi.fn(async () => undefined),
      paneOwner: vi.fn(async () => ({
        tty: '/dev/pts/9',
        panePid: 100,
        paneId: '%1',
        command: 'claude',
        argv: ['claude'],
        pids: [200]
      })),
      sendEnvelope: legacySendEnvelope,
      // The renderer has detached, but tmux and the agent still exist.
      hasLiveSession: () => false,
      sessionPresence: vi.fn(async () => 'alive' as const)
    } as unknown as PtyManager

    runtime = await initServerCanvasControl({
      workspaceStore: store,
      ptyManager: pty,
      settings: () => ({ ...DEFAULT_SETTINGS }),
      boardLog: { append: async () => false },
      creationReceipts: new AssistantCreationReceipts(path.join(dataDir, 'creation-receipts')),
      installAgentIntegrations: false
    })

    const opened = await runtime.handler({
      verb: 'open-agent',
      nodeId: 'source',
      args: { agent: 'claude', prompt: 'owned target', ...managed('owned-target-creation') },
      verified: true
    })
    expect(opened).toMatchObject({ ok: true })
    const targetId = (opened.result as { id: string }).id
    writes.length = 0
    pasted = ''
    submitted = false
    recordFreshSpawnOwner(targetId, 'p1')
    expect(writeNodeTokenFile(targetId, 'token')).toBe(true)
    recordAgentEvent({
      nodeId: targetId,
      agentId: 'claude',
      kind: 'state',
      state: 'done',
      verified: true,
      clientRevision: MANAGED_SCRIPT_REVISION
    } as never)

    const reply = await runtime.handler({
      verb: 'send',
      nodeId: 'source',
      args: { node: targetId, text: 'hello' },
      verified: true
    })
    expect(reply).toMatchObject({ ok: true, message: expect.stringContaining('delivered') })
    expect(writes).toHaveLength(2)
    expect(writes[0]).toMatchObject({ enter: false })
    expect(writes[1]).toEqual({ text: '', enter: true })
    expect(legacySendEnvelope).not.toHaveBeenCalled()
  })

  it('publishes its own writes on server-change, never on the outside-edit channel', async () => {
    // The defect this pins: `open-agent` appends a `ctrl-…` rope to `project.ropes`, and while
    // that rode `workspace:external-change` the renderer ran it through `decideExternalChange`,
    // which reads a changed `ropes` array as a CONFLICT whenever the canvas is dirty. The bar it
    // raised suspends autosave, so a burst of spawns latched it on, and "Keep my version" then
    // wrote the browser's edges over the ropes this factory had just persisted.
    const workspace: Workspace = {
      version: 2,
      activeProjectId: 'p1',
      projects: [
        {
          id: 'p1',
          name: 'Project',
          color: '#0a84ff',
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [
            {
              id: 'source',
              kind: 'terminal',
              position: { x: 0, y: 0 },
              size: { width: 640, height: 440 },
              title: 'Source',
              color: '#d97757',
              group: null,
              agentId: 'claude'
            }
          ]
        }
      ]
    }
    const store = {
      load: vi.fn(async () => workspace),
      save: vi.fn(async () => undefined),
      persistedCanvases: () => [{ id: 'p1', nodes: workspace.projects[0].nodes }],
      capabilityProjectFor: () => ({ agentMessaging: false, capabilityAck: {} })
    } as unknown as WorkspaceStore
    const pty = {
      createHeadless: vi.fn(async () => ({ sessionId: 'unused', fresh: true })),
      sendText: vi.fn(async () => true),
      destroySession: vi.fn(async () => undefined),
      paneOwner: vi.fn(async () => null),
      sendEnvelope: vi.fn(async () => true),
      hasLiveSession: () => true
    } as unknown as PtyManager

    runtime = await initServerCanvasControl({
      workspaceStore: store,
      ptyManager: pty,
      settings: () => ({ ...DEFAULT_SETTINGS }),
      boardLog: { append: async () => false },
      creationReceipts: new AssistantCreationReceipts(path.join(dataDir, 'creation-receipts')),
      installAgentIntegrations: false
    })
    fake.sent.length = 0

    const opened = await runtime.handler({
      verb: 'open-agent',
      nodeId: 'source',
      args: { agent: 'claude', prompt: 'spawn me', ...managed('server-publication-creation') },
      verified: true
    })
    expect(opened).toMatchObject({ ok: true })
    const openedId = (opened.result as { id: string }).id

    const server = fake.sent.filter((e) => e.channel === IPC.workspaceServerChange)
    expect(server.length).toBeGreaterThan(0)
    const published = server.at(-1)!.args[0] as Project
    expect(published.id).toBe('p1')
    expect(published.nodes.map((n) => n.id)).toContain(openedId)
    // The one that must NOT happen: nothing this factory writes is an "another device" edit.
    expect(fake.sent.filter((e) => e.channel === IPC.workspaceExternalChange)).toEqual([])
  })

  it('keeps Server Edition compact instructions <= 2.5 KB total and replaces prior bloated blocks', () => {
    const legacy = [
      '<!-- nodeterm:get-linked-context:start -->',
      'x'.repeat(2000),
      '<!-- nodeterm:get-linked-context:end -->',
      '',
      '<!-- nodeterm:manage-canvas:start -->',
      'y'.repeat(21000),
      '<!-- nodeterm:manage-canvas:end -->'
    ].join('\n')
    const afterLink = mergeInstructionsBlock(
      legacy,
      buildCompactLinkedContextInstructions('/home/user/.nodeterm-server/context-links/context.sh')
    )
    const afterBoth = mergeCanvasControlBlock(
      afterLink,
      buildCompactCanvasControlInstructions('/home/user/.nodeterm-server/canvas-control/nodeterm.sh')
    )
    expect(Buffer.byteLength(afterBoth, 'utf8')).toBeLessThanOrEqual(2500)
    expect(afterBoth).toContain('managed launcher')
    expect(afterBoth).toContain('canvas ls|term|claude|codex|agy|director|prod')
    expect(afterBoth).toContain('lanes tooling')
    expect(afterBoth).toContain('--flag=value')
    expect(afterBoth).toContain('help')
    expect(afterBoth).not.toContain('xxxx')
    expect(afterBoth).not.toContain('yyyy')
  })

  it('deduplicates repeated manage-canvas marker blocks on merge', () => {
    const duplicated = [
      '# Header',
      '<!-- nodeterm:manage-canvas:start -->',
      'FIRST',
      '<!-- nodeterm:manage-canvas:end -->',
      '<!-- nodeterm:manage-canvas:start -->',
      'SECOND',
      '<!-- nodeterm:manage-canvas:end -->'
    ].join('\n')
    const out = mergeCanvasControlBlock(duplicated, 'CLEAN')
    expect(out.match(/nodeterm:manage-canvas:start/g)).toHaveLength(1)
    expect(out).toContain('CLEAN')
    expect(out).not.toContain('SECOND')
    expect(out).toContain('# Header')
  })
})
