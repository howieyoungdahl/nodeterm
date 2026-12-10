import { normalizeSessionLabel } from '../lib/sessionLabel'
import { reportsSessionEnd } from '@shared/agents/normalize'
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { WORKING_STALE_MS } from '@shared/agents/stale'
import type { AgentId } from '@shared/agents/config'
import type { AgentState } from '@shared/agents/normalize'
import { FAILABLE_STATES } from '@shared/node-status'
import type { NodeFailureFact, PaneEvidence } from '@shared/node-status'
import {
  applyMarkSeen,
  applyPinUnread,
  applyRecordUserInput,
  hasBackgroundShells,
  isCanonicalNodeUnread,
  type CanonicalNodeState,
  type CanonicalNodeStatePatch,
  type CanonicalNodeStateSnapshot
} from '@shared/canonical-node-state'
import type { AgentStatusSnapshot, AntigravityPane, AntigravityTurn, NodeTerminalApi, ObservedClaudeAccount } from '@shared/types'

/**
 * Transient per-node status for agent (e.g. Claude Code) sessions, driven by the agent's hooks.
 * `unread`, `session`, `sessionId`, `agentId`, `account`, `loop` and `hibernated` are persisted to
 * localStorage so they survive a reload/restart; the live `state` (working/waiting/…) is not
 * (it'd be stale on relaunch), and neither are its two clocks (`stateAt`, `lastEventAt`).
 * `agentId` is durable because a PLAIN terminal's agent identity exists nowhere else: an
 * explicit agent node re-derives it from `data.agentId`, but a hand-launched `claude` in a
 * plain terminal is only known here, and its context links must keep classifying across
 * restarts (tmux keeps the session — and the agent — alive through them). `account` is durable
 * for exactly that reason too — see its field comment.
 *
 * `state` still comes back after a reload — just not from disk. The shell's status MIRROR keeps
 * the last state across a Server/app restart and serves it on request, and `seedFromSnapshot`
 * paints those badges once at bootstrap (`lib/seedAgentStatus.ts` does the call). Before it every
 * pane on a reconnected canvas read idle until it happened to post again, which for a session
 * waiting on the user is forever. A display SEED and deliberately NOT an event: it bypasses
 * `setState`, so it fires no completion alert, counts as no turn, and marks nothing unread — and
 * it is still not persisted here, because the mirror is the thing that survives, not this table.
 *
 * ONE STORE PER CORE (stage 4): `createAgentStatusSession(persistKey?)` builds an isolated
 * instance — node ids are per-core, so status tables from two cores must never mix. The module
 * keeps a DEFAULT instance for the local core and re-exports its members under the historical
 * names, so the existing single-session consumers are untouched. The session registry resolves
 * a store through `agentStatusForApi(api)` — memoized BY API IDENTITY like presence, and seeded
 * with `window.nodeTerminal → defaultAgentStatus`, so the local session (and any path handed a
 * repeat api) structurally gets the one existing store, never a parallel twin.
 *
 * PERSISTENCE IS PER-KEY, AND ONLY THE DEFAULT HAS ONE. This is deliberately the opposite call
 * from presence's shared ME_KEY: {name, color} is who the HUMAN is (one per person, shared
 * across sessions), but agent status is per-NODE state on a SPECIFIC core — a remote core's
 * unread/sessionId for `nt-x` is not this machine's `nt-x` (tmux persistKeys are unique within
 * one core only), and `save()` rewrites the WHOLE table, so a remote session sharing
 * `nodeterm.agentStatus` would clobber the local nodes' persisted unread/session/loop on its
 * first write. So: the default instance keeps the historical key (bit-for-bit today's
 * behavior, legacy migration included); a keyless instance persists NOTHING (remote status is
 * rebuilt from the remote core's hooks on reconnect — a durable per-remote key needs a stable
 * session identity, which sub-stage 4c owns); the `persistKey` parameter is how 4c opts a
 * session into its own namespaced key without touching this file.
 */
