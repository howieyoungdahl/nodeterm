# Creation-time work planning

One existing project board remains the source of truth. Work category, execution stage,
blocked reason, urgency and the node's board column are independent dimensions. This
feature does not create columns, move cards, sort the board, launch sessions or adopt
creator authority. Canvas groups and `parentId` keep their geometry meaning.

Every newly created terminal/agent node records `taskPlanning` before persistence and
launch. Assistant creation uses the existing immutable task/creation envelope and private
creator receipt; its optional `creation.planning` declaration supplies explicit intent.
Historical envelopes remain readable. Missing declarations are completed from explicit
functional-role metadata: known roles receive a stable category, and an unknown role or
manual launch receives `needs-classification` with an explanation. The card modal's
Category control resolves that queue without moving the card. Models and titles never
classify work, urgency or parent relationships.

Categories are `implementation`, `design`, `research`, `operations`, `security`, `release`,
`customer`, `data`, `coordination` and the unresolved `needs-classification` queue. The
board filter and badges expose this complete vocabulary without renaming existing columns.
An explicit category is preferred to the role fallback. User category and priority choices
remain board metadata overrides. An explicit priority clear is retained as a tombstone.

## Shared declaration

The same object is suitable for a task coordinator, a standalone work item or a supporting
session. Deliverables and Notion links are optional; work does not require an artifact.

```json
{
  "version": 1,
  "taskId": "evidence-task-0001",
  "category": "research",
  "categoryReason": "Collect the explicitly requested release evidence",
  "relationship": "support",
  "parentTaskId": "release-task-0001",
  "urgency": {
    "mode": "auto",
    "level": "medium",
    "reason": "Routine work; no verified time-sensitive evidence supplied.",
    "signals": [
      { "kind": "dependency-unblock", "evidence": "Unblocks the named release acceptance gate" }
    ]
  }
}
```

`relationship` is `independent` by default. `support` requires an exact, distinct
`parentTaskId`. Optional fields are `stage` (`planned`, `active`, `review`, `done`),
`blockedReason` and an HTTPS `deliverableUrl`. Intent is descriptive content, not permission
to message, resume, clean up or control a parent or child session.

Urgency reuses the existing `low`, `medium`, `high`, `urgent` vocabulary. Every assessment
records a reason and up to 16 structured evidence signals. No evidence means an explained
routine `medium`, not urgent. A recorded user priority or `mode:manual` overrides computed
pressure. Other signals are evaluated deterministically:

- An explicit deadline or customer launch within 24 hours is urgent; within three days is high.
- A verified live privacy/security incident is urgent. A security category alone is insufficient.
- Dependency unblock and paid-spend risk are high. These require explicit evidence.
- Verified stalled age of at least seven days is high; age never promotes work to urgent.

Time signals carry an epoch-millisecond `at`; user priority carries `priority`. Every signal
has `evidence`. Blocked status never lowers urgency. Read-time reassessment changes badges,
not persisted order or assignments. Creation fingerprints bind original declarations;
clock-dependent assessment is performed on first creation, so an exact retry cannot change
identity at a deadline threshold.

## Visibility and preservation

Server Edition can show a linked workflow board in the Kanban header. An operator
can place `external-task-boards.json` in the server data directory. It maps each
runtime project ID to a dashboard `url`, a same-origin HTTPS `feed`, and an
absolute `tokenFile` holding a read-only bearer. The server reads that file locally
and adds its host name to the feed query. Return cards in the order the board uses for urgency. An optional boolean `urgent` marks supporting sessions that need immediate attention. The feed returns `asOf` (an ISO timestamp)
and `cards` with `nodeId`, `task`, `workflow`, `stage`, `urgency`, `reason` and
`priority`. Unassigned fields are null. Only confirmed bindings from the selected
project reach its signed-in browser. Badges use the task's recorded urgency and
priority through a handoff. Workflow and stage have separate, wrapping chips. The open card shows the same workflow, stage, urgency reason and assigned priority in its metadata. An unverified terminal keeps its local category and priority editors, labelled as local alongside the link status. Its column label names the physical location. The task link opens the operator dashboard for edits.

Set an optional HTTPS `homeUrl` for the **Work Board** button in the header. Card details and the task picker still use the configured dashboard and its feed origin.

A feed can advertise a same-origin task picker with a root-relative `linkPage`. **Link to task…** opens that signed-in page for the exact host and terminal. The operator can choose, replace or clear the task. Dragging an unlinked terminal onto a linked card in Workflow or Stage opens a review of that exact task.

Kanban opens in **Groups** unless the browser remembers a different choice for that project. Use **New group** and drag cards between groups or to a position within a group, including Ungrouped. A drag switches priority order to manual order so the new position is visible.

Feeds can supply ordered `workflows` and `stages` arrays of display names. **Workflow** puts workflows across the top and stages down the side. **Stage** swaps the axes. Each cell follows the feed's urgency order. Unlinked cards appear beneath the table. During a feed outage those views keep the most recent positions and label them as last known. If positions have yet to load, sessions remain accessible in a single list.

The Kanban header's **+ New terminal** button creates and opens a shell in the active
project. **Agents & more** opens the session-type menu. Both controls stay visible while
the board scrolls, including in the Canvas groups view.

To reserve a toolbar button for a coordinating session, add `featuredSession`
to that project's server configuration, for example
`{"label":"Coordinator","nodeIdFile":"/path/to/current-node"}`. The host places the
current terminal ID in this small plain-text file and replaces it at handoff. The
board rereads the ID on refresh and opens the terminal's usual card. If the file
is missing or names a terminal outside the project, the spot shows its unavailable state.

