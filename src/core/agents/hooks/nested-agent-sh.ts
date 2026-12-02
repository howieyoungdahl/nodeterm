/**
 * Drop a hook posted by an agent CLI that runs INSIDE another agent in the same pane.
 *
 * A hook carries only the pane's inherited `NODETERM_NODE_ID`, so a CLI started inside the pane's
 * agent posted as if it were that agent. Measured on 2026-12-01: an Antigravity card (`agy`, no
 * hooks of its own) ran `codex exec` reviews and `claude -p` helpers; their SessionStart/Stop events
 * set the card's agentId and sessionId to the child's, the card grew a second `gpt-6.2-sol` pill
 * beside `Neon 4 xhigh`, and the child's Stop marked the card done. The same happens to a Claude card
 * that runs `codex exec`, or to a Codex card whose tool shell starts `claude -p`.
 *
 * Two independent proofs, either one is enough:
 *  1. Process ancestry. Walk up from the hook through the processes that carry this node's id (the
 *     pane: tmux started its shell with it and every process below inherited it), counting agent CLIs. A
 *     direct parent-child run of agent processes counts once (`nodeterm-codex` → `codex`, a
 *     launcher re-exec); an agent starts its tools through a shell, so a second agent separated
 *     by any other process is the outer agent and the poster is nested. Canvas Codex sessions run
 *     their hooks in the shared app-server daemon, outside the pane; that walk sees one agent and
 *     reaches systemd, so it stays the card's own.
 *  2. `CODEX_THREAD_ID` in a NON-Codex agent's hook. Codex sets it in every tool shell, and the
 *     daemon spawns those shells outside the pane, so ancestry cannot see a Codex parent there.
 *     A Claude or Gemini process that inherited it was started by a Codex tool, and the thread
 *     identity prelude would otherwise resolve that thread to the CODEX card and post there. Emitted
 *     only beside that prelude (`codexThreads`): a script built without it never reads the variable.
 *
 * `/proc`, shell builtins and one `grep -z` per ancestor (a pane is a handful of levels deep). Missing
 * /proc (macOS), a grep without -z or an unreadable ancestor ends the walk and the hook posts as before.
 */
export const NESTED_AGENT_PROCESS_NAMES = [
  'claude',
  'codex',
  'nodeterm-codex',
  'agy',
  'antigravity',
  'gemini',
  'opencode',
  'grok',
  'copilot',
  'cursor-agent'
] as const

export function nestedAgentGuardSh(agentId: string, codexThreads: boolean): string {
  return [
    '# Drop a hook from an agent CLI started inside another agent in this pane (nested-agent-sh.ts).',
    'nt_nested=0',
    ...(agentId !== 'codex' && codexThreads
      ? ['[ -z "${CODEX_THREAD_ID-}" ] || nt_nested=1']
      : []),
    'nt_nw_pid=$PPID',
    'nt_nw_n=0',
    'nt_nw_agents=0',
    'nt_nw_prev=0',
    'while [ "$nt_nested" = 0 ] && [ "$nt_nw_n" -lt 32 ]; do',
    '  nt_nw_n=$((nt_nw_n + 1))',
    '  case "$nt_nw_pid" in ""|*[!0-9]*) break ;; esac',
    '  [ "$nt_nw_pid" -gt 1 ] || break',
    '  IFS= read -r nt_nw_comm 2>/dev/null < "/proc/$nt_nw_pid/comm" || break',
    '  case "$nt_nw_comm" in tmux*) break ;; esac',
    '  # The pane ends where its node id does: every process in it inherited this one. Without the',
    '  # check a hook run by a test (or any tool) inside an agent card counts that card\'s agent too.',
    '  grep -qzxF -- "NODETERM_NODE_ID=$NODETERM_NODE_ID" "/proc/$nt_nw_pid/environ" 2>/dev/null || break',
    '  case "$nt_nw_comm" in',
    `    ${NESTED_AGENT_PROCESS_NAMES.join('|')})`,
    '      [ "$nt_nw_prev" = 1 ] || nt_nw_agents=$((nt_nw_agents + 1))',
    '      nt_nw_prev=1 ;;',
    '    *) nt_nw_prev=0 ;;',
    '  esac',
    '  if [ "$nt_nw_agents" -ge 2 ]; then nt_nested=1; break; fi',
    '  IFS= read -r nt_nw_stat 2>/dev/null < "/proc/$nt_nw_pid/stat" || break',
    '  # Fields after the parenthesised name: state, then the parent pid.',
    '  nt_nw_rest=${nt_nw_stat##*) }',
    '  nt_nw_rest=${nt_nw_rest#* }',
    '  nt_nw_pid=${nt_nw_rest%% *}',
    'done',
    'if [ "$nt_nested" = 1 ]; then',
    '  cat >/dev/null 2>&1 || :',
    '  exit 0',
    'fi'
  ].join('\n')
}