export interface AgentNodeStatus {
  idleSince?: number
  /** Display-only foreground evidence for a CLI with no Nodeterm turn events. */
  antigravity?: {
    active: boolean
    observedAt: number
    /** The turn and model Antigravity's own local files show, when the host could read them. */
    turn?: AntigravityTurn
    /** When that turn's newest step last changed or finished (ms epoch). */
    turnUpdatedAt?: number
    model?: string
    modelLabel?: string
    /** Keys this pane's context meter: `antigravity:<conversation id>`. */
    usageKey?: string
  }
  /**
   * When this node's agent ended its own session (mirror `endedAt`). Renders EXITED rather than
   * UNKNOWN; cleared by any later state or session start. Transient like `state`.
   */
  endedAt?: number
  /** Live activity; undefined = idle/unknown. */
  state?: AgentState
  /**
   * When the LAST hook event asserted the current state (freshness, not transition time).
   * Never rendered — drives the done-holdoff guard, the stale-working sweeper, and the
   * interrupt-inference baseline. Same-state events refresh it in place (no re-render).
   */
  stateAt?: number
  /**
   * Did the hook POST that set the current `state` carry a per-node token? Mirrors
   * `MirrorEntry.stateVerified` (core/agent-status-mirror.ts), which is where the messaging gate
   * actually reads it — this copy exists so the UI can SHOW identity state, not so anything can
   * gate on it. TRANSIENT, deliberately excluded from the durable whitelist in `save()`: a relaunch
   * has seen no events, and a restored `true` would assert proof that was never presented this run.
   */
  stateVerified?: boolean
  /**
   * When this node last CHANGED state (or was explicitly woken) — rendered as the status group's
   * relative age and also read as the idle clock by `terminal/hibernation-policy.ts`. Deliberately
   * not `stateAt`: that one is refreshed by every same-state event (freshness), while "how long in
   * this state" means "how long since the transition". TRANSIENT — never persisted: a relaunch has
   * seen no events yet, and a stale stamp read as "idle since before the restart" would hibernate a
   * session the moment the app came back. Absent ⇒ unknown idle ⇒ never a hibernation candidate.
   */
  lastEventAt?: number
  /**
   * When this node last launched a BACKGROUND shell task (Claude's `Bash` with
   * `run_in_background: true`). Such a task lives inside the CLI process, so `/exit` — Eco
   * hibernation and the bulk in-place restart both type it — kills it silently, with no output and
   * no error. The stamp is what those two exclude on.
   *
   * TRANSIENT — never persisted, same rationale as `lastEventAt`: after a relaunch Eco is inert
   * until a turn happens anyway, and any turn's `working` would have cleared this. A stale stamp
   * restored from disk would exempt the node from Eco for good.
   */
  backgroundTaskAt?: number
  /**
   * The agent CLI was exited to reclaim its RAM ("Eco" mode) and its conversation is waiting to be
   * resumed when the node is next viewed. PERSISTED beside unread/session/sessionId: the tmux
   * session outlives the app, so after a relaunch this flag is the only thing that knows the pane
   * holds a shell rather than a live CLI.
   */
  hibernated?: boolean
  /**
   * What the pane's foreground command settled to once the CLI let go of it — recorded at the
   * moment of hibernation, persisted beside the flag, and dropped with it.
   *
   * The wake refuses to type a launch line into a pane it does not recognize as a shell, and its
   * allowlist (`isShellCommand`) knows zsh/bash/fish/… but not `nu`, `xonsh` or `pwsh`. The EXIT
   * half has a second, allowlist-free signal for exactly those users (the foreground command
   * stopped being the CLI, twice in a row) — so without this the wake is STRICTER than the exit,
   * and a `nu` user could be hibernated and then never woken: the chip would refuse forever.
   * Remembering what we exited TO closes that gap, and it is narrow by construction: it permits
   * one specific string, on one specific node, recorded by us.
   */
  hibernatedPane?: string
  /** Which agent this node is running (claude/codex/gemini/…), when known. */
  agentId?: AgentId
  /**
   * Which Claude account this node's session was OBSERVED running under, off any hook event that
   * carried one (`NormalizedAgentEvent.account`, derived from the hook's `transcript_path`).
   *
   * PERSISTED beside `agentId`, and durable for the same reason: a hand-launched
   * `CLAUDE_CONFIG_DIR=~/.claude-2 claude` in a PLAIN terminal has its identity nowhere else —
   * the node carries no `data.accountId`, and tmux keeps the session alive across an app restart
   * that will see no further event until the user next talks to it. Without this the chip and the
   * account-scoped transcript readers would silently fall back to the system account after every
   * relaunch.
   *
   * Deliberately NOT cleared at a session end (same rule as `agentId`): identity survives turn
   * boundaries, and a new session in the same pane overwrites it with its own observation.
   *
   * A LABEL, never a gate — see `ObservedClaudeAccount` in shared/types.
   */
  account?: ObservedClaudeAccount
  /**
   * The reason the hook event itself carried for the CURRENT state — Claude's permission-prompt
   * text, a question, the last assistant message (`NormalizedAgentEvent.lastMessage`). Rendered
   * beside the badge so "why does this need me?" is answerable without opening the terminal.
   *
   * TRANSIENT, deliberately excluded from `save()`'s allow-list: it describes one live edge, and a
   * reason restored from disk would explain a state this run has never seen. Absent = the event
   * carried none, and the badge then shows the state alone — it never invents one.
   */
  reason?: string
  /**
   * How the shell classified a needs-you edge (`NormalizedAgentEvent.askKind` — 'question' for an
   * AskUserQuestion picker, 'approval' for a genuine permission request). Transient, same rule as
   * `reason`; it only ever refines the badge's wording.
   */
  askKind?: 'question' | 'approval'
  /**
   * The last thing a session probe PROVED about this node's pane (`core/node-status-service.ts`).
   *
   * Absent means nobody asked, which is a different badge from `'unknown'` (asked, could not tell)
   * — see `deriveNodeStatus`. Only ever written by `setPaneEvidence`, and cleared by any hook event
   * for this node: a live event is fresher evidence than any probe, and a `'dead'` left standing
   * after the node started reporting again would re-derive `failed` the moment the latch cleared.
   *
   * TRANSIENT — never persisted, for the same reason as `failure`.
   */
  pane?: PaneEvidence
  /**
   * When `pane` was last written. Not rendered — it is what stops a parked approval from being
   * re-probed on every pass (`paneProbeCandidates` / `PANE_RECHECK_MS`): a `blocked` state never
   * decays out of the candidate set on its own, unlike `working`. Refreshed in place on a repeat
   * answer, exactly like `stateAt`, so a re-confirmation costs no re-render.
   */
  paneAt?: number
  /**
   * A PROVEN failure: this node was `working` and its terminal session was then proven gone
   * (`shared/node-status.ts`, decision D3 of the auto-organizer plan). Never a guess — the only
   * writer is `markFailed`, which is only ever called with a double-checked `dead` answer from
   * `core/node-status-service.ts`.
   *
   * It LATCHES on purpose. `sweepStaleWorking` blanks a stale `working` entry to `undefined` after
   * its window, so without a latch a proven failure would decay back into "unknown" a few minutes
   * after it was proven — and "keep failures discoverable" is the requirement this whole badge
   * exists for. It is cleared by the one thing that disproves it: a live hook state (below), the
   * same self-heal `hibernated` gets.
   *
   * TRANSIENT — never persisted. A relaunch has proven nothing this run, and a restored failure
   * would be an accusation about a pane that has since been re-adopted or replaced.
   */
  failure?: NodeFailureFact
  /** A turn finished / needs attention while the user wasn't looking. */
  unread: boolean
  /** Claude's own session name/title (from the terminal title), shown beside the title. */
  session?: string
  /** Claude session id (from hooks) — used to resume/branch the conversation. */
  sessionId?: string
  /**
   * Deterministic hook-reply approval ticket (docs/hook-reply-approvals.md). Set while the node is
   * `blocked` on a Claude permission request whose managed hook is holding open; the header's
   * Approve/Deny buttons answer it. TRANSIENT — never persisted, and cleared the moment the node
   * leaves `blocked` (so the buttons vanish once the decision lands). Absent = legacy prompt path.
   */
  pendingId?: string
  /** Set when running /loop, /schedule or /cron (heuristic); shown as a connected node. */
  loop?: {
    count: number
    kind: 'loop' | 'schedule' | 'cron'
    /**
     * The user dismissed the CARD, but the job itself is still out there. Only `cron`/`schedule`
     * ever carry this: those outlive turns, sessions and app restarts, so "I don't want to look at
     * this card" and "this job is gone" are different statements — and the card's × has always
     * said so ("does not remove the job"). An in-session `/loop` still clears outright; it dies
     * with its session anyway.
     *
     * It matters beyond the card: `loop` is the ONLY record that this node has a wakeup pending,
     * and it is what stops Eco mode from hibernating it (`/exit` kills the CLI process, and the
     * scheduled wakeup dies with it — a silently cancelled job). Clearing the entry on dismiss
     * dropped that guard while the job lived on, so the fact is now retained and only the RENDER
     * filters on it. A real end (CronDelete) still clears the entry.
     */
    dismissed?: boolean
    /** Schedule expression (cron) shown as a sub-label. */
    schedule?: string
    /** The task/prompt — shown in full and re-issued by the node's Play button. */
    task?: string
    /** Per-iteration summaries (in-session /loop). */
    items: string[]
  }
  /** Authoritative v2 server-owned node state when connected to a supporting host. */
  canonical?: CanonicalNodeState
}

/**
 * What a hook event says ABOUT the state it carries, as opposed to the state itself. Trailing and
 * optional so every existing caller keeps its exact behaviour: a caller that omits it asserts
 * nothing, and the fields are cleared rather than carried forward (see `setState`).
 */
export interface StateEvidence {
  /** `NormalizedAgentEvent.lastMessage` — the reason the agent gave, verbatim and untruncated. */
  reason?: string
  /** `NormalizedAgentEvent.askKind` — how the shell classified a needs-you edge. */
  askKind?: 'question' | 'approval'
}

