import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { buildManagedScript } from './managed-script'

// The guard is generated shell that reads /proc, so it is run for real: each level of a pane's
// process tree is a real process whose kernel name (`comm`) is the agent it plays. A script run
// through a symlink takes the link's name as its comm, so one chain script linked as `tmux`, `agy`,
// `codex`, ... builds any tree. Each level starts the next as a CHILD, never with exec, so it stays
// in the hook's ancestry exactly like an agent waiting on its tool shell.
const linux = process.platform === 'linux' && existsSync('/proc/self/stat')

describe.skipIf(!linux)('managed hook script, posted from inside another agent in the pane', () => {
  const dir = linux ? mkdtempSync(join(tmpdir(), 'nt-nested-agent-')) : ''
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  const fake = join(dir, 'proc-names')
  const bin = join(dir, 'bin')
  const home = join(dir, 'home')
  if (linux) {
    mkdirSync(fake, { recursive: true })
    mkdirSync(bin, { recursive: true })
    mkdirSync(home, { recursive: true })
    const chain = join(dir, 'chain')
    writeFileSync(
      chain,
      [
        '#!/bin/sh',
        'next=$1; shift',
        '# `--node ID`: this level and everything below it belong to another node (a new pane).',
        'if [ "$next" = --node ]; then NODETERM_NODE_ID=$1; export NODETERM_NODE_ID; shift; next=$1; shift; fi',
        'if [ "$next" = --hook ]; then sh "$1"; exit $?; fi',
        '"$NT_FAKE_PROCS/$next" "$@"',
        'exit $?',
        ''
      ].join('\n'),
      { mode: 0o755 }
    )
    // `shell` stands for the bash an agent runs its tools in: any name that is not an agent.
    for (const name of ['tmux', 'agy', 'codex', 'nodeterm-codex', 'claude', 'shell']) symlinkSync(chain, join(fake, name))
    writeFileSync(
      join(bin, 'curl'),
      ['#!/bin/sh', `printf 'ARGV %s\\n' "$*" >> "$NT_CURL_LOG"`, 'cat >/dev/null', 'exit 0', ''].join('\n'),
      { mode: 0o755 }
    )
  }

  /** Run `agent`'s hook script at the bottom of `tree` (outermost first, under a tmux server) and
   *  return the hook POSTs that reached curl. */
  function posts(agent: 'claude' | 'codex', tree: string[], env: Record<string, string> = {}, identityRoot: string | null = null): string[] {
    const script = join(dir, `${agent}.sh`)
    writeFileSync(script, buildManagedScript(agent, identityRoot), { mode: 0o755 })
    const log = join(dir, `curl-${Math.random().toString(36).slice(2)}.log`)
    const res = spawnSync(join(fake, 'tmux'), [...tree, '--hook', script], {
      encoding: 'utf8',
      input: '{"hook_event_name":"Stop","session_id":"child-session"}',
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: home,
        NT_FAKE_PROCS: fake,
        NT_CURL_LOG: log,
        NODETERM_NODE_ID: 'term-agy-card',
        NODETERM_HOOK_PORT: '45999',
        ...env
      }
    })
    expect(res.status).toBe(0)
    // spawnSync returns once every holder of the child's stdout has exited, which includes the
    // script's backgrounded POST, so the log is complete here.
    return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith('ARGV ')) : []
  }

  it("drops a codex exec review started by Antigravity, so it cannot relabel the agy card", () => {
    expect(posts('codex', ['shell', 'agy', 'shell', 'codex'])).toEqual([])
  })

  it('drops a codex run started from a Claude card’s tool shell', () => {
    expect(posts('codex', ['shell', 'claude', 'shell', 'codex'])).toEqual([])
  })

  it('drops a Claude helper started from a canvas Codex tool shell, whose shell the daemon spawned outside the pane', () => {
    // The parent Codex thread is bound to its card, as nodeterm-codex records it on the live host.
    // Without the guard the identity prelude resolves that binding and posts the helper's Stop to
    // the Codex card as if the card had finished.
    const thread = '01a23399-f4f3-7521-b8b6-0c5f74684b33'
    const root = join(dir, 'codex-thread-nodes')
    const endpoint = join(home, 'hook-endpoint.env')
    mkdirSync(root, { recursive: true })
    writeFileSync(endpoint, 'NODETERM_HOOK_PORT=45999\n')
    writeFileSync(join(root, thread), `accountId=\nnodeId=term-codex-card\nendpoint=${endpoint}\nsignature=test\n`, { mode: 0o600 })
    const child = { CODEX_THREAD_ID: thread, NODETERM_NODE_ID: '', NODETERM_HOOK_PORT: '' }
    expect(posts('claude', ['shell', 'claude'], child, root)).toEqual([])
    // The same binding with no thread inherited: the card's own Claude still posts, through it.
    const own = posts('claude', ['shell', 'claude'], {}, root)
    expect(own).toHaveLength(1)
  })

  it('still posts for the pane’s own Codex behind the nodeterm-codex wrapper', () => {
    const sent = posts('codex', ['shell', 'nodeterm-codex', 'codex'])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('http://127.0.0.1:45999/hook/codex')
    expect(sent[0]).toContain('nodeId=term-agy-card')
  })

  it('stops at the pane: an agent above it, in another card, does not make the pane’s own Codex nested', () => {
    // How the suite itself runs: vitest inside an agent card, spawning a pane-like tree for another node.
    const sent = posts('codex', ['claude', '--node', 'term-agy-card', 'shell', 'codex'], { NODETERM_NODE_ID: 'term-runner-card' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('nodeId=term-agy-card')
  })

  it('still posts for the pane’s own Claude', () => {
    const sent = posts('claude', ['shell', 'claude', 'shell'])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('/hook/claude')
  })
})
