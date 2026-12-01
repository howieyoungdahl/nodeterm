import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hookServer } from '../../src/core/agents/hook-server'
import { nodeAuthToken } from '../../src/core/agents/node-auth-token'
import { sessionName, TMUX_SOCKET } from '../../src/core/tmux-naming'
import { privateTmuxSocketReason } from '../../src/core/tmux-test-socket'
import { startServer } from '../../src/server/index'
import type { ServerControlReply } from '../../src/server/headless-node-factory'
import type { CanvasNodeState, Workspace } from '../../src/shared/types'

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

function killOwnedBackend(nodeId: string): void {
  try {
    execFileSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'kill-session', '-t', `=${sessionName(nodeId)}`],
      { stdio: 'ignore' }
    )
  } catch {
    // Never existed or already exited.
  }
}


// This suite spawns and/or kills sessions on the resolved TMUX_SOCKET. On the machine hosting a
// live nodeterm canvas that IS the live server's socket, so it skips unless the process was given
// a private one (NODETERM_TMUX_SOCKET). See src/core/tmux-test-socket.ts.
const socketRefusal = privateTmuxSocketReason()
if (socketRefusal) console.warn(`[skip] ${import.meta.url.split('/').pop()}: ${socketRefusal}`)
const canDriveTmux = hasTmux && !socketRefusal