export interface AgentStatusStore {
  byId: Record<string, AgentNodeStatus>
  /** Authoritative canonical v2 states keyed by nodeId (never persisted to localStorage). */
  canonicalById: Record<string, CanonicalNodeState>
  /** True once the host has served a canonical v2 snapshot; suppresses legacy browser hook reduction. */
  canonicalAuthoritative: boolean
  /** Server instance boot id matching `canonicalRev`; resets watermark across server restarts. */
  canonicalBootId: string | null
  /** Highest canonical revision applied to this store. */
  canonicalRev: number
  /** When each node was last read or acknowledged locally or in the mirror (ms epoch). */
  lastSeenById: Record<string, number>
  /** Last time the user typed genuine keyboard input into each node (ms epoch, mirror-persisted). */
  lastUserInputById: Record<string, number>
  /** The terminal node the user is currently focused in (for unread decisions). */
  activeId: string | null
  applyCanonicalSnapshot(snapshot: CanonicalNodeStateSnapshot): void
  applyCanonicalPatch(patch: CanonicalNodeStatePatch): void
  setActive(id: string, active: boolean): void
  /** `newTurn` marks a genuine UserPromptSubmit — the only working that may follow a fresh done.
   *  `pendingId` (deterministic approvals) is retained only while `state === 'blocked'`; any other
   *  state clears it, so the header's Approve/Deny buttons disappear as soon as the node moves on.
   *  `verified` is the identity evidence for THIS transition (see `stateVerified`); a caller that
   *  omits it asserts nothing, which is why it is trailing and optional. */
  setState(
    id: string,
    state: AgentState | undefined,
    agentId?: AgentId,
    newTurn?: boolean,
    pendingId?: string,
    verified?: boolean,
    evidence?: StateEvidence
  ): void
  /**
   * Latch a PROVEN failure (see `failure`). Refuses unless the node is in a `FAILABLE_STATES` state
   * right now: the probe that produced the proof is asynchronous, so eligibility is re-asked at
   * write time rather than trusted from when the probe was planned — the same fire-time re-ask rule
   * agent hibernation uses. A node that finished (`done`) in the meantime is never failed. The
   * state that was standing is recorded on the fact, because it is what the badge's tooltip
   * explains. Writes nothing to localStorage.
   */
  markFailed(id: string, at: number, reason?: string): void
  /** Record what a pane probe proved, per node id (see `pane`). Writes nothing to localStorage. */
  setPaneEvidence(evidence: Record<string, PaneEvidence>): void
  /** Bare ids come from an older host that reported only the foreground fact. */
  setAntigravityPanes(panes: ReadonlyArray<AntigravityPane | string>, observedAt: number): void
  /** Clear `working` entries whose last event is older than `staleMs` (lost-Stop safety net). */
  sweepStaleWorking(staleMs?: number): void
  /**
   * Paint badges from the shell's status mirror after a reload/restart (`AgentStatusSnapshot`).
   * DISPLAY ONLY, and deliberately not routed through `setState`: that path is the alert /
   * loop-count / Eco edge, and a seed is not an event — nothing chirps, nothing is marked unread,
   * no turn is counted. Entries past the freshness cut are dropped and a LIVE state is never
   * clobbered; `now` is injected so the cut is testable. Writes nothing to localStorage.
   */
  seedFromSnapshot(snapshot: AgentStatusSnapshot, now?: number): void
  setSessionPhase(
    id: string,
    phase: 'start' | 'end',
    agentId?: AgentId,
    /** `exited`: the mirror recorded this end as the node's own agent leaving. */
    opts?: { exited?: boolean }
  ): void
  setSession(id: string, session: string): void
  setSessionId(id: string, sessionId: string): void
  /** Record the Claude account a hook event says this node is running under. Persisted; see
   *  `account`. Idempotent — a re-assert of the same account writes nothing. */
  setAccount(id: string, account: ObservedClaudeAccount): void
  /** Mark the node's agent CLI as exited-for-RAM (true) or live again (false). Persisted.
   *  Waking also restarts the idle clock (`lastEventAt`), so a quiet resumed session is not
   *  re-hibernated on the next sweep. */
  setHibernated(id: string, on: boolean): void
  /** Record what the pane settled to when this node's CLI let go of it (`null` = forget: a stale
   *  value must never permit a wake into a pane we did not measure). See `hibernatedPane`. */
  setHibernatedPane(id: string, pane: string | null): void
  /** Record that this node just launched a background shell task (see `backgroundTaskAt`).
   *  Transient — nothing is written to localStorage. */
  markBackgroundTask(id: string): void
  markUnread(id: string, opts?: { clearSeen?: boolean }): void
  /**
   * Drop a node's unread flag. By default a clear of a FINISHED (done) node also ACKs the read
   * cross-surface (dismisses the paired phone's DONE Live Activity via the mirror's `ackDone`).
   * Pass `{ external: true }` for a clear that was ITSELF driven by a phone read-ack the host swept
   * (`agent:unread-clear`): it must NOT re-ack, or host→renderer→ackDone would loop.
   */
  clearUnread(id: string, opts?: { external?: boolean }): void
  /** Record genuine user keyboard input in a node's terminal (throttled per node, mirror-persisted). */
  recordUserInput(id: string, now?: number): void
  /** Start (active=true, resets) or stop a /loop, /schedule or /cron indicator. */
  setLoop(
    id: string,
    active: boolean,
    kind?: 'loop' | 'schedule' | 'cron',
    opts?: { schedule?: string; task?: string }
  ): void
  /** Hide a cron/schedule CARD while keeping the fact that the job exists (see `loop.dismissed`).
   *  No-op if the node has no loop entry. */
  dismissLoopCard(id: string): void
  /** Record a /loop iteration (count++ and append its summary). No-op if not looping. */
  bumpLoop(id: string, message?: string): void
  remove(id: string): void
}

const EMPTY: AgentNodeStatus = { unread: false }
/** The DEFAULT (local-core) persistence key. Only the default instance uses it. */
const KEY = 'nodeterm.agentStatus'
const LEGACY_KEY = 'nodeterm.claudeStatus'

// Claude Code runs hooks in PARALLEL, so the last PostToolUse's POST can arrive after the
// Stop's POST — hold done against any non-newTurn working for this long.
export const DONE_HOLDOFF_MS = 3000
// Last-resort net for a lost Stop POST / crashed CLI: a working entry that saw no event at
// all for this long decays to idle. Long on purpose:
// a single silent tool run (e.g. a long build) fires no hooks between Pre- and PostToolUse,
// so anything shorter would flip genuinely-running turns to idle.
// One rule, three surfaces — the window lives in shared/agents/stale.ts and the mirror's sweep is
// the decider (it fires a synthetic end edge). This local sweeper stays as the renderer's own
// safety net for a badge whose events never reached the mirror.
export const STALE_WORKING_MS = WORKING_STALE_MS
// Esc/Ctrl-C interrupt inference: how long to wait for a hook event before concluding the
// turn was cancelled without a final Stop.
export const INTERRUPT_SETTLE_MS = 1500

/** One-time localStorage migration from the old key. Runs before the default store hydrates —
 *  and ONLY for the default key: a namespaced or keyless instance must never adopt legacy data
 *  that belongs to the local core. */
function migrateLegacyKey(): void {
  try {
    if (!localStorage.getItem(KEY)) {
      const legacy = localStorage.getItem(LEGACY_KEY)
      if (legacy) localStorage.setItem(KEY, legacy)
    }
  } catch {
    /* ignore */
  }
}

/** One session's agent status: its store plus the interrupt-inference helper bound to it. */
export interface AgentStatusSession {
  store: UseBoundStore<StoreApi<AgentStatusStore>>
  /**
   * Esc/Ctrl-C interrupt inference: Claude Code fires NO hook when the user
   * cancels a turn, so a node interrupted mid-work would sit on "working" forever. Called
   * from the terminal's input path on a lone Esc / Ctrl-C: wait one settle window; if the
   * node is still `working` and NOT ONE hook event arrived since the keystroke (stateAt
   * unchanged), conclude the turn was cancelled and flip it to done. A wrong guess
   * self-corrects: the next real hook event sets working again (it's past the holdoff).
   */
  inferInterruptAfterSettle(id: string, settleMs?: number): void
}

/**
 * Build the agent-status store for ONE core. `persistKey` is the localStorage key this
 * instance hydrates from and saves to; `undefined` = in-memory only (load returns nothing,
 * save is a no-op — the instance never touches localStorage). See the module docblock for
 * why only the default instance has a key today.
 */
