import type { AssistantCreationReceipts } from './assistant-creation-receipts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createDeliveryQueue,
  deliverFromControl,
  messagingEnabledVia,
  onMessagingAgentEvent,
  runOperatorDelivery,
  type AgentMessagingDeps
} from '../core/agents/agent-messaging'
import { sendOperatorMessage as sendOperatorMessageCore, type OperatorDeliveryInput } from '../core/agents/operator-messaging'
import { paneOwnerProject } from '../core/agents/pane-ownership'
import {
  freshMirrorEntry,
  mirrorEntry,
  nodeState
} from '../core/agent-status-mirror'
import type { BoardLogHandlers } from '../core/board-log-handlers'
import {
  buildControlShimScript,
  buildCompactCanvasControlInstructions,
  buildCompactCanvasSkillBody,
  mergeCanvasControlBlock
} from '../core/canvas-control-core'
import { codexIdentityCaps } from '../core/codex-identity-caps'
import { codexThreadIdentityRoot } from '../core/codex-identity-proxy'
import { claudeCliCaps, type ClaudeCliCaps } from '../core/claude-cli'
import { installHooksIntoLocalAccounts } from '../core/claude-accounts-service'
import { platform } from '../core/platform'
import type { PtyManager } from '../core/pty-manager'
import type { WorkspaceStore } from '../core/workspace-store'
import type { NormalizedAgentEvent } from '../shared/agents/normalize'
import { IPC } from '../shared/ipc'
import type { Project, Settings, Workspace } from '../shared/types'
import type { AgentMessageOutcome } from '../core/agents/agent-message-decide'
import {
  createServerEditionControlHandler,
  type ServerEditionControlActions
} from './control-unsupported'
import {
  HeadlessNodeFactory,
  type HeadlessNodeOwnership
} from './headless-node-factory'
import { sendSettledEnvelope } from './settled-envelope'
import { SpawnHandlerState } from './spawn-handler-state'
import type { WorkspaceMutationQueue } from './workspace-mutation-queue'

export interface ServerCanvasControlDeps {
  workspaceStore: WorkspaceStore
  ptyManager: PtyManager
  settings(): Settings
  boardLog: BoardLogHandlers
  cliCaps?: () => Promise<ClaudeCliCaps>
  /** Test seam for the boot-populated shared Codex capability answer. */
  codexSharedIdentity?: () => Promise<boolean>
  /** Shared with the operator inventory so creator provenance has one process-local source. */
  creationReceipts?: AssistantCreationReceipts
  ownership?: HeadlessNodeOwnership
  /** Shared with `/opsapi/health`; snapshotting it never waits on the handler. */
  spawnHandlerState?: SpawnHandlerState
  /** Shared with `/opsapi` so every Server-owned workspace transaction is serialized. */
  mutationQueue?: WorkspaceMutationQueue
  /** The server's installHooks gate. False keeps every real agent config directory untouched. */
  installAgentIntegrations?: boolean
}

export interface ServerCanvasControl {
  handler: ReturnType<typeof createServerEditionControlHandler>
  onHookRegistration(agentId: string, nodeId: string, verified: boolean): void
  onAgentEvent(event: NormalizedAgentEvent): void
  deliveryQueueDepths(): Record<string, number>
  sendOperatorMessage(input: OperatorDeliveryInput): Promise<AgentMessageOutcome>
  forgetNodes(nodeIds: readonly string[]): void
  installSkillInto(configDir: string): void
  stop(): void
}

function canvasControlDir(): string {
  return path.join(platform().userDataDir, 'canvas-control')
}

function shimPath(): string {
  return path.join(canvasControlDir(), 'nodeterm.sh')
}

function skillPathIn(configDir: string): string {
  return path.join(configDir, 'skills', 'manage-nodeterm-canvas', 'SKILL.md')
}