describe.skipIf(!canDriveTmux)('disposable Server canvas-creation liveness', () => {
  let dataDir = ''
  let projectDir = ''
  let serverPort: number
  let close: (() => Promise<void>) | undefined
  const createdIds = new Set<string>()

  const savedNodes = (): CanvasNodeState[] => {
    const project = JSON.parse(fs.readFileSync(path.join(projectDir, '.nodeterm', 'project.json'), 'utf8'))
    return project.nodes
  }

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-server-spawn-live-'))
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-server-spawn-project-'))
    const workspace: Workspace = {
      version: 2,
      activeProjectId: 'spawn-project',
      projects: [
        {
          id: 'spawn-project',
          name: 'Disposable spawn liveness',
          color: '#0a84ff',
          cwd: projectDir,
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [
            {
              id: 'source',
              kind: 'terminal',
              position: { x: 0, y: 0 },
              size: { width: 640, height: 440 },
              title: 'Disposable source',
              color: '#d97757',
              group: null,
              agentId: 'claude'
            }
          ],
          bridges: [],
          ropes: []
        }
      ]
    }
    fs.writeFileSync(path.join(dataDir, 'workspace.json'), JSON.stringify(workspace), 'utf8')
    // Exercise open-agent --agent codex without starting a provider process or making a network
    // session. The factory still traverses the exact Server Codex-capability path; only the final
    // pane command is replaced with a short-lived local printf.
    fs.writeFileSync(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({ agentLaunchCommands: { codex: 'printf disposable-codex', claude: 'printf disposable-claude' } }),
      'utf8'
    )

    const server = await startServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      rendererDir: path.join(dataDir, 'no-renderer'),
      insecureHttp: false,
      passwordSeed: 'disposable-spawn-liveness-password',
      installHooks: false,
      canvasControl: true,
      headless: false
    })
    close = server.close
    serverPort = server.port
  }, 30_000)

  afterAll(async () => {
    await close?.()
    try {
      for (const node of savedNodes()) {
        if (node.id !== 'source') createdIds.add(node.id)
      }
    } catch {
      // The assertions already carry the useful failure; cleanup remains best effort.
    }
    // Exact, test-minted targets only. Never kill or restart a tmux/server-wide resource.
    for (const nodeId of createdIds) killOwnedBackend(nodeId)
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(projectDir, { recursive: true, force: true })
  })

  async function control(
    verb: string,
    args: Record<string, string>
  ): Promise<{ status: number; reply: ServerControlReply }> {
    const secret = hookServer.nodeAuthSecretOrNull()
    expect(secret).not.toBeNull()
    const nodeToken = nodeAuthToken(secret as Buffer, 'source')
    const body = new URLSearchParams({ nodeId: 'source' })
    const metadata = verb.startsWith('open-') ? { 'task-id': 'explicit-liveness-task',
      'creation-id': 'liveness-creation-' + verb, owner: 'Disposable assistant', workstream: 'test',
      'functional-role': 'review', 'organization-project': 'spawn-project' } : {}
    for (const [key, value] of Object.entries({ ...args, ...metadata })) body.set(`arg.${key}`, value)
    const response = await fetch(`http://127.0.0.1:${hookServer.getPort()}/control/${verb}`, {
      method: 'POST',
      headers: {
        'X-Nodeterm-Hook-Token': hookServer.getToken(),
        'X-Nodeterm-Node-Token': nodeToken,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json'
      },
      body,
      signal: AbortSignal.timeout(5_000)
    })
    const raw = await response.text()
    return { status: response.status, reply: JSON.parse(raw) as ServerControlReply }
  }

  async function operatorSource() {
    const key = 'agent-open-source-creation'
    const response = await fetch(`http://127.0.0.1:${serverPort}/opsapi/nodes`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fs.readFileSync(path.join(dataDir, 'ops-token'), 'utf8').trim()}`,
        'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: 'spawn-project', idempotencyKey: key, title: 'Fresh source card',
        organization: { projectId: 'spawn-project', owner: 'Lane director', workstream: 'agent-open', functionalRole: 'director' },
        creation: { version: 1, taskId: 'fixture-agent-open', creationId: key, declaredOwner: 'Lane director' }
      })
    })
    const { id } = await response.json() as { id: string }
    expect(response.ok).toBe(true)
    createdIds.add(id)
    await checkIn(id)
    return id
  }

  async function checkIn(nodeId: string) {
    const response = await fetch(`http://127.0.0.1:${hookServer.getPort()}/hook/claude`, {
      method: 'POST',
      headers: { 'X-Nodeterm-Hook-Token': hookServer.getToken(),
        'X-Nodeterm-Node-Token': nodeAuthToken(hookServer.nodeAuthSecretOrNull()!, nodeId),
        'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ nodeId, payload: JSON.stringify({ hook_event_name: 'Stop',
        session_id: randomUUID(), is_interrupt: false }) })
    })
    expect(response.status).toBe(204)
  }

  function shim(nodeId: string, ...args: string[]) {
    // Real generated shim, real endpoint and the token file minted for the fresh source pane.
    return new Promise<{ code: number; output: string }>((resolve, reject) => {
      execFile('sh', [path.join(dataDir, 'canvas-control', 'nodeterm.sh'), ...args], {
        env: { PATH: process.env.PATH, HOME: dataDir, ...hookServer.buildPtyEnv(nodeId, 'claude') },
        timeout: 6_000
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error)
        else resolve({ code: (error?.code as number | undefined) ?? 0, output: (stdout + stderr).trim() })
      })
    })
  }

  it('opens Codex and a plain terminal through the documented shim with the caller’s declared task', async () => {
    const source = await operatorSource()
    const codex = await shim(source, 'open-agent', '--agent', 'codex', '--model', 'gpt-6.2-sol', '--cwd', projectDir)
    const terminal = await shim(source, 'open-terminal', '--cwd', projectDir, '--cmd', 'printf disposable-terminal')
    expect([codex, terminal]).toEqual([
      { code: 0, output: expect.stringMatching(/opened.*term-/i) },
      { code: 0, output: expect.stringMatching(/opened.*term-/i) }
    ])
    const nodes = savedNodes()
    const children = [codex, terminal].map(({ output }) => nodes.find(
      (node) => node.id.startsWith('term-') && output.includes(node.id)
    )!)
    for (const child of children) {
      expect(child).toMatchObject({
        assistantCreation: { taskId: 'fixture-agent-open', declaredOwner: 'Lane director' },
        organization: { metadata: { owner: 'Lane director', projectId: 'spawn-project', workstream: 'agent-open', functionalRole: 'worker' } },
        taskPlanning: { taskId: 'fixture-agent-open' }
      })
    }
    expect(children[0].agentModel).toBe('gpt-6.2-sol')
    expect(children[0].assistantCreation!.creationId).not.toBe(children[1].assistantCreation!.creationId)

    expect(await shim(source, 'open-terminal', '--organization-project', 'wrong-project')).toEqual({
      code: 1, output: expect.stringContaining('--organization-project spawn-project')
    })

    expect(await shim(source, 'open-claude', '--cwd', projectDir)).toEqual({
      code: 0, output: expect.stringMatching(/opened.*term-/i)
    })
    expect(await shim(source, 'group', '--nodes', children.map(child => child.id).join(','))).toEqual({
      code: 0, output: expect.stringContaining('grouped 2')
    })
    expect(await shim(source, 'sticky', '--create', 'yes', '--node', 'Disposable note', '--text', 'Fixture')).toEqual({
      code: 0, output: expect.stringContaining('created sticky')
    })
  }, 20_000)

  it('answers Server Codex promptly, then opens a terminal through the same live endpoint', async () => {
    const codex = await control('open-agent', { agent: 'codex', prompt: 'probe' })
    expect([200, 400]).toContain(codex.status)
    expect(codex.reply.result).toMatchObject({ id: expect.stringMatching(/^term-/) })
    if (!codex.reply.ok) expect(codex.reply.error).toMatch(/^launch-failed:/)
    createdIds.add((codex.reply.result as { id: string }).id)

    const terminal = await control('open-terminal', {})
    expect(terminal.status).toBe(200)
    expect(terminal.reply).toMatchObject({
      ok: true,
      result: { id: expect.stringMatching(/^term-/) }
    })
    createdIds.add((terminal.reply.result as { id: string }).id)
  })

  it('links an operator-launched child after its agent checks in', async () => {
    const key = 'operator-context-link-fixture'
    const response = await fetch(`http://127.0.0.1:${serverPort}/opsapi/nodes`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fs.readFileSync(path.join(dataDir, 'ops-token'), 'utf8').trim()}`,
        'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'spawn-project', parentNodeId: 'source', idempotencyKey: key,
        organization: { projectId: 'spawn-project', owner: 'Fixture', workstream: 'test', functionalRole: 'director' },
        creation: { version: 1, taskId: 'fixture-context-link', creationId: key, declaredOwner: 'Fixture' } })
    })
    const child = (await response.json()) as { id: string }
    expect(response.ok).toBe(true)
    createdIds.add(child.id)
    const link = () => control('link', { to: child.id })
    expect((await link()).reply.error).toContain('not linkable')

    await checkIn(child.id)
    expect((await link()).reply).toMatchObject({ ok: true, result: { from: 'source', linked: [child.id] } })
    expect((await control('rename', { node: child.id, title: 'Unpermitted' })).reply.error).toContain('rename-not-owner')
  })
})