export function createAgentStatusSession(
  persistKey?: string,
  ackDone?: (nodeId: string) => void,
  markNodeUnread?: (nodeId: string) => void,
  recordNodeUserInput?: (nodeId: string) => void,
  markTurnSeen?: (nodeId: string, turnId?: string) => void,
  pinTurnUnread?: (nodeId: string, turnId?: string) => void
): AgentStatusSession {
  if (persistKey === KEY) migrateLegacyKey()

  type SavedStatus = Partial<AgentNodeStatus> & { sessionLabelVersion?: 1 }

  function load(): Record<string, AgentNodeStatus> {
    if (!persistKey) return {}
    try {
      const raw = localStorage.getItem(persistKey)
      if (!raw) return {}
      const data = JSON.parse(raw) as Record<string, SavedStatus>
      const out: Record<string, AgentNodeStatus> = {}
      for (const [id, v] of Object.entries(data)) {
        const session = typeof v.session === 'string'
          ? (v.sessionLabelVersion === 1 ? v.session : normalizeSessionLabel(v.session))
          : undefined
        out[id] = { unread: !!v.unread, session, sessionId: v.sessionId, agentId: v.agentId }
        // Minimal shape check, like `loop` below: this file is on disk and hand-editable, and a
        // half-written entry must not put a chip on a node claiming an identity it never had.
        if (
          v.account &&
          typeof v.account === 'object' &&
          typeof v.account.configDir === 'string' &&
          typeof v.account.known === 'boolean'
        ) {
          out[id].account = {
            configDir: v.account.configDir,
            accountId: typeof v.account.accountId === 'string' ? v.account.accountId : null,
            known: v.account.known
          }
        }
        // Only when set: an absent flag stays absent, so an entry saved before this field
        // existed hydrates byte-identically (and `hibernated: false` never grows in the file).
        if (v.hibernated) out[id].hibernated = true
        // Only alongside the flag: the pane we exited TO is meaningless (and, as a wake
        // permission, unwanted) once the node is not hibernated any more.
        if (v.hibernated && typeof v.hibernatedPane === 'string')
          out[id].hibernatedPane = v.hibernatedPane
        // A recurring job (cron/schedule — and tmux keeps in-session loops alive too) outlives
        // the app: restore its card. Minimal shape check so a corrupt entry can't break load.
        if (v.loop && typeof v.loop === 'object' && v.loop.kind) {
          out[id].loop = {
            count: v.loop.count ?? 0,
            kind: v.loop.kind,
            schedule: v.loop.schedule,
            task: v.loop.task,
            items: Array.isArray(v.loop.items) ? v.loop.items : []
          }
          // A dismissed card must STAY dismissed across a restart — and the fact it hides
          // (a live cron/schedule job) must stay readable to the hibernation guard.
          if (v.loop.dismissed) out[id].loop.dismissed = true
        }
      }
      return out
    } catch {
      return {}
    }
  }

  // Persist only the durable fields (not the live `state`).
  function save(byId: Record<string, AgentNodeStatus>): void {
    if (!persistKey) return
    try {
      const out: Record<string, SavedStatus> = {}
      for (const [id, v] of Object.entries(byId)) {
        if (v.unread || v.session || v.sessionId || v.loop || v.agentId || v.account || v.hibernated) {
          out[id] = {
            unread: v.unread,
            session: v.session,
            sessionLabelVersion: v.session ? 1 : undefined,
            sessionId: v.sessionId,
            agentId: v.agentId,
            // Durable beside `agentId`, and for the same reason (see the field comment): a plain
            // terminal's observed account exists nowhere else, and the tmux session that knows it
            // outlives the app.
            account: v.account,
            loop: v.loop,
            hibernated: v.hibernated,
            // Never written without the flag it belongs to (see `hibernatedPane`).
            hibernatedPane: v.hibernated ? v.hibernatedPane : undefined
          }
        }
      }
      localStorage.setItem(persistKey, JSON.stringify(out))
    } catch {
      // ignore quota / serialization errors
    }
  }

  function projectCanonical(
    canonical: CanonicalNodeState,
    prev: AgentNodeStatus | undefined
  ): AgentNodeStatus {
    const isAgy =
      canonical.process.provider === 'antigravity' ||
      canonical.session?.provider === 'antigravity'
    const agyRunning = canonical.process.provider === 'antigravity' && canonical.process.status === 'running'
    const activeBg = hasBackgroundShells(canonical)
    let state: AgentState | undefined
    if (canonical.turn.state === 'working') state = 'working'
    else if (canonical.turn.state === 'needs_input') {
      state = canonical.turn.inputKind === 'approval' ? 'blocked' : 'waiting'
    } else if (activeBg) {
      state = 'waiting'
    } else if (canonical.turn.state === 'ended') {
      state = 'done'
    }
    const stopped = canonical.process.status === 'dead' || canonical.process.status === 'shell'
    const stateAt =
      canonical.turn.updatedAt ??
      canonical.turn.endedAt ??
      canonical.turn.startedAt ??
      canonical.process.endedAt ??
      canonical.process.startedAt ??
      canonical.observation.observedAt
    const lastEventAt =
      canonical.turn.endedAt ??
      canonical.turn.updatedAt ??
      canonical.turn.startedAt ??
      canonical.process.startedAt
    const nonAgyProvider = !isAgy
      ? ((canonical.session?.provider ?? canonical.process.provider) as AgentId | undefined)
      : undefined
    const agyTurn: AntigravityTurn | undefined = !agyRunning
      ? undefined
      : canonical.turn.state === 'working'
        ? 'working'
        : canonical.turn.state === 'needs_input' || activeBg
          ? 'waiting'
          : canonical.turn.state === 'ended'
            ? canonical.turn.endReason === 'limit'
              ? 'limit'
              : 'idle'
            : undefined
    const sessionId = !isAgy ? canonical.session?.sessionId : undefined
    const session = canonical.session?.title
      ? normalizeSessionLabel(canonical.session.title)
      : sessionId && prev?.sessionId === sessionId
        ? prev.session
        : undefined
    return {
      canonical,
      state,
      idleSince:
        canonical.turn.state === 'none' && canonical.process.status === 'running'
          ? canonical.process.startedAt
          : undefined,
      endedAt:
        stopped && canonical.session
          ? canonical.process.endedAt ?? canonical.turn.endedAt
          : undefined,
      stateAt,
      lastEventAt,
      pendingId: canonical.turn.state === 'needs_input' ? canonical.turn.pendingId : undefined,
      reason: canonical.turn.reason,
      askKind: canonical.turn.state === 'needs_input' ? canonical.turn.inputKind : undefined,
      unread: isCanonicalNodeUnread(canonical),
      agentId: nonAgyProvider,
      sessionId,
      session,
      account: canonical.session?.provider === 'claude' ? canonical.session.account : undefined,
      antigravity: agyRunning
        ? {
            active: true,
            observedAt: canonical.observation.observedAt,
            ...(agyTurn ? { turn: agyTurn } : {}),
            ...(canonical.turn.endedAt !== undefined || canonical.turn.updatedAt !== undefined
              ? { turnUpdatedAt: canonical.turn.endedAt ?? canonical.turn.updatedAt }
              : {}),
            ...(canonical.session?.model ? { model: canonical.session.model } : {}),
            ...(canonical.session?.modelLabel ? { modelLabel: canonical.session.modelLabel } : {}),
            ...(canonical.session?.sessionId
              ? { usageKey: `antigravity:${canonical.session.sessionId}` }
              : {})
          }
        : undefined,
      loop: prev?.loop
    }
  }

  const store = create<AgentStatusStore>((set) => ({
    byId: load(),
    canonicalById: {},
    canonicalAuthoritative: false,
    canonicalBootId: null,
    canonicalRev: 0,
    lastSeenById: {},
    lastUserInputById: {},
    activeId: null,

    applyCanonicalSnapshot: (snapshot) =>
      set((s) => {
        const sameBoot = typeof snapshot.bootId === 'string' && snapshot.bootId === s.canonicalBootId
        if (s.canonicalAuthoritative && sameBoot && snapshot.rev < s.canonicalRev) return s
        const canonicalById: Record<string, CanonicalNodeState> = {}
        const byId: Record<string, AgentNodeStatus> = {}
        const lastSeenById: Record<string, number> = {}
        const lastUserInputById: Record<string, number> = {}
        for (const [id, node] of Object.entries(snapshot.nodes)) {
          canonicalById[id] = node
          byId[id] = projectCanonical(node, s.byId[id])
          if (node.attention.seenAt !== undefined) lastSeenById[id] = node.attention.seenAt
          if (node.attention.lastUserInputAt !== undefined) {
            lastUserInputById[id] = node.attention.lastUserInputAt
          }
        }
        return {
          byId,
          canonicalById,
          canonicalAuthoritative: true,
          canonicalBootId: snapshot.bootId,
          canonicalRev: snapshot.rev,
          lastSeenById,
          lastUserInputById
        }
      }),

    applyCanonicalPatch: (patch) =>
      set((s) => {
        if (!s.canonicalAuthoritative) return s
        if (s.canonicalBootId && patch.bootId !== s.canonicalBootId) return s
        if (patch.rev <= s.canonicalRev) return s
        if (patch.updated.length === 0 && patch.removed.length === 0) {
          return { canonicalRev: patch.rev }
        }
        const canonicalById = { ...s.canonicalById }
        const byId = { ...s.byId }
        const lastSeenById = { ...s.lastSeenById }
        const lastUserInputById = { ...s.lastUserInputById }
        for (const node of patch.updated) {
          canonicalById[node.nodeId] = node
          byId[node.nodeId] = projectCanonical(node, s.byId[node.nodeId])
          if (node.attention.seenAt !== undefined) lastSeenById[node.nodeId] = node.attention.seenAt
          else delete lastSeenById[node.nodeId]
          if (node.attention.lastUserInputAt !== undefined) {
            lastUserInputById[node.nodeId] = node.attention.lastUserInputAt
          } else {
            delete lastUserInputById[node.nodeId]
          }
        }
        for (const id of patch.removed) {
          delete canonicalById[id]
          delete byId[id]
          delete lastSeenById[id]
          delete lastUserInputById[id]
        }
        return {
          byId,
          canonicalById,
          canonicalRev: patch.rev,
          lastSeenById,
          lastUserInputById
        }
      }),

    setActive: (id, active) =>
      set((s) => {
        if (active) return s.activeId === id ? s : { activeId: id }
        return s.activeId === id ? { activeId: null } : s
      }),

    setState: (id, state, agentId, newTurn, pendingId, verified, evidence) =>
      set((s) => {
        if (s.canonicalAuthoritative) return s
        const prev = s.byId[id] ?? EMPTY
        const now = Date.now()
        // Done-holdoff: a late working event (parallel hook curls arrive out of order, or a
        // tool POST that was in flight when the user interrupted) must not resurrect a turn
        // that just finished. Only a genuine new turn (UserPromptSubmit) may.
        if (
          state === 'working' &&
          !newTurn &&
          prev.state === 'done' &&
          now - (prev.stateAt ?? 0) < DONE_HOLDOFF_MS
        ) {
          return s
        }
        // A re-asserted `blocked` carrying a NEW pendingId (Claude re-asks) must break the fast
        // path so the header buttons retarget the new answer file — otherwise treat same-state as
        // a freshness-only refresh.
        const samePendingWhileBlocked =
          state !== 'blocked' || (pendingId ?? prev.pendingId) === prev.pendingId
        // A node carrying a latched failure must NOT take the fast path, even for the same state:
        // the fast path mutates in place and notifies nothing, so the badge would keep saying
        // FAILED about a session that has demonstrably started reporting again. Clearing a latch
        // is a visible change and needs a real update — see the self-heal below.
        if (
          prev.state === state &&
          prev.idleSince === undefined &&
          !prev.failure &&
          (agentId === undefined || prev.agentId === agentId) &&
          samePendingWhileBlocked
        ) {
          // Same-state event: refresh freshness in place — stateAt is never rendered, and a
          // new object here would re-render every node header on each tool event.
          if (s.byId[id]) {
            s.byId[id].stateAt = now
            // The evidence rides along, in place and for the same reason: a re-assert of the SAME
            // state by a legacy POST must not leave an earlier `true` standing, or this copy would
            // disagree with the mirror the gate actually reads.
            s.byId[id].stateVerified = verified === true
            // Same rule for the badge's reason: a re-asserted state carries its own explanation,
            // and keeping the previous one would caption the current ask with an older one. In
            // place, like the two above — a mid-turn tool event must not re-render every header.
            s.byId[id].reason = evidence?.reason
            s.byId[id].askKind = evidence?.askKind
            // Same reason as on the transition path: this node just spoke, so whatever an earlier
            // probe concluded about its pane is superseded.
            s.byId[id].pane = undefined
            s.byId[id].paneAt = undefined
          }
          return s
        }
        // The ONE place a state transition is recorded, so it is also the one place the idle
        // clock is stamped (the same-state fast path above deliberately does not touch it —
        // see `lastEventAt`).
        const next = {
          ...prev,
          state,
          idleSince: undefined as number | undefined,
          endedAt: undefined as number | undefined,
          stateAt: now,
          lastEventAt: now
        }
        // Written on the same edge the state is — the evidence describes THIS transition, and an
        // absent argument is not evidence.
        next.stateVerified = verified === true
        // Same edge, same rule: the reason explains the state it arrived with. Assigned rather
        // than merged, so a state that carries no reason clears the previous one instead of
        // captioning a new ask with an old explanation.
        next.reason = evidence?.reason
        next.askKind = evidence?.askKind
        if (agentId !== undefined) next.agentId = agentId
        // Retain the approval ticket only while blocked; any other state clears it (transient).
        next.pendingId = state === 'blocked' ? (pendingId ?? prev.pendingId) : undefined
        // A LIVE state is proof the CLI is running, so the hibernated flag is simply wrong and is
        // dropped here — the one self-heal this flag has. It is set by a controller that watched
        // the CLI let go of the pane, but the world moves on without us: the user relaunches the
        // agent by hand, a wake lands and its `--resume` starts reporting, or a resume we could
        // not confirm turns out to have worked. Left standing, the flag is not cosmetic: it
        // renders RUNNING and SLEEPING side by side, and (because a hibernated node is skipped by
        // the sweep) exempts that session from Eco for good.
        // `done` deliberately does NOT clear it — a hibernated node's last known state IS done,
        // and a late Stop POST arriving after the exit would undo the hibernation we just did.
        //
        // ---- a different field, and the opposite rule ----
        //
        // The BACKGROUND-TASK guard is dropped at the START OF THE NEXT TURN — `done` → `working`,
        // and nothing else.
        //
        // Not on `done` itself: that is the launching turn ending while the task runs on, which is
        // precisely the window Eco / the bulk restart would kill it in. A turn start is safe
        // because Claude delivers a finished background task back as a <task-notification>, whose
        // own turn is exactly this `working` — so by the time one begins, the task has reported.
        //
        // Not on EVERY `working` transition either, because `blocked`/`waiting` → `working` is a
        // MID-TURN RESUMPTION. A background Bash whose command needs approval runs
        // UserPromptSubmit(working) → PreToolUse(stamp) → PermissionRequest(blocked) → approve →
        // PostToolUse(working): that last edge would clear the stamp milliseconds after it was
        // set, for exactly the task this guard exists for.
        //
        // And NOT from an unknown previous state, which is the same hole from the other side:
        // `undefined` is reachable MID-TURN — a renderer reload starts with an empty table, and
        // `sweepStaleWorking` blanks a working entry after the stale window — so post-reload a
        // background launch would stamp an entry with no state, and the very next tool event's
        // `working` would read as a turn start and delete it. Requiring `done` makes the miss
        // fail SAFE: every real turn ends Stop → `done`, so the clear still happens, at most one
        // turn late.
        //
        // Deliberately NOT keyed on `newTurn`: the <task-notification> prompt is explicitly not
        // flagged as one (see normalizeClaude), so the intended clear would never fire.
        if (state === 'working' && prev.state === 'done') next.backgroundTaskAt = undefined
        const alive = state === 'working' || state === 'blocked' || state === 'waiting'
        // A live state is proof the session is running, which disproves the failure we latched —
        // the same self-heal `hibernated` gets below, and the only way out of `failed`. `done` is
        // deliberately included: a turn that ENDED is also proof the pane was there to end it.
        if (state && prev.failure) next.failure = undefined
        // A hook event is fresher than any probe, so the probe's answer is dropped with it — and
        // its re-check clock with it, so a node that just spoke is asked again on the next pass.
        next.pane = undefined
        next.paneAt = undefined
        if (alive && prev.hibernated) {
          next.hibernated = undefined
          next.hibernatedPane = undefined // goes with the flag, always
        }
        const byId = { ...s.byId, [id]: next }
        // `state` itself is transient, so a plain transition writes nothing — but dropping a
        // PERSISTED flag has to reach disk, or a relaunch would restore a hibernated node that
        // has been demonstrably running since.
        if (alive && prev.hibernated) save(byId)
        return { byId }
      }),

    setAntigravityPanes: (panes, observedAt) =>
      set((s) => {
        const active = new Map(panes.map(p => typeof p === 'string' ? [p, { nodeId: p }] : [p.nodeId, p]))
        const byId = { ...s.byId }
        let changed = false
        for (const id of new Set([...active.keys(), ...Object.keys(s.byId)])) {
          const status = s.byId[id]
          const prior = status?.antigravity
          const pane = active.get(id)
          if (!pane && !prior?.active) continue
          const usageKey = pane?.conversationId && pane.usedTokens !== undefined ? `antigravity:${pane.conversationId}` : undefined
          const turnFinishedNow = Boolean(pane && prior?.active && prior.turn === 'working' && pane.turn === 'idle')
          const turnAt = pane?.turnUpdatedAt ?? observedAt
          const shouldMarkUnread = turnFinishedNow && s.activeId !== id && (s.lastSeenById[id] ?? 0) < turnAt
          const shouldClearUnread = Boolean(pane?.turn === 'working' && status?.unread)
          if (
            pane &&
            prior?.active &&
            prior.turn === pane.turn &&
            prior.turnUpdatedAt === pane.turnUpdatedAt &&
            prior.model === pane.model &&
            prior.usageKey === usageKey &&
            !shouldMarkUnread &&
            !shouldClearUnread
          ) {
            prior.observedAt = observedAt
          } else {
            const prevEntry = status ?? EMPTY
            byId[id] = {
              ...prevEntry,
              ...(shouldMarkUnread ? { unread: true } : shouldClearUnread ? { unread: false } : {}),
              antigravity: pane
                ? {
                    active: true,
                    observedAt,
                    turn: pane.turn,
                    turnUpdatedAt: pane.turnUpdatedAt,
                    model: pane.model,
                    modelLabel: pane.modelLabel,
                    usageKey
                  }
                : { active: false, observedAt: prior!.observedAt }
            }
            changed = true
          }
        }
        return changed ? { byId } : s
      }),

    setPaneEvidence: (evidence) =>
      set((s) => {
        const now = Date.now()
        let changed = false
        const byId = { ...s.byId }
        for (const [id, pane] of Object.entries(evidence)) {
          const prev = byId[id]
          // Only for nodes the table already knows: a probe answer for a node with no status entry
          // has nothing to qualify, and inventing an entry would put an UNKNOWN badge on a node
          // this store has never heard of.
          if (!prev) continue
          if (prev.pane === pane) {
            // Same answer as last time: stamp the re-check clock in place. It is never rendered,
            // and allocating here would re-render the badge on every confirmation that nothing
            // changed — the same reasoning as `stateAt` on the same-state fast path.
            prev.paneAt = now
            continue
          }
          byId[id] = { ...prev, pane, paneAt: now }
          changed = true
        }
        return changed ? { byId } : s
      }),

    markFailed: (id, at, reason) =>
      set((s) => {
        const prev = s.byId[id]
        // FIRE-TIME RE-ASK, not a plan-time verdict. Between planning the probe and its answer the
        // node may have posted a new turn, been answered, or finished — and a `failed` badge on a
        // node that is demonstrably running is the expensive error this whole derivation is
        // careful about (plan §8). `done` is refused here for the same reason it is refused in
        // `resolveKind`: a session that finished and then had its terminal closed is a tidied-up
        // success, and re-asking at write time is what catches the one that finished DURING the
        // probe.
        if (!prev?.state || !FAILABLE_STATES.has(prev.state)) return s
        if (prev.failure) return s
        return {
          byId: { ...s.byId, [id]: { ...prev, failure: { at, from: prev.state, reason } } }
        }
      }),

    sweepStaleWorking: (staleMs = STALE_WORKING_MS) =>
      set((s) => {
        if (s.canonicalAuthoritative) return s
        const now = Date.now()
        let changed = false
        const byId = { ...s.byId }
        for (const [id, v] of Object.entries(byId)) {
          if (v.state === 'working' && now - (v.stateAt ?? 0) > staleMs) {
            // This is a real transition to Unknown, even though it did not arrive through a hook.
            // Stamp both clocks so the sidebar age and Eco idle clock begin at the transition.
            // The spread deliberately KEEPS a latched `failure`: a proven failure outlives the
            // working state it was derived from, or the badge would decay back to "unknown" a few
            // minutes after proving the session is gone. Only a live hook event clears it.
            byId[id] = { ...v, state: undefined, stateAt: now, lastEventAt: now }
            changed = true
          }
        }
        return changed ? { byId } : s
      }),

    seedFromSnapshot: (snapshot, now = Date.now()) =>
      set((s) => {
        if (s.canonicalAuthoritative) return s
        // Built lazily and only when something actually changes: a snapshot whose every entry is
        // stale or already live must return the SAME byId, or a bootstrap seed would re-render
        // every node header for nothing (and seeding twice would never settle).
        let byId: Record<string, AgentNodeStatus> | null = null
        let lastSeenById: Record<string, number> | null = null
        let lastUserInputById: Record<string, number> | null = null
        for (const [id, entry] of Object.entries(snapshot?.nodes ?? {})) {
          if (
            typeof entry?.lastSeenAt === 'number' &&
            Number.isFinite(entry.lastSeenAt) &&
            (s.lastSeenById[id] ?? 0) < entry.lastSeenAt
          ) {
            lastSeenById = lastSeenById ?? { ...s.lastSeenById }
            lastSeenById[id] = entry.lastSeenAt
          }
          if (
            typeof entry?.lastUserInputAt === 'number' &&
            Number.isFinite(entry.lastUserInputAt) &&
            (s.lastUserInputById[id] ?? 0) < entry.lastUserInputAt
          ) {
            lastUserInputById = lastUserInputById ?? { ...s.lastUserInputById }
            lastUserInputById[id] = entry.lastUserInputAt
          }
          // A missing state is UNKNOWN unless a session start established idle. Older settled
          // states remain useful and display their age; only stale working is skipped.
          if (!entry?.state && entry?.idleSince === undefined && entry?.endedAt === undefined) continue
          if (entry.state === 'working' && now - entry.updatedAt > STALE_WORKING_MS) continue
          const prev = (byId ?? s.byId)[id]
          // Never clobber a LIVE state. The snapshot is one async round-trip old by the time it
          // lands, so a hook event for this node may already have arrived on this run — and the
          // mirror's copy is then strictly the older fact. `>=` (not `>`) is what makes a second
          // seed a no-op: an entry we just seeded carries exactly `updatedAt` on both clocks.
          if (
            prev && (prev.stateAt ?? 0) >= entry.updatedAt
          ) {
            continue
          }
          // Old done seeds restore their prior Eco hibernation eligibility.
          // Both clocks get the mirror's stamp, not `now`: the sidebar age and the Eco idle clock
          // must read "quiet since the last real event", not "since the page reloaded" — the
          // latter would hide a long-idle session from the hibernation sweep for a full window.
          const next: AgentNodeStatus = {
            ...(prev ?? EMPTY),
            state: entry.state,
            idleSince: entry.state ? undefined : entry.idleSince,
            endedAt: entry.state ? undefined : entry.endedAt,
            stateAt: entry.updatedAt,
            lastEventAt: Math.max(prev?.lastEventAt ?? 0, entry.updatedAt),
            // A seed presents no per-node token, so it asserts nothing — and a `true` left over
            // from an earlier, now-overwritten state would claim proof for a transition we did
            // not witness (same rule as `stateVerified`'s field comment).
            stateVerified: undefined,
            // Same rule as setState: the approval ticket is retained only while blocked, so a
            // seeded `done` cannot leave the header's Approve/Deny buttons pointing at a dead
            // answer file.
            pendingId: entry.state === 'blocked' ? prev?.pendingId : undefined
          }
          // Fill identity only when we have none: a hand-launched agent's `agentId`/`sessionId`
          // hydrate from localStorage and are the LOCAL truth (the mirror may lag a pane that was
          // relaunched under a different agent while the app was down).
          if (next.agentId === undefined && entry.agentId) next.agentId = entry.agentId
          if (next.sessionId === undefined && entry.sessionId) next.sessionId = entry.sessionId
          byId = byId ?? { ...s.byId }
          byId[id] = next
        }
        // No save(): `state` and its clocks stay transient (see the module docblock). The seed's
        // source — the mirror — is what survives a restart; a copy on disk here would be a second,
        // staler one.
        if (!byId && !lastSeenById && !lastUserInputById) return s
        return {
          ...(byId ? { byId } : {}),
          ...(lastSeenById ? { lastSeenById } : {}),
          ...(lastUserInputById ? { lastUserInputById } : {})
        }
      }),

    setSessionPhase: (id, phase, agentId, opts) => {
      if (store.getState().canonicalAuthoritative) return
      store.getState().setState(id, undefined, agentId)
      const now = Date.now()
      const reports = reportsSessionEnd(agentId)
      const endedAt = phase === 'end' && reports && opts?.exited === true ? now : undefined
      set((s) => ({ byId: { ...s.byId, [id]: { ...(s.byId[id] ?? EMPTY), idleSince: phase === 'start' && reports ? now : undefined, endedAt, stateAt: now, lastEventAt: now } } }))
    },

    setSession: (id, session) =>
      set((s) => {
        const prev = s.byId[id] ?? EMPTY
        if (prev.session === session) return s
        const byId = { ...s.byId, [id]: { ...prev, session } }
        save(byId)
        return { byId }
      }),

    setSessionId: (id, sessionId) =>
      set((s) => {
        const prev = s.byId[id] ?? EMPTY
        if (prev.sessionId === sessionId) return s
        const byId = { ...s.byId, [id]: { ...prev, sessionId } }
        save(byId)
        return { byId }
      }),

    setAccount: (id, account) =>
      set((s) => {
        const prev = s.byId[id] ?? EMPTY
        const cur = prev.account
        // Same-account events are the common case (every hook POST of every turn carries one), so
        // bail before allocating: a new object here would re-render every consumer of this node's
        // status on each tool event, for a value that did not change.
        if (
          cur &&
          cur.configDir === account.configDir &&
          cur.accountId === account.accountId &&
          cur.known === account.known
        ) {
          return s
        }
        const byId = { ...s.byId, [id]: { ...prev, account } }
        save(byId)
        return { byId }
      }),

    setHibernated: (id, on) =>
      set((s) => {
        const prev = s.byId[id] ?? EMPTY
        if (!!prev.hibernated === on) return s
        // Cleared by dropping the key, not by storing `false`: `save` skips entries that carry
        // nothing durable, so a woken node leaves no residue behind in localStorage.
        // The recorded pane belongs to THIS hibernation: it goes with the flag, in both
        // directions. Kept past a wake it would be a standing permission to type into whatever
        // that string names, long after we measured it.
        const next: AgentNodeStatus = {
          ...prev,
          hibernated: on ? true : undefined,
          // Hibernating KEEPS what the exit closure just recorded; waking drops it.
          hibernatedPane: on ? prev.hibernatedPane : undefined
        }
        // Waking RESTARTS the idle clock. Without this, a node whose conversation was resumed but
        // whose CLI then sits quiet (an agent that fires no hook until you talk to it) still
        // carries the `lastEventAt` from before it was hibernated — hours old — so the very next
        // sweep, 60 s later, would quit the session the user just came back to. Hibernating does
        // not touch the clock: nothing happened in that session, and the flag itself is what keeps
        // the sweep off it.
        if (!on) next.lastEventAt = Date.now()
        const byId = { ...s.byId, [id]: next }
        save(byId)
        return { byId }
      }),

    setHibernatedPane: (id, pane) =>
      set((s) => {
        const prev = s.byId[id] ?? EMPTY
        const next = pane ?? undefined
        if (prev.hibernatedPane === next) return s
        const byId = { ...s.byId, [id]: { ...prev, hibernatedPane: next } }
        save(byId)
        return { byId }
      }),

    markBackgroundTask: (id) =>
      set((s) => {
        const prev = s.byId[id] ?? EMPTY
        // Transient (see `backgroundTaskAt`) — no save(): a stamp restored from disk would exempt
        // the node from Eco forever.
        return { byId: { ...s.byId, [id]: { ...prev, backgroundTaskAt: Date.now() } } }
      }),

    markUnread: (id, opts) =>
      set((s) => {
        const prevCanonical = s.canonicalById[id]
        if (s.canonicalAuthoritative) {
          if (opts?.clearSeen === true) {
            if (pinTurnUnread) pinTurnUnread(id, prevCanonical?.turn.id)
            else markNodeUnread?.(id)
          }
          if (!prevCanonical) return s
          const nextCanonical = applyPinUnread(prevCanonical, prevCanonical.turn.id)
          if (nextCanonical === prevCanonical) return s
          const lastSeenById = { ...s.lastSeenById }
          delete lastSeenById[id]
          return {
            canonicalById: { ...s.canonicalById, [id]: nextCanonical },
            byId: { ...s.byId, [id]: projectCanonical(nextCanonical, s.byId[id]) },
            lastSeenById
          }
        }
        const prev = s.byId[id] ?? EMPTY
        const clearSeen = opts?.clearSeen === true
        if (clearSeen) markNodeUnread?.(id)
        const hasSeen = clearSeen && id in s.lastSeenById
        if (prev.unread && !hasSeen) return s
        const byId = prev.unread ? s.byId : { ...s.byId, [id]: { ...prev, unread: true } }
        if (!prev.unread) save(byId)
        if (!hasSeen) return { byId }
        const lastSeenById = { ...s.lastSeenById }
        delete lastSeenById[id]
        return { byId, lastSeenById }
      }),

    clearUnread: (id, opts) =>
      set((s) => {
        const now = Date.now()
        if (s.canonicalAuthoritative) {
          const prevCanonical = s.canonicalById[id]
          if (!opts?.external) {
            if (markTurnSeen) markTurnSeen(id, prevCanonical?.turn.id)
            else ackDone?.(id)
          }
          const nextSeenAt = Math.max(s.lastSeenById[id] ?? 0, now)
          if (!prevCanonical) {
            return s.lastSeenById[id] === nextSeenAt
              ? s
              : { lastSeenById: { ...s.lastSeenById, [id]: nextSeenAt } }
          }
          const nextCanonical = applyMarkSeen(prevCanonical, prevCanonical.turn.id, now)
          if (nextCanonical === prevCanonical && s.lastSeenById[id] === nextSeenAt) return s
          return {
            canonicalById: { ...s.canonicalById, [id]: nextCanonical },
            byId: { ...s.byId, [id]: projectCanonical(nextCanonical, s.byId[id]) },
            lastSeenById: { ...s.lastSeenById, [id]: nextSeenAt }
          }
        }
        const prev = s.byId[id]
        // Cross-surface ACK: reading a session marks its finish read everywhere and records
        // `lastSeenAt` in the mirror even for non-hook nodes that have no `byId` entry yet.
        // SUPPRESSED for an `external` clear so host->renderer->ackDone cannot loop.
        if (!opts?.external) ackDone?.(id)
        const nextSeenAt = Math.max(s.lastSeenById[id] ?? 0, now)
        const seenChanged = s.lastSeenById[id] !== nextSeenAt
        if (!prev || !prev.unread) {
          if (!seenChanged) return s
          return { lastSeenById: { ...s.lastSeenById, [id]: nextSeenAt } }
        }
        const byId = { ...s.byId, [id]: { ...prev, unread: false } }
        save(byId)
        return {
          byId,
          ...(seenChanged ? { lastSeenById: { ...s.lastSeenById, [id]: nextSeenAt } } : {})
        }
      }),

    recordUserInput: (id, now = Date.now()) =>
      set((s) => {
        const prev = s.lastUserInputById[id]
        // Throttle to at most once every 5s per node so rapid typing never spams IPC or re-renders.
        if (prev !== undefined && now - prev < 5_000) return s
        recordNodeUserInput?.(id)
        const prevCanonical = s.canonicalAuthoritative ? s.canonicalById[id] : undefined
        if (prevCanonical) {
          const nextCanonical = applyRecordUserInput(prevCanonical, now)
          return {
            canonicalById: { ...s.canonicalById, [id]: nextCanonical },
            byId: { ...s.byId, [id]: projectCanonical(nextCanonical, s.byId[id]) },
            lastUserInputById: { ...s.lastUserInputById, [id]: now }
          }
        }
        return { lastUserInputById: { ...s.lastUserInputById, [id]: now } }
      }),

    setLoop: (id, active, kind = 'loop', opts) =>
      set((s) => {
        const prev = s.byId[id] ?? EMPTY
        if (active) {
          const byId = {
            ...s.byId,
            [id]: {
              ...prev,
              loop: { count: 0, kind, schedule: opts?.schedule, task: opts?.task, items: [] }
            }
          }
          save(byId)
          return { byId }
        }
        if (!prev.loop) return s
        const { loop: _drop, ...rest } = prev
        const byId = { ...s.byId, [id]: rest }
        save(byId)
        return { byId }
      }),

    dismissLoopCard: (id) =>
      set((s) => {
        const prev = s.byId[id]
        if (!prev?.loop || prev.loop.dismissed) return s
        const byId = { ...s.byId, [id]: { ...prev, loop: { ...prev.loop, dismissed: true } } }
        save(byId)
        return { byId }
      }),

    bumpLoop: (id, message) =>
      set((s) => {
        const prev = s.byId[id]
        // Only count in-session /loop turns; /schedule and /cron run in the background.
        if (!prev?.loop || prev.loop.kind !== 'loop') return s
        const items = message
          ? [...prev.loop.items, message.trim().slice(0, 4000)].slice(-100)
          : prev.loop.items
        const byId = {
          ...s.byId,
          [id]: { ...prev, loop: { ...prev.loop, count: prev.loop.count + 1, items } }
        }
        save(byId)
        return { byId }
      }),

    remove: (id) =>
      set((s) => {
        const hasStatus = id in s.byId
        const hasSeen = id in s.lastSeenById
        if (!hasStatus && !hasSeen) return s
        const patch: Partial<AgentStatusStore> = {}
        if (hasStatus) {
          const byId = { ...s.byId }
          delete byId[id]
          save(byId)
          patch.byId = byId
        }
        if (hasSeen) {
          const lastSeenById = { ...s.lastSeenById }
          delete lastSeenById[id]
          patch.lastSeenById = lastSeenById
        }
        return patch
      })
  }))

  function inferInterruptAfterSettle(id: string, settleMs = INTERRUPT_SETTLE_MS): void {
    const st = store.getState().byId[id]
    if (st?.state !== 'working') return
    const baseline = st.stateAt
    setTimeout(() => {
      const cur = store.getState()
      const now = cur.byId[id]
      if (now?.state === 'working' && now.stateAt === baseline) {
        cur.setState(id, 'done', now.agentId)
      }
    }, settleMs)
  }

  return { store, inferInterruptAfterSettle }
}

