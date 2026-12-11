# Contributing to nodeterm

Thanks for looking. This file is the short door: enough to get running, plus the house rules that
actually get a pull request sent back. The long version — every subsystem and the reasoning behind
its invariants lives in `AGENT-REFERENCE.md` at the repo root. Coding agents
start at `AGENTS.md`, which routes them to the relevant reference sections.

nodeterm is licensed **BUSL-1.1** (converts to MIT after four years — see `LICENSE`). Contributions
are accepted under that license.

## Getting set up

```bash
npm install        # also patches + rebuilds node-pty against Electron's ABI (postinstall)
npm run dev        # dev mode with renderer HMR
npm run typecheck  # tsc for both the node and web projects — the fastest correctness gate
npm test           # vitest, unit + integration
```

`npm run server:dev` boots the Server Edition (browser UI) if you are working on that surface.

**If `src/main/node-pty-patch.test.ts` is red, your `node_modules` is unpatched — not your code.**
Run `npm run rebuild`. node-pty 1.1.0 leaks a pty device per spawn on macOS
([node-pty#950](https://github.com/microsoft/node-pty/issues/950)); we patch its source before
`electron-rebuild` compiles it, and that test guards the patch surviving upgrades.

## Where code goes

The repo is split by Electron process boundary and the split is enforced, not advisory:

| Directory | What lives there |
|---|---|
| `src/core/` | Electron-free service core. Talks to its shell only through `CorePlatform`. |
| `src/main/` | The Electron shell around `src/core` — windows, IPC, dialogs. |
| `src/server/` | The Server Edition shell (browser UI over WS-RPC). |
| `src/preload/` | The only bridge: `contextBridge` exposing `window.nodeTerminal`. |
| `src/renderer/` | React UI. Reaches main *only* through `window.nodeTerminal`. |
| `src/shared/` | Types and IPC channel names imported by all sides. |

`src/core/no-electron.test.ts` and `src/server/no-electron.test.ts` fail if `src/core` or
`src/server` import `electron` or `../main/*`.

**Put new service logic in `src/core` behind `CorePlatform`, not inline in `src/main`.** That is the
seam the Server Edition boots from; logic left in `src/main` silently does not exist there, and the
boundary tests cannot tell you a feature is *missing*.

## Three surfaces

A feature is not done until you have decided how it behaves on each — even if the decision is "not
applicable here":

1. **Desktop** (Electron)
2. **Server Edition** (Linux, browser)
3. **Mobile companion** — *nodeterm mobile*, a **private** repo (`nodeterm-ios`, SwiftUI). You
   cannot open a PR against it, so this is normally a follow-up note rather than same-PR
   work: say in your PR what the mobile side would need, and **mention @eneskirca** so it
   gets picked up there. "Not applicable" is a fine answer — just make it a stated one.

Anything reachable from `window.nodeTerminal` needs a **real** implementation in
`src/renderer/bridge/`, or a deliberate, documented degrade. The `satisfies NodeTerminalApi` gate
forces you to *declare* every member, but a no-op stub compiles fine while doing nothing.

The **canvas and the kanban board are two views of the same nodes.** When you add something to a
canvas node — a header action, a badge, a menu item — ask whether the board's card and card modal
need it too, and wire it in the same change.

A board card's **source** is a registry entry, not a branch you add at a call site
(`renderer/lib/kanbanSources.ts`). Declare the source once — filter label, `placement`
(`assignment` = the board's own persisted assignments, `provider` = the provider owns the column),
in-column `lane` order, whether it is `configured` for a board — and give it its one leaf (a card
component and the list path feeding it). Columns take lanes and name no source; the drag path
branches on `placement`. If you find yourself writing `=== 'github'` outside the registry, the
registry is missing a field.

Headless keepalive subscribers have no visible screen and must park their size vote; otherwise their startup grid caps real co-attached viewers.

## House rules

- **Anything path-shaped: Windows is a delivery target.** Most of this was written on
  macOS/Linux, so the recurring defect is code that is genuinely correct on POSIX —
  `split('/')`, `startsWith('/')` as an is-absolute test, a bare `fs.rename`. Use
  `path.basename`/`join`/`sep`, publish files with `renameAtomic`, and write at least one test with
  a real `C:\`-shaped input. Guards enforce some of this and will fail your PR. In the Server
  Edition and relay tabs, the browser's OS is NOT the filesystem's OS: obtain the dialect from the
  core that owns the files, and keep an unobserved host unknown rather than guessing. Conversely,
  on POSIX a backslash is legal filename text — do not treat both separators as interchangeable
  unless the owning filesystem is known to be Windows.

- **Never publish a file with a bare `fs.rename`.** Use `renameAtomic` or `writeFileAtomic` from
  `src/core/fs-atomic.ts`. On Windows a rename fails with `EPERM` whenever anything has the
  destination open — Defender scanning the file you just wrote, the search indexer, OneDrive — so
  the plain version loses saves intermittently and only on other people's machines. A test scans
  for this and will fail your PR; `docs/atomic-writes.md` explains why the retry is safe. Every
  temp/part staging name must also be unique per call across processes and cleaned by its owner —
  including paths embedded in generated SSH commands or handed to scp, which the `fs` scan cannot
  see. Keep a remote temp's own leaf bounded: extending an already-valid maximum-length target leaf
  with a UUID suffix turns an atomic write into a guaranteed `ENAMETOOLONG` failure.
  For private configuration, create staging files with mode 0600 before writing
  content and preserve the destination's mode before publication. A default
  0666 staging mode widens a private file under a permissive server umask.
  Only ENOENT proves a missing destination; an unreadable mode must fail closed.

- **Never write to a child's stdin without an `'error'` listener on that stream.** A pipe write's
  failure is not a throw at the call site: when the child exits before draining stdin (a CLI handed
  a flag it doesn't know, an unreachable ssh host), Node re-emits the EPIPE as an async `'error'`
  EVENT on the stream — a try/catch around the write is inert, and the unhandled event crashes the
  whole main process with an "Uncaught Exception: write EPIPE" dialog (issue #382's class). Attach
  `child.stdin.on('error', ...)` before the first write — log via `console.warn` so the debug ring
  sees it, or settle the pending call; the child's exit code stays the authority on the outcome
  (see `tmux-control-client.ts` and `pty-manager.ts` `runWithStdin` for the house pattern). A test
  (`src/core/stream-epipe.guard.test.ts`) scans for this and will fail your PR.

- **Never unmount, move or re-key a browser/web node's element.** An Electron `<webview>`'s guest
  process dies on DOM detach — and a detach includes any `insertBefore`/`appendChild` MOVE of an
  attached element, which React performs whenever a kept child's relative order among kept keyed
  children changes. That is why webview-hosting nodes render in one stable pool region at the tail
  of the `<ReactFlow>` nodes prop (`renderer/lib/webviewKeepAlive.ts` — read its header before
  touching the merge, the node array swap in Canvas's load effect, or anything that reorders
  nodes), and why a background project's pages stay mounted as hidden ghosts instead of
  unmounting. `display:none` is safe (measured: state, scroll and viewport size survive); a reorder
  or unmount reloads the user's page and loses their in-page state.

These are the ones that come up in review most often. Each exists because its absence caused a real
bug.

**A failed read is never evidence of absence.** "Could not measure" and "there is nothing" are
different facts and must stay distinguishable at every layer. Collapsing them is how a panel ends up
reporting "no sessions" on a host running thirty.

**A workspace save must reject if any local project write fails.** The renderer uses that result
to keep changes unsaved, show a warning, and retry on a bounded schedule. Swallowing a per-project
error can leave new terminal cards only in browser memory until a refresh removes them. Keep
initial saves on the same failure path, and never let retries override an unresolved conflict.
Browser-server updates must build in isolated release worktrees and preserve tmux. The optional
updater waits for all browser clients to disconnect, verifies exact pane ids/PIDs and saved cards,
and rolls back failed activation. Never replace those checks with an HTTP-only health check.
See `docs/server-auto-updates.md` for the deployment contract and its remaining connection race.

**Degrade to nothing, never to something wrong.** A probe that fails means the bare, safe command —
never a substituted nearest match. A hand-editable value that is unrecognised must yield the safe
default, never something more destructive than the default.

**A Server Edition agent owns only nodes it opened through this Server.** The creator ledger must
never be rebuilt from `.nodeterm/project.json`, titles, hook history, or a surviving tmux name: all
are writable or stale. The server does, however, write it DOWN itself — a 0600
`<dataDir>/node-ownership.json` (`src/server/node-ownership-store.ts`), the same trust class as the
`node-tokens/` beside it — so a restart no longer revokes an orchestrator's grants over the children
it spawned. A missing, unreadable or wrong-shaped ledger loads EMPTY: unknown ownership still fails
closed, and every id is re-validated with `isSafeNodeId` on the way in. Durable ownership grants no
extra SPAWN authority: whether a persisted node may fresh-spawn remains the boot classification's
decision, below, and the delivery queue is memory-only, so a restart still sends no queued command.
Before listening, Server boot classifies
every saved local terminal id. A definitively absent backend becomes an inert dead card; a live or
unreadable backend may be reached only through an attach-only primitive. Neither branch may
attach-or-create, and only node ids created during the current Server run may fresh-spawn. Metadata
mutations and message delivery validate every target before writing anything; missing proof is a
 named refusal. There is no agent ownership exception for global dead-card cleanup. The separately
authenticated operator API and its periodic reaper share one engine; it skips SSH projects and
removes a local terminal card only after two definitive absent-session probes. Failed or unreadable
probes preserve it. The same engine runs that rule BACKWARDS at boot and on `POST
/opsapi/adopt-orphans`: a live `nt-<id>` session no project still lists gets a card again, in the
project whose folder is its pane's nearest ancestor. That is not an inert-boot exception — it adds a
card for a backend it just proved exists, creates and attaches and types nothing, and puts the
adopted id through the very same boot classification, so it stays attach-only. Browser workspace
saves now require loaded/acknowledged revision evidence and reject a stale snapshot before any
project write. The renderer retains unsaved edits and offers Reload/Keep local edits; background
projects participate too. Backend rescue remains defense in depth for legacy/internal writers:
`WorkspaceStore` keeps an omitted node whose backend is live and that was not deleted here, and
names the client that dropped it. Validate Server upgrades against a disposable data directory and port.
Restarting a shared live service is an explicit operator action, never a test or an automatic
repair step.

`DeliveryQueue`'s operator freeze is a local prerequisite only. It retains queued messages and
waits for queue activity, but does not fence other processes, direct sends, receipt observers or
server shutdown. Never use it alone as proof that migration or replay is safe.

**The Server operator API is a different principal, not an agent escape hatch.** `/opsapi/*` is
TCP-loopback-only and authenticates only the `0600` `ops-token` bearer; browser cookies, the
operator password, proxy headers, and node tokens never substitute for it. Keep agent
canvas-control creator ownership strict. A dead-card sweep requires two definitive absent-pane
probes, preserves `unknown` on every read failure, and shares one mutation engine with the periodic
reaper. Server-owned operator and agent workspace transactions also share one FIFO; separate
load/save queues can overwrite each other with stale snapshots. `/opsapi/health` must snapshot
spawn-handler state without awaiting the preparation or parallel external launches it diagnoses;
timed-out non-cancellable launches remain visible until they actually settle. A cancelled launch's
final backend cleanup must request a destroy pass after any pending destroy settles: sharing an
earlier kill's acknowledgement can miss a backend created while its other socket was still pending.
Ordinary repeated deletes keep coalescing; the internal `afterPending` flag is not an IPC option.
Credentials still
never ride argv — operator clients feed curl headers via stdin or another non-argv channel.

**Assistant Kanban placement requires explicit creation attestation.** Owner/workstream/functional
role labels are descriptive content, separate from primary/worker and canvas groups. Never infer
authority from a title, model, saved marker or the shared operator label. New opt-in creation uses
exact per-project column IDs and durable request fingerprints; old nodes remain ineligible. Missing
policy/columns stay Ungrouped. Preserve manual assignments, order-only moves, intentional Ungrouped,
pins and hand placement. Manual board actions write tombstones even when the visible placement is
unchanged. Duplicates/imports cannot inherit management receipts. Keep server provenance outside
shared project files, audit records bounded, and PTY/subprocess work outside the workspace FIFO.
Ownership flush must await atomic publication, including timer-started writes, and reject failed
publication. Same-column metadata edits preserve exact placement; existing assignments with deleted
or duplicate column IDs refuse automation. Advance private current placement
evidence only by committed automatic deltas; never rewrite historical sibling receipts or adopt
unexplained order drift. Browser broadcasts merge changed placements against the loaded baseline,
preserving manual choices and the relative order of untouched cards. Run the organization and ledger
suites in both Linux and Windows CI; terminal integration tests use private disposable sockets.
No automatic column creation, backfill or background reshuffling. See
[Assistant Kanban organization](docs/kanban-organization.md) for the API, client and surface limits.
Every new task terminal also records category, urgency and reason before save/launch. Work
category, stage, blocked state and urgency are independent. Supporting sessions fold only
through explicit task/parent intent; preserve pins, manual placement and user metadata overrides.
Use [Creation-time work planning](docs/task-planning.md) for the schema and bounded CAS updates.

The conversation principal is separate from management and has a small external CLI;
see `docs/operator-conversations.md` for credential handling, policy provisioning boundaries,
receipt meaning, and WSL use. Policy v1 keeps exact grants. Policy v2 also accepts the explicit
`all-current-and-future-verified-sessions` tag independently for read and message; API and receipt
versions remain v1. Never turn that tag into inferred identity from saved cards: verified hooks,
exact session generations, live policy rechecks (including receipt/admission awaits and queued
submission), drafts, audit and idempotency still apply. Old servers reject v2 policies in full;
remove standing grants and publish validated exact-only v1 policy before a downgrade. Activation
and revocation are administrator operations, not implicit credential provisioning at boot.

Operator hook consumers must establish the session generation and attach its jailed path in one
operation before UI normalization. Raw hooks arrive first; attaching to an old or absent binding
then rotating on `SessionStart` loses the first/resume path. Keep the first accepted path fixed for
that generation; changing it requires a fresh lifecycle/identity boundary, so delayed same-ID
hooks cannot replace a resumed rollout. Recognized authenticated parent hooks
can establish identity without a UI state transition. Saved mirrors confer no authority after boot.
Large operator records have independent byte, nesting and structure budgets before JSON parsing;
filter private channels and redact public text before splitting pages. Keep the file, output, cache
and concurrent-read limits as well. Disposable regression fixtures must exercise the actual hook
HTTP ordering, without a later `Stop` hiding the first-event failure.

**A Server Edition message is not submitted just because tmux accepted Enter.** A fresh agent
composer can render a pasted envelope before it is ready to consume the submit key. Capture the
composed pane after Enter; if it did not advance, send one bounded retry and capture again. The
target's verified next-turn hook remains the delivery receipt. Never report the paste as delivered
 from a successful tmux command alone, and never loop Enter against somebody else's composer.

**A plain terminal starts without an agent identity or canvas-control grant.** It carries only the
generic node/endpoint wiring needed for a hand-launched agent to report hooks. A generated shim may
repair its missing discovery variables, but the Server remains authoritative: only a verified hook
promotes that terminal to the reporting agent for the node's remaining lifetime. Promotion permits
self-card metadata updates and preserves the node's existing creator ledger; it never adopts another
node. If a stale whole-workspace save dropped the live card, recovery additionally requires the
current-run pane-to-project provenance and an alive backend.

**Re-validate hand-editable values at the point of use**, not by their TypeScript type. Settings
come from git-shared JSON and can end up interpolated into a shell command line.

**Test generated shell for real.** If you generate a shell command, run it under an actual
`/bin/sh` against a fixture tree. A composed fixture will not tell you that `echo ##MEM` prints an
empty line because `#` starts a comment.

**A shared agent daemon is live-session infrastructure.** Codex's app-server control socket is
shared by every `--remote` TUI in an account scope, so stopping or replacing one daemon disconnects
every attached canvas node. A managed launcher must keep the already-bound thread under a bounded
supervisor: resume only when protocol health failed or the known socket generation changed, never
loop an unrelated client error, and never replay the original prompt after reconnect. Probe a
responsive daemon before invoking lifecycle repair; stale PID bookkeeping is not permission to kill
working sessions. See `docs/shared-codex-node-identity.md`.

An explicit Codex full-access launch must use the named `:danger-full-access` profile on thread
creation and fork. A legacy `sandbox: danger-full-access` response looks correct while loaded,
but Codex 0.153.4/0.154.0 can restore the project sandbox on a later reload. Verify permissions
after reloading the saved thread in a separate disposable app-server process.

**Credentials never ride argv — local or SSH.** Not a tmux `-e` pair, not `curl -H`, not a remote
command string. `/proc/<pid>/cmdline` is mode 444 on a stock Linux, and a remote command line is argv
on the host too: we shipped the hook bearer that way and any other account on the machine could read
it and open a terminal running an arbitrary command. Pass secrets by 0600 file or by **stdin**
(`curl --config -`), and never add an argv fallback. See `docs/node-identity.md`.

**Both raw listeners change together** — `src/main/index.ts` and `src/server/agent-status.ts`. A new
field on a hook event that reaches only the desktop leaves the Server Edition quietly without the
feature, and the boundary tests can only tell you an import is wrong, never that a field is missing.
The same applies to any hook-server signature change; this repo has shipped one to a single shell
three times.

**Do not take scrolling away from tmux.** It owns the mouse, the scrollback and the alternate
screen. A previous design moved that into the emulator and failed structurally; `AGENT-REFERENCE.md` explains
why in detail.

**Keep renderer terminal memory separate from tmux history.** tmux may retain 50,000 operator-
scrollable lines outside the browser process; each mounted xterm is capped at 2,000 lines and an
offscreen xterm is released after one minute by default. Raising the renderer cap multiplies across
every terminal card on the active canvas; do not couple it back to tmux's retention setting.

**A spawn-env write does not reach a tmux session on its own.** The shared tmux server takes each
new session's env from its own GLOBAL env (inherited from whichever client *started* the server) —
the creating client's process env only matters for names listed in `update-environment` (or passed
as non-secret `-e` pairs). Setting `env.FOO` in `pty-manager` therefore works for the plain-shell
fallback and for the one client that happens to start the server, and silently does nothing (or
worse, leaks the server-starter's value into everyone else) after that. That is how issue #419
shipped: managed-account `CLAUDE_CONFIG_DIR` leaked into system-account sessions. New per-session
env either joins `ACCOUNT_SCOPE_UPDATE_ENV` / the gateway list, or rides `-e` — and gets a
real-tmux test (`account-env.realtmux.test.ts` is the pattern).

**Do not hold a workspace transaction lock across PTY or subprocess work.** Save and publish the
durable node while serialized, release the lock, then start external work behind a bounded deadline.
PTY creation is not cancellable: a timeout must preserve the card, report that the operation may
finish late, and tell the caller not to repeat. Any capability promise used on this path needs its
own bounded fail-safe; an edition-specific `false` answer must not be replaced with a getter whose
initializer that edition never runs. When close can race the unlocked external phase, retain a
per-node cancellation until the late operation settles and destroy its exact backend again; the
first destroy may have run before anything existed. Recheck cancellation after an awaited attach
before registering a fresh agent or sending its initial command. Final destruction cannot undo
effects of a command already sent.

**A new keyboard chord has to survive the shells, not just the renderer.** The application menu is
ours (`buildAppMenu` in `main/index.ts`), but its command-style accelerators — ⌘Q, ⌘M, ⌘W, ⌘0, ⌘⇧B,
⌘, — are still handled above the page, so your `keydown` branch simply never runs: steal the chord
back in `main/keydown-intercept.ts`'s `before-input-event` allowlist and forward it, like the three
already there. Two legs stand the menu down instead of stealing — the terminal-first policy and an
armed shortcut recorder (`menuStandsDown` → `menuItemIdsToSuspend`, since a disabled item suppresses
its accelerator) — and Reload (⌘R / ⌘⇧R) is the named exception that always stays with the app,
because it is the crash-recovery lever. Browsers own a different set. And any chord that reaches the canvas needs the two refusals every canvas shortcut
here has: not while the kanban board covers it, not while the user is typing.

**Comments explain WHY, and name the failure they prevent.** The codebase is deliberately dense with
reasoning. A comment that restates the code is noise; one that says "do not simplify this back,
here is what broke" is the point.

**A generated sh client reads its node token through the one resolver.** Every POSIX-sh client we
emit (the managed hook script, `nodeterm.sh`, `context.sh`) presents this node's per-node identity by
calling `nt_read_node_token` from `core/agents/node-token-sh.ts` — never by re-typing
`head -n 1 "$NODETERM_NODE_TOKEN_DIR/$NODETERM_NODE_ID"`. That copy was issue #384: a session is
pinned for life to the endpoint FILE path it got at tmux creation, so a client that trusts only what
that file advertises presents nothing forever when the file is old or unreadable — and because the
hook script alone could heal itself, the same node proved itself through one client and was refused
through another for the life of the session.

**Local generated sh clients resolve shared-Codex identity before their env gate.** A reused
account-scoped app-server can give a tool shell absent, incomplete, or complete foreign
`NODETERM_*`. Always look up its exact thread/account binding: recover incomplete context, accept
matching complete context, preserve complete direct launches only when records are absent, and
refuse conflicts or existing invalid/unreadable/ambiguous evidence by name before transport.
Complete means a valid node and endpoint plus any nonempty client `NODETERM_CANVAS_CONTROL`;
agent-role metadata and `NODETERM_SERVER_CANVAS_CONTROL` are not substitutes. Recovery clears
inherited transport/credential fields before loading the bound endpoint. Managed hooks must pass
`'hook'` to `codexThreadIdentityResolverSh` so refusal drains stdin and exits 0 with empty stdout;
commands exit 1. The shell checks protected-record shape/scope, not HMAC signatures. See
`docs/shared-codex-node-identity.md` for account semantics and exact comparisons. Keep the SSH shim
constants machine-neutral: a local record root must never be baked into a remote host's copy.

Codex hooks must also recover a mapped session from their JSON stdin before the missing-node
gate. A daemon hook need not carry the tool shell's `CODEX_THREAD_ID`. Parse the top-level
`session_id` with a real JSON parser, retain the original body for delivery, and pass that ID
through the same scoped resolver. Payload/env disagreements refuse; a payload is not authority.
Keep no-parser direct launches compatible and make payload-only unavailability explicit. Other
providers must not inherit Codex's payload bootstrap.

**A stream error is not a throw you can catch.** When a write to `process.stdout`/`stderr` fails —
`EPIPE` down a closed pipe, `EIO` after macOS revokes a closed terminal's tty — node reports it by
emitting `'error'` on the stream a tick later, and the default for an unhandled `'error'` event is
to kill the process. The stack it carries was captured at the write, so the crash *reads* as if it
happened synchronously at your `console.log`, and wrapping that call in `try/catch` changes nothing
(measured on node 22). If you write to a stream that can go away, attach an `'error'` listener and
latch the writer off — `installLogSink` (`src/core/log-sink.ts`) is the worked example. Issue #382.

**Agent features attach to base harness capabilities, not frontend allowlists.** A custom agent can
inherit a builtin harness, so add the capability and its one shared leaf (`src/shared/agents`) and
let every UI ask the helper. Repeating Claude/Codex/etc. cases in menus breaks that inheritance and
eventually drifts.

**Never guess a local CLI launch flag from its version.** Probe the installed CLI's help once,
carry the answer through the shared capability bag, and refuse before node creation when a requested
option is absent. Keep the command assembler, both generated canvas-control instruction bodies, and
the operator-facing edition docs in the same PR. Capability tests must inspect help and command
assembly without starting an externally visible provider session.

**A node's status is read, never inferred from what its terminal looks like.** The six states
(`shared/node-status.ts`) have exactly two sources: the hook-fed agent-status mirror for
`working / waiting / blocked / completed`, and a PROVEN session fact — the last hook state was one
of those three live ones and `PtyManager.sessionPresence` says the pane is gone, double-checked —
for `failed`. A finished (`done`) session whose terminal was then closed stays `completed`; that is
the only state a dead pane does not change.
Everything else is `unknown`, and `unknown` is a word on the badge, never an empty header: a state
you cannot establish must say so rather than read as idle. Three consequences worth knowing before
you touch it: nothing status-derived is written to disk (that is what keeps status churn from
re-raising the Reload/Keep-mine bar), every state carries a distinct glyph *and* word so colour is
redundant encoding only, and a shell that forgets to register the pane-evidence channel boots fine
and simply never reports a failure — which is why `core/node-status-parity.test.ts` greps for both
registrations.

The sessions sidebar keeps backend presence separate from hook-reported task state. A hookless
card remains **Task unobserved**, with a read-only observation of **backend present**, **backend
stopped** (two definitive absence probes), or **backend unverified**. Presence does not prove an
agent is running; absence does not prove task completion. This display cache is transient, expires,
and rejects replies after target/status/core changes. Local presence cannot classify SSH or relay
nodes. Keep it out of authorization, dispatch, hook stores, and workspace persistence.
Both status-channel registrations request `sessionPresence`'s read-only mode: a supported but
unobserved session-host backend remains unverified rather than starting a helper to check it.

**Explicit worker organization only moves what it can prove is safe to move, and it says what it did not
touch.** The engine (`src/core/canvas-layout/`) is opt-in, default off, and machine-local — the
shared project file carries WHAT the rules are and never WHETHER they run, so cloning a repo can
never start rearranging someone's canvas. `plan()` is pure and returns `{ops, skipped}`; a node is
refused, with a reason, when it is pinned, hand-placed, in use right now, inside a loop-owned
frame, created by another authority, or simply not a delegated worker (an absent `role` reads as
`primary`, so every pre-existing canvas is untouchable by construction). **Report every refusal —
a silent skip and a bug look identical from outside.** Two rules a refactor keeps wanting to undo:
all refusal rules are re-asked at APPLY time rather than trusted from the plan (the operator may
pin, move, or start using a card while its preview is open), and the engine has no op that creates a frame, so
it can never become a second frame-creator racing the spawn path. Nothing runs on a timer, and
nothing on this path may reach a PTY.

**A group frame's height is its children's clamp bounds — never shrink a container.** Every
parented node carries `extent: 'parent'`, so React Flow clamps each child into the parent's rect:
`y = clamp(y, top, top + frameHeight − childHeight)`. Shrink a frame to `COLLAPSED_HEIGHT` (40) and
that range **inverts** for any child taller than 40px (`40 − 440 = −400`), `Math.min` wins
unconditionally, and every member is pinned to the same `frameTop − 400` — one horizontal line,
overlapping, and an ordinary autosave writes those clamped positions back to `project.json`. That
shipped: a `collapsed` flag meant for cards was applied to frames, and `GroupNode.tsx` never read
it, so the 40px height was its only effect. Ask `isCollapsibleKind` (`@shared/node-collapse`) at
every site that turns `collapsed` into a height rather than spelling `type !== 'group'` inline —
there were four such sites and one copy of a rule is easier to keep than four. The wider habit:
before giving a container a card's affordance, ask what else that container's geometry decides.

Layout events received during an asynchronous plan must be coalesced and drained, not discarded.
Capture their project identity, reject application after a project switch, and release the actual
held lease on unmount. Messaging likewise serializes admission and delivery per target; a queued
rate limit retries once its advertised delay passes, with every authorization gate rechecked and
the original expiry unchanged. Server session presence must include detached tmux sessions, and
that probe runs only after the free permission/status checks. Test fixtures disable agent-hook
and instruction installation; temporary test paths must never reach live provider homes.

## Saved cards and session cleanup

The session budget may reap only orphaned backends. Every card in a saved project, including
closed projects, protects its session. Both runtime compositions use raw workspace reads through
`cleanupReaperGuards`; missing, corrupt or publishing metadata must stop reaping.
## UI save deletion intent

A UI workspace save must include `deletedNodeIds` for explicit card deletions. Missing cards,
exited backends and loaded tombstones do not authorize deletion. Record intent in the operator
remove path, never by comparing snapshots. Retained cards return in `WorkspaceSaveAck.rescuedNodes`
and are added to the saving tab without replacing live edits. Omitting a populated project
without delete intent rejects the save. Reinsert retained cards in their saved order ahead
of surviving successors, including group children, so legacy saves preserve canvas order.

## Testing

The compact card and its detail view share task fields from the configured board. Distinguish physical columns from workflows and keep the workflow and stage readable at card width. The optional Server Edition task board reads an operator-configured feed. Keep
its read credential in the server data plane and its card bindings scoped to
the active project. See [creation-time work planning](docs/task-planning.md).

Missing workspace publications, outside file notifications and same-build browser reconnects
request a full workspace read and merge it against the last adopted durable content. Keep that
baseline separate from locally committed canvas edits. A read raced by a save or publication
must be repeated before adoption. Only overlapping fields require the conflict choice; read
failures preserve edits and report synchronization failure. Browser reconnect keeps the API and
subscriptions, restores PTY viewers only into their exact existing backend generation, and
requests workspace resync. Missing generations require a deliberate reload and never spawn
through reconnect. A changed renderer asset
build leaves the workspace visible behind a deliberate reload notice rather than reloading it.


Project recovery retention never expires deletion tombstones or unfinished operations. Keep its
background work separate from publication, and preserve the renderer's loading/error state until
workspace hydration succeeds. See `docs/recovery-retention.md` for limits and the disposable
history benchmark. Never run that fixture against a live project directory.
Completed operation payload cleanup retains permanent expired-key markers. Never remove those
markers or reuse their operation IDs. Native Windows defers operation cleanup until directory
durability is available; version retention still applies.

Terminal and board-modal headers reserve a row for the title; put badges and secondary actions
in the wrapping toolbar. Collapsed terminals keep the title row and close button within 40px.
Desktop and browser automatic names follow the exact agent session. A manual rename wins over a
concurrent automatic title update during workspace reconciliation. Codex can use a
bounded task preview when no explicit or relayed name exists; this never sends input to the agent.
Worker organization is an explicit, confirmed command enabled in the canvas menu, command palette,
and Behavior settings. Automatic creation, status and rule-change triggers are retired, including
requests from older tabs. The conflict bar still reports genuine outside project writes.
Topic-based grouping still needs an operator or supervising agent.

**Reloading a saved canvas must preserve open cards.** Read the current React Flow snapshot when
the user resolves a conflict, retain cards missing from disk with their ids and positions, and save
the merged result. A conflict can pause autosave while more terminals are opened. The old disk
snapshot cannot be used as a deletion list; closing a card is a separate explicit action.
Saved publication comparisons must treat undefined optional object fields like omitted
JSON fields, while preserving conflicts for actual unsaved edits on a deleted card.
Honor the retained store's explicit deletion records when resolving Reload or Keep my version.
Missing cards without such evidence still survive. Deleted groups release surviving new cards at
their original canvas position, and deleted links and board assignments must not return. Preserve
`workspace_conflict` through partial-save errors so the renderer pauses instead of retrying an
unresolvable deletion conflict. Runtime deletion evidence must never become client-written metadata.

Messaging queue changes must preserve deadlines at the actual send boundary and keep transport delivery separate from recipient work acceptance. The opt-in assignment adapter, receipt bounds, and remaining legacy integration are documented in `docs/message-delivery-integrity.md`.

`npm test` must pass, and `npm run typecheck` is the fastest gate.

Beyond that, one habit is worth more than any other here:

**Mutation-test your guards.** Delete or invert the check you just added and confirm a test *fails*.
A green suite is not evidence on its own — during one recent feature this caught nine tests that
passed with the code they were meant to pin removed, including one mutation that survived the entire
4,500-test suite because the class it touched had no test file at all.

Watch for fixtures that cannot discriminate: if every row in your fixture happens to make the
mutant's output identical to the real one, the test proves nothing while looking thorough.

**Never pin behaviour by reading source text.** `expect(SRC).toContain('...')` is the fixture that
can never discriminate: it is satisfied by code that is present *and wrong*. We shipped one —
`src/main/menu-accelerator-intercepts.test.ts` matched three strings inside the `before-input-event`
handler, and stayed green on a tree where a shared guard had moved out from under them and the bare
`0` key was swallowed app-wide. It was, precisely, red on the fix and green on the break. If a
module is untestable because it imports `electron` at the top, that is the thing to fix: lift the
decision into a pure function next to it (`keydown-intercept.ts`, `main-window.ts`,
`zoomShortcut.ts`) and press the keys.

Where a behaviour can only be verified on hardware we do not have in CI (a Mac, a real SSH host, a
GPU), say so explicitly rather than implying coverage. Several docs carry numbered device
checklists for exactly this.

## Pull requests

- Branch from `main`. CI runs `quality`, `CodeQL` and `Dependency review`; all three are required.
- Explain **why**, not just what. If a decision has a trade-off, name it and say what you rejected.
- If you measured something, put the numbers in — they save the next person the same afternoon.
- Say what you did **not** verify. That is more useful than a confident summary.

## Documentation

Two files, two audiences:

- **`CONTRIBUTING.md`** (this file) — what another human needs before touching the code.
- **`AGENT-REFERENCE.md`**: the deep invariants, per subsystem, with reasoning and measurements.
  `AGENTS.md` is the shared routing file, loaded natively by supported coding agents.
  Claude Code requires 2.1.277+ and native AGENTS support enabled. Check `/context`
  if using a third-party provider or disabling telemetry/hooks; those sessions may
  omit AGENTS. Local or ancestor Claude instruction files can also suppress it.

**If you change or discover something other contributors must know, update this file too.** An
invariant that only lives in a commit message is one refactor away from being violated by someone
who never saw it.

Operational presentation cleanup uses retained raw marker writes and durable inverse
receipts, separate from destructive sweep and agent task control. Human reviewed
receipts never establish hook completion. Serialized Server publications must carry
complete changed content and contiguous workspace revision evidence; acknowledge
only after safe content adoption, including background projects. Read-only publication
snapshots must not enroll the saving store in files it has never read. Preserve opaque
raw fields and manual board/pin/order intent. See `docs/session-cleanup.md`.
Automatic cleanup also requires host-private task/creator receipts: a human card
with verified completion history is still excluded. Ordinary saves cannot clear
archive markers or drop hidden archived cards, including older-client round trips.
On Windows, never-enrolled ordinary files have a separate exclusive admission
fence and visibility-only save path; retained metadata, pending requests or crash
evidence forbid downgrade. Native Windows archive enrollment explicitly refuses
until directory durability has a real adapter. Do not replace that refusal with
an atomic-overwrite fallback.
Native Windows creation/organization uses an explicit private flushed-file receipt
acknowledgment before save/spawn; it does not claim directory or power-loss durability.
Linux receipts also sync directories. The read-only creation contract reports the
platform guarantee. Unknown, copied, legacy and Windows receipts cannot supply
Linux automatic cleanup admission. Interrupted receipts retain intent/fences and
refuse replay. Native Windows tests must prove ordinary creation/organization/saves
and retained/history/race refusal; Linux platform simulations are not native evidence.
Management creation callers must validate the explicit stable task envelope,
complete owner/project/workstream/role metadata and exact matching creation key
before POST, then require the authenticated read-only creation capability and
truthful receipt publication guarantee. Manual browser creation uses its ordinary
workspace/terminal path. Never infer task/creator evidence or backfill legacy cards.
Authenticated Server canvas control fills omitted metadata before running the same admission and
receipt publication checks. Inherited declarations require an acknowledged receipt for the exact
caller. Keep the generated help, skill and real shim regression test aligned with this path.

### Codex local home routing and external status

Canvas launches that select another Codex home must use a launcher advertising
`nodeterm-codex-home-routing-v1`. Authenticated start/bind requests carry `codexHome`,
validated against the host primary home, `~/.codex-2`, or the requested managed
account's deterministic home. `@local-home-2` is the second local login record namespace and is not a valid managed account ID. The valid managed ID `local-home-2` retains its own deterministic home and records.
The broker uses that home's socket and signed record scope. A bare remote TUI that
was never bound cannot be adopted from cwd, recency, shared daemon PID, or neighboring
rollout metadata. Existing sessions stay unknown until exact ownership is established.

The mirror's additive Codex fields report exact home/account, activity, context and
state provenance. `stateVerified` is telemetry from this server run, and is forced
false with `stateSource: restored` on reload. `stateSource: stale` marks the quiet-time
synthetic done transition. Context publication time never warms a target. The separate
mobile consumer can ignore these optional fields; it must not turn them into authority.

Dead-card sweep evidence spans separate passes on the same answering tmux server generation.
Healthy backlogs warm once and drain bounded batches; whole-server loss stays protected.
Server filesystem adoption shares the workspace transaction FIFO and rechecks self-writes after
admission. Ordinary operator task creation keeps manual organization unless an explicit policy
was requested. See `docs/SERVER.md` for responses and recovery limits.

Authenticated operator single-card deletion carries a symbol-keyed internal archive
omission allowance for the exact project and node. Browser/RPC JSON cannot supply
that authority. Ordinary saves and sweeps still preserve archived rows; explicit
deletion keeps retained tombstones and archive receipt history, so stale snapshots
cannot resurrect the removed card or its incident links and board assignments.

Creation places only new cards. Neither Desktop nor Server creation automatically collects prior
workers into frames; grouping and organization require explicit commands. Existing frame geometry,
pins and manual placement remain operator choices.
Publication comparisons normalize only the node defaults `titleAuto: true` and `collapsed: false`
to omitted persisted values. Defined drafts, metadata and geometry still conflict with deletion.
When the host restores a terminal already open in the tab, keep its current presentation and
merge compatible restored fields for that terminal ID.
Per-bridge publication delivery waits for an in-flight save ACK, with a 64-event bound and
unsubscribe cancellation. Observe complete publication receipts immediately for subsequent stamped
canvas deltas; install content before advancing revision evidence. Delayed ACKs cannot rewind a
newer revision, and save failures or missed publications still use the conflict guards.
Runtime revision/publication and loaded-board evidence are not shared project edits.

A host stale-save rejection may retry once only when every buffered complete publication reports
successful content installation along a contiguous chain from the rejected snapshot to the current
revision. Take a fresh merged snapshot and require its normal save ACK. Global revision drift alone,
a conflict, missing chain, overflow, malformed ACK, failed installation or failed retry never grants
recovery. Keep failure reporting behind this save promise instead of clearing UI warnings directly.
If the immediate retry is also overtaken and its entire publication chain installs safely,
report a retryable delivery failure to the existing bounded backoff. Do not turn proven disjoint
contention into a conflict warning that suspends all future saves.
Server missing-card recovery remembers presentation from authenticated browser save attempts,
including rejected ones, only for a pane with current-run project provenance. That cache grants no
ownership or execution settings. Retained deletions still win; manual titles and geometry survive
client detachment. Recovery preserves the original snapshot title and per-card board intent;
a mirror session name must not replace them, even when the title previously tracked automatically.
Only a completed save may switch the presentation's reporting client; a rejected stale peer
cannot replace another tab's remembered title or position.

Kanban's Manual order / Priority selector is a personal per-project localStorage preference.
Priority ordering is derived after the existing visibility filters, only for session cards.
It never writes assignment order, canvas geometry or shared project settings. In Priority view,
move cards through the context menu; select Manual order before dragging to reorder.
Ordinary UI saves publish authoritative read-back content through the existing stamped workspace
channel, on Desktop and Server, before the save ACK. Never publish a client snapshot or a partial
save as successful content. A revision-only save must include a complete no-op content delta.
The native mobile board can reuse the existing priority metadata, but needs its own personal sort
control and stamped-save consumption; coordinate that follow-up with @eneskirca.

Native Desktop preload subscribes to the same stamped workspace publication channel as Server.
Unchanged SSH caches retain their prior savedAt: regenerating bookkeeping timestamps can make
peer adoption trigger recurring idle autosaves. Real content changes and owed mirror retries
remain separate from that no-op stability rule.

An unchanged workspace index must retain its exact bytes instead of entering a retained commit
that creates a new rev/savedAt. Compare logical JSON excluding only root rev/savedAt/_reconciliation,
then require a fenced read matching the exact loaded indexRaw bytes. Competing raw bytes or busy
retained publication refuse acknowledgment; all changed index content keeps the normal commit path.

Clean stamped publication adoption installs content/revision without creating another dirty
save generation. Use the merge's canonical persisted equality to detect retained local edits;
request persistence only for those, and never clear already dirty generations. Canonical
Project.kanban.meta merges by nodeId so separate-card priorities coexist. Assignees/labels and
arbitrary nested meta arrays remain atomic; competing same-card priority choices still conflict.

Automatic missing-card recovery requires original card presentation plus current-run live pane/project proof.
Preserve the original title and per-card board assignment, manual intent and metadata; never synthesize
a renamed Ungrouped replacement when those originals are unavailable. Boot reports such orphan panes
as `original-presentation-unavailable` and leaves them running. Explicit authenticated operator adoption
remains a deliberate generic recovery action. Automatic dead-card sweeps preserve unknown creators,
human operator cards, Directors cards and cards with a saved or hook-known resumable session.
Confirmed exited backends use the existing attach-only dead-card state while the card stays visible.
Observed browser presentation is persisted through the mutation queue after ten seconds even when
the tab stays attached or no agent hook arrives. Rejected saves never reset that deadline; retained
deletions, current placement and current-run live pane/project proof still win.