To place service terminals in **Background**, configure a project's `backgroundSessions`
array. Each entry takes an absolute `nodeIdFile`. A plain-text file holds the
terminal ID directly. For a JSON file, specify its top-level string field, for
example `{"nodeIdFile":"/path/to/job.json","nodeIdField":"worker"}`. The button
opens a list on Kanban and shows or hides the terminals in place on the canvas.
The featured terminal keeps its own button if both roles point to it.

To add a **Lanes** view beside Groups, Workflow and Stage, set an absolute
`laneStatusFile` in the project's server configuration. It names a JSON file that a
recorder on the host rewrites, by rename, with what each agent terminal is doing. The
file has `"schema": 1`, an ISO `collected_at`, and `rows`. A row needs a `node` (the
terminal ID) and a `state`: `working`, `waiting`, `parked`, `done` or `idle`. Any other
state reads as idle. The board also reads these optional fields and no others:
`needs_person` (a boolean: the recorder's own verdict that the lane waits on a person),
`reason`, `waiting_on`, `asks` (`key`, `owner`, `question`, `via`; the first five),
`note` (`state`, `waiting_on`, `outcome`) and `turn.text.head`. Every string is cut to
300 characters and shown as text. Rows for terminals outside the project are dropped,
the first row for a terminal wins, at most 500 rows are kept, and an ask whose `via` is
`earlier` is left out. A missing, malformed or oversized file (over 2 MB) hides the view
until the next refresh that reads it; it never affects the task feed.

Lanes shows every lane the label, workflow and category filters leave visible, in six
fixed read-only columns: Working, Needs you, Waiting, Parked, Done, and Idle with no
reason known. An agent's terminal the file does not list (a provider the recorder cannot
see, or a terminal newer than its last pass) is placed by the status its own badge shows:
working or running under Working, waiting or blocked under Needs you, anything else under
Idle, with "Not in the lane record yet" on the card. A terminal with no agent, a note or a
browser is not a lane: it stays in Groups, and the header says how many there are. Until
the first lane status arrives, a remembered Lanes choice shows "Reading lane status…" in
place of the columns.
A waiting lane is in Needs you only when its `needs_person` is `true`. A supporting
session appears as its own card here, and so do the featured and background sessions,
because each is a lane. Dragging does nothing and the groups are left as they were. The
header shows when the file was recorded and says so when that is over six minutes ago.
After a failed refresh the last lane status stays on screen with its own time.

A project entry may carry `laneStatusFile` with no `url`. It is then served for the
Lanes view and for `featuredSession` and `backgroundSessions`, with no task feed.
Without a `url` and without a readable lane status file the project has no board entry.

Terminal cards open full size with comments collapsed until you choose a layout.
**Restore size** returns to a resizable window. The comments button opens the activity panel.
The browser remembers explicit size and panel choices.

A verified card may include a registered lane `displayName` and its owning `taskTitle`. The canvas and Kanban display the registered name on automatically named terminals. A numbered terminal can also use its task title. A manually set canvas name takes precedence, and opening the card identifies the linked task and physical canvas group.

Only an explicit supporting relationship with exactly one present independent parent on
the same board folds by default. The parent's expandable list opens each child's existing
card/session. The complete session collection, saved nodes and history remain available;
no canvas node, terminal subscription or provider process is deleted or restarted.
Missing, ambiguous, cyclic or invalid parent declarations remain visible. Independent
work remains visible. Pins, manual geometry and manual board assignment tombstones keep
supporting cards visible. A support category filter retains the parent that contains it.
Duplication gets a new independent unresolved task; imports cannot inherit creator intent.

## API and caller boundary

`POST /opsapi/nodes` accepts planning within `creation.planning`, with the same task ID as
the envelope. Server Edition verified headless creation accepts `--task-planning` JSON alongside
the existing task/creation/organization flags. Category, urgency and parent intent are
durable before the external launch. Invalid planning rejects before save or spawn.

`PATCH /opsapi/nodes/<id>` accepts `{taskPlanning, expectedRevision}` alone. It requires
private creator evidence for an operator-created assistant worker, binds task identity to the
immutable creation receipt found through the private owner and journal, refuses
stale revisions even with `force=1`, and changes descriptive node metadata only. It leaves
manual board priorities, category overrides, placements, pins, order and geometry intact.
Uncertain writes return `task_planning_write_uncertain_reload_before_retry`; reload and
inspect before deciding whether to retry. No bulk backfill endpoint is introduced.

The paired Fern helper accepts `--task-planning-file` (UTF-8 JSON, at most 16 KiB). Its
authenticated creation-contract read requires the planning-before-save-and-spawn promise;
an older server refuses before POST. The repository organization client uses the same
contract. Review and activate server/helper/guide compatibility together; this document
does not authorize installation, a live upgrade or an existing-board mutation.

Backfill is an explicit, bounded allowlist of active assistant-created IDs with private
creator/source evidence. Establish task, category and urgency evidence first; inspect current
manual choices, then use a fresh revision for each metadata-only update. Never infer a
parent or adopt ownership from names, a generic operator label, or an old snapshot.

Desktop and Server Edition share planning codecs, assessment and renderer behavior. Manual
desktop/browser creation records explained unresolved defaults before launch. The desktop
canvas-control route does not admit explicit assistant planning or parent declarations;
it rejects `--task-planning` before dispatch. Use the managed Server API for those declarations.
Other providers' task/session creation
outside NodeTerm is a coordinator responsibility, not intercepted by this source change.
@eneskirca: the mobile companion should preserve the new metadata, show category and urgency
reason separately from stage/blocked state, honor manual overrides, and fold only explicit
support links while retaining an expandable route to the same sessions. Native SwiftUI
behavior is outside this repository and remains unverified.