function writeShim(): void {
  const dir = canvasControlDir()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(shimPath(), buildControlShimScript(codexThreadIdentityRoot()), 'utf8')
  try {
    fs.chmodSync(shimPath(), 0o755)
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
  // Same upgrade sweep as desktop: the POSIX shim replaced this Electron-as-Node script.
  try {
    fs.rmSync(path.join(dir, 'canvas-control-cli.mjs'), { force: true })
  } catch {
    /* best effort */
  }
}

function installInstructions(file: string, body: string): void {
  try {
    let existing = ''
    try {
      existing = fs.readFileSync(file, 'utf8')
    } catch {
      /* first install */
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, mergeCanvasControlBlock(existing, body), 'utf8')
  } catch (error) {
    console.warn('[server-canvas-control] instruction install failed', file, error)
  }
}

/**
 * Boot the Server Edition canvas runtime and install its discovery surface.
 *
 * The shim itself always lives under the configured server dataDir, never under a hard-coded
 * `~/.nodeterm-server`. Writes to real Claude/Codex/Gemini homes are separately controlled by the
 * existing `installHooks` gate, exactly like `initServerContextLink`.
 */
export async function initServerCanvasControl(
  deps: ServerCanvasControlDeps
): Promise<ServerCanvasControl> {
  try {
    writeShim()
  } catch (error) {
    // The HTTP runtime remains useful even if discovery files cannot be written; fail open and loud.
    console.warn('[server-canvas-control] shim install failed', error)
  }

  const skillBody = buildCompactCanvasSkillBody(shimPath())
  const instructions = buildCompactCanvasControlInstructions(shimPath())
  const installSkillInto = (configDir: string): void => {
    const file = skillPathIn(configDir)
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, skillBody, 'utf8')
    } catch (error) {
      console.warn('[server-canvas-control] skill install failed', file, error)
    }
  }

  if (deps.installAgentIntegrations !== false) {
    installSkillInto(path.join(os.homedir(), '.claude'))
    installInstructions(path.join(os.homedir(), '.codex', 'AGENTS.md'), instructions)
    installInstructions(path.join(os.homedir(), '.gemini', 'GEMINI.md'), instructions)
    // Managed accounts resolve skills relative to their own CLAUDE_CONFIG_DIR.
    installHooksIntoLocalAccounts(deps.settings().claudeAccounts ?? [], installSkillInto)
  }

  const factory = new HeadlessNodeFactory({
    workspaceStore: deps.workspaceStore,
    ptyManager: deps.ptyManager,
    settings: deps.settings,
    cliCaps: deps.cliCaps ?? claudeCliCaps,
    // Server boot populates this answer after arming the identity secret and start/bind handlers.
    // HeadlessNodeFactory bounds the await, so a failed boot refresh degrades only this launch to
    // bare Codex and cannot wedge the serialized workspace mutation path.
    codexSharedIdentity:
      deps.codexSharedIdentity ?? (() => codexIdentityCaps().then((caps) => caps.shared)),
    stateOf: nodeState,
    // Like stateOf for done, inventory reports idle without a pane check.
    idleOf: (nodeId) => mirrorEntry(nodeId)?.idleSince !== undefined,
    // Authority input (sourceCanControl, source recovery): keep the old 6 h horizon so a plain
    // terminal that last ran an agent days ago is not still treated as one after a restart.
    agentIdOf: (nodeId) => freshMirrorEntry(nodeId)?.agentId,
    sessionTitleOf: (nodeId) => mirrorEntry(nodeId)?.name,
    paneProjectOf: paneOwnerProject,
    creationReceipts: deps.creationReceipts,
    ownership: deps.ownership,
    spawnHandlerState: deps.spawnHandlerState,
    mutationQueue: deps.mutationQueue,
    // NOT `workspaceExternalChange`. That channel means "somebody else wrote this file" and the
    // renderer answers it with `decideExternalChange`, which compares the whole project shell —
    // and `ropes` is part of it, so every headless spawn (one appended `ctrl-…` rope) read as a
    // conflict while the canvas was dirty, which it almost always is mid-burst. The bar that came
    // up suspends autosave, so it latched on, and "Keep my version" then wrote the browser's edge
    // state over the ropes this factory had just persisted. These writes are OURS; the renderer
    // merges them (renderer/lib/serverChange.ts) and is never asked to choose.
    publishProject: (project: Project) => platform().broadcast(IPC.workspaceServerChange, project)
  })

  const observeClientWorkspace = (workspace: Workspace, source: { senderId: number; accepted: boolean }) => factory.observeClientWorkspace(workspace, source)
  deps.workspaceStore.onClientSaveSnapshot = observeClientWorkspace

  const messaging: AgentMessagingDeps = {
    paneOwner: (nodeId) => deps.ptyManager.paneOwner(nodeId),
    // Server delivery has no renderer/xterm echo stream. Capture the headless pane instead and
    // separate paste from Enter so a fresh TUI cannot swallow the first submit keystroke.
    sendEnvelope: (nodeId, envelope, options) =>
      sendSettledEnvelope({
        captureSession: (id) => deps.ptyManager.captureSession(id),
        captureStyledSession: (id) => deps.ptyManager.captureSession(id, false, true),
        sendText: (id, text, sendOptions) => deps.ptyManager.sendText(id, text, sendOptions)
      }, nodeId, envelope, options ? {
        rejectPrefilledComposer: true,
        beforeAction: options.beforeAction,
        onAccepted: options.onAccepted
      } : {}),
    hasLiveSession: (nodeId) => deps.ptyManager.hasLiveSession(nodeId),
    sessionPresence: (nodeId) => deps.ptyManager.sessionPresence(nodeId),
    mirrorEntry,
    projects: () => deps.workspaceStore.persistedCanvases(),
    isRemoteNode: () => false,
    messagingEnabled: messagingEnabledVia((projectId) =>
      deps.workspaceStore.capabilityProjectFor(projectId)),
    paneOwnerProject,
    callerOwnsTarget: (sourceNodeId, targetNodeId) =>
      factory.ownsSpawn(sourceNodeId, targetNodeId),
    customAgents: () => deps.settings().customAgents,
    appendBoardLog: (projectId, entry) => deps.boardLog.append(projectId, entry),
    operatorDeliver: (req, beforeSend) => runOperatorDelivery(req, messaging, beforeSend, req.operator?.onAccepted)
  }
  const queue = createDeliveryQueue(messaging)
  messaging.queue = queue

  const actions: ServerEditionControlActions = {
    // Read-only pair: no `verified` argument because they write nothing — the handler's shared
    // identity gate still runs ahead of them, so an unverified caller never reaches here.
    list: (sourceNodeId, args) => factory.list(sourceNodeId, args),
    board: (sourceNodeId, args) => factory.board(sourceNodeId, args),
    assign: (sourceNodeId, args, verified) => factory.assign(sourceNodeId, args, verified),
    openProject: (sourceNodeId, args, verified) =>
      factory.openProject(sourceNodeId, args, verified),
    openTerminal: (sourceNodeId, args, verified) =>
      factory.openTerminal(sourceNodeId, args, verified),
    openAgent: (sourceNodeId, args, verified) => factory.openAgent(sourceNodeId, args, verified),
    close: (sourceNodeId, args, verified) => factory.close(sourceNodeId, args, verified),
    link: (sourceNodeId, args, verified) => factory.link(sourceNodeId, args, verified),
    group: (sourceNodeId, args, verified) => factory.group(sourceNodeId, args, verified),
    ungroup: (sourceNodeId, args, verified) => factory.ungroup(sourceNodeId, args, verified),
    move: (sourceNodeId, args, verified) => factory.move(sourceNodeId, args, verified),
    arrange: (sourceNodeId, args, verified) => factory.arrange(sourceNodeId, args, verified),
    align: (sourceNodeId, args, verified) => factory.align(sourceNodeId, args, verified),
    rename: (sourceNodeId, args) => factory.rename(sourceNodeId, args),
    resize: (sourceNodeId, args, verified) => factory.resize(sourceNodeId, args, verified),
    color: (sourceNodeId, args) => factory.color(sourceNodeId, args),
    sticky: (sourceNodeId, args, verified) => factory.sticky(sourceNodeId, args, verified),
    // `runDelivery` applies caller→target creator proof before any pane probe or write, and
    // re-applies it when a queued delivery flushes.
    deliver: async (input) => (await deliverFromControl(input, messaging)).reply
  }

  // Boot deliberately performs no canvas/session adoption, and durable creator proof does not
  // change that: the ledger says who may act on a node, never that something should run unasked.
  // An owner request or a browser view is still the only cold-spawn authority.
  await factory.start()

  return {
    handler: createServerEditionControlHandler(actions),
    onHookRegistration: (agentId, nodeId, verified) => {
      void factory.onHookRegistration(agentId, nodeId, verified)
    },
    onAgentEvent: (event) => {
      onMessagingAgentEvent(event, queue)
      factory.onAgentEvent(event)
    },
    deliveryQueueDepths: () => queue.depths(),
    sendOperatorMessage: (input) => sendOperatorMessageCore(input, {
      queue,
      deliver: (operatorInput, beforeSend) => runOperatorDelivery({
        sourcePrincipal: 'operator',
        sourceTitle: `Operator ${operatorInput.callerId}`,
        targetNodeId: operatorInput.target.nodeId,
        body: operatorInput.text,
        operator: {
          target: operatorInput.target,
          callerId: operatorInput.callerId,
          messageId: operatorInput.messageId,
          authorize: operatorInput.authorize,
          onOutcome: operatorInput.onOutcome,
          onAccepted: operatorInput.onAccepted
        }
      }, messaging, beforeSend, operatorInput.onAccepted),
      isCurrent: async (target) => {
        const project = deps.workspaceStore.persistedCanvases().find((p) => p.id === target.projectId)
        return !!project?.nodes.some((node) => node.id === target.nodeId) &&
          await deps.ptyManager.sessionPresence(target.nodeId) === 'alive'
      }
    }),
    forgetNodes: (nodeIds) => factory.forgetNodes(nodeIds),
    installSkillInto,
    stop: () => {
      if (deps.workspaceStore.onClientSaveSnapshot === observeClientWorkspace) deps.workspaceStore.onClientSaveSnapshot = undefined
      factory.stop()
      queue.resetForTests()
    }
  }
}