/** One instance per api OBJECT — the one-store-per-core guarantee, keyed on identity exactly
 *  like presence's (a WeakMap, so a dropped api never pins its store). Seeded below with
 *  `window.nodeTerminal → defaultAgentStatus`. */
const instanceByApi = new WeakMap<NodeTerminalApi, AgentStatusSession>()

/**
 * The agent-status store for ONE core (one api). MEMOIZED BY API IDENTITY: the session
 * registry resolves its store here, so ANY session handed the local api — the local session
 * itself, a loopback debug session, a test double — shares the default (persisted) instance
 * rather than growing a parallel table the canvas listener isn't driving. A DIFFERENT api (a
 * different core, a different node-id space) gets a fresh KEYLESS instance: a remote core's
 * status must never clobber the local user's persisted unread/session under `KEY` (see the
 * module docblock). A nullish api (node-environment tests) is not memoizable and gets a
 * fresh inert instance.
 */
export function agentStatusForApi(api: NodeTerminalApi): AgentStatusSession {
  const existing = api ? instanceByApi.get(api) : undefined
  if (existing) return existing
  // Keyless — remote status is never persisted (4a) — but the done-read ack routes to THAT core's
  // api (a remote/relay core acks on its own host), so reading a finished remote session dismisses
  // its phone activity too. A nullish api (node-env tests) gets no ack.
  const session = createAgentStatusSession(
    undefined,
    api ? (id) => api.ackDone(id) : undefined,
    api ? (id) => api.markNodeUnread?.(id) : undefined,
    api ? (id) => api.recordNodeUserInput?.(id) : undefined,
    api?.nodeStateMarkSeen ? (id, turnId) => api.nodeStateMarkSeen?.(id, turnId) : undefined,
    api?.nodeStatePinUnread ? (id, turnId) => api.nodeStatePinUnread?.(id, turnId) : undefined
  )
  if (api) instanceByApi.set(api, session)
  return session
}

/**
 * The DEFAULT instance — the local core's agent status, persisted under the historical key
 * (with the one-time legacy-key migration). Every historical export below resolves to this
 * exact object, so the existing single-session consumers are untouched. Seeding the WeakMap
 * with `window.nodeTerminal` (safe at module load for the boot-order reason documented in
 * localSession.ts; the `typeof window` guard covers node-environment tests) is what makes
 * `agentStatusForApi(window.nodeTerminal)` — the session registry's local session — resolve
 * here, never to a parallel twin.
 */
// The default (local core) acks the finished-session read to `window.nodeTerminal.ackDone` — guarded
// for node-environment tests where no preload exists (the callback is invoked later, at clear time).
const defaultAgentStatus = createAgentStatusSession(
  KEY,
  (id) => {
    if (typeof window !== 'undefined') window.nodeTerminal?.ackDone?.(id)
  },
  (id) => {
    if (typeof window !== 'undefined') window.nodeTerminal?.markNodeUnread?.(id)
  },
  (id) => {
    if (typeof window !== 'undefined') window.nodeTerminal?.recordNodeUserInput?.(id)
  },
  (id, turnId) => {
    if (typeof window !== 'undefined') {
      if (window.nodeTerminal?.nodeStateMarkSeen) window.nodeTerminal.nodeStateMarkSeen(id, turnId)
      else window.nodeTerminal?.ackDone?.(id)
    }
  },
  (id, turnId) => {
    if (typeof window !== 'undefined') {
      if (window.nodeTerminal?.nodeStatePinUnread) window.nodeTerminal.nodeStatePinUnread(id, turnId)
      else window.nodeTerminal?.markNodeUnread?.(id)
    }
  }
)
export { defaultAgentStatus }
if (typeof window !== 'undefined' && window.nodeTerminal) {
  instanceByApi.set(window.nodeTerminal as NodeTerminalApi, defaultAgentStatus)
}

export const useAgentStatus = defaultAgentStatus.store
export const inferInterruptAfterSettle = defaultAgentStatus.inferInterruptAfterSettle
