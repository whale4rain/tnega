# Persistent mode (Mission)

Status: design, revised 2026-12-16 after review on PR #139. Nothing here is
built yet. Evidence on time and deadlines: `docs/eval/2026-12-15-time-awareness/`
(PR #138, 81 runs on `deepseek-flash` and `deepseek-v4-pro`).

**Thesis.** Persistence is a loop outside the model, not a better goal. A
persistent mode is a **Mission**: one durable record per Session (objective,
done check, deadline, budget, plan) and a **driver** that runs rounds, sleeps,
wakes, checkpoints and reports on the server, with or without a window open.
The harness holds the clock and the deadline; the model plans and works.

## 1. How dsh's Timeline works

Source: `deepseek-ai/deepseek-harness`, `packages/experimental/timeline`
(v0.3.0-rc.2, commit 5cbf6b8, off by default, ~4,700 lines of `src/`).

- **Task tree in the Session log.** Tools `timeline_tree`, `timeline_tasks`,
  `timeline_pull`, `timeline_read`, `timeline_reply`; it replaces Todo. Tasks
  carry status (pending, active, paused, blocked, done, retired), weight,
  serial/parallel mode, note, details and a revision history. Each write saves
  the whole tree (≤ 2 MiB) as a Session record; a Session projection rebuilds
  it on reopen and fork. Progress is computed by the harness from weights.
- **"Before you stop, pull."** The prompt rule: before a final answer, save
  progress and call `timeline_pull`; continue eligible work. After 24 steps in
  a turn without a task update, a context line asks it to save. A user's P0
  change is debounced (750 ms) and injected as a notice.
- **Timed reports.** A one-minute tick only while the agent runs. Level 0
  (15 min) is a side request reusing the latest cached prefix, returning JSON
  `{progress, uncertainties, userActions}`; levels 1 h and 4 h merge the
  reports below. Idle periods get a template report; nothing wakes an idle
  Session, reports catch up on the next turn.
- **Steering on the plan.** Comments on tasks and reports, priorities P0–P3,
  pause/continue requests applied at the next safe checkpoint. Workers report
  to the tree owner. Trees export as `.timeline.json`.

The rest of dsh's persistence is separate plugins: `goal` (durable phases;
continuation is "armed" only in-process, so after a restart a person must
resume), `goal-round-driver` (next round at idle, cap 256), `time-context`
(user-role clock reading every ≥ 10 min), `schedule` (timed instructions,
host must run), `session-auto-resume` (continue interrupted turns, crash-loop
guard), `ralph` (fresh agent per round). dsh has no deadline, no
sleep-until-event and no server that keeps a goal going with every window
closed.

## 2. tnega today

PR #140 removed session Mode, `packages/goal` and the goal loop in
`packages/host/src/runs.ts`; only the deprecated `SessionMode` type and old
`goal/*` meta events in existing logs remain. So a Mission is new, not a
migration: it only needs to ignore (or read as history) legacy `goal/*`
events on replay.

Parts that already exist: durable Session log and inbox, crash repair +
recovery nudge (`packages/agent/src/recovery.ts`, `findInterruptedTurn`),
`ctx.effects` + `run.wake` (Project routines), `ctx.leases`, boxes that pause
when idle, compaction with indexed summary + `recall`, the memory folder, the
loop guard, unattended limits, the `now` tool (Projects only), the
`tools/pre-execute` policy hook, and the Responses API adapter
(`packages/llm/src/openai-responses.ts`).

## 3. Time and deadlines on DeepSeek

From the PR #138 eval (task: 43 minutes of work, deadline 10 m 40 s away):

| Signal | Flash on time | Pro on time |
|---|---|---|
| none | 0/6 | 0/2 |
| live time in system prompt | 0/6 (cache hit 3 %) | 0/3 |
| `now` tool | 0/6 (called at start, never mid-work) | 0/2 (never called) |
| stamp on tool results | 7/10 | 0/4 |
| stamp + time left | 5/6 | 0/2 |
| guard (`tools/pre-execute` refuses calls ending past the deadline) | 4/4 | 2/2 |
| pace (guard + one batch may use ≤ ⅓ of time left) | 4/4 (Flash only) | – |

Why passive signals fail: models plan in big parallel batches (Flash 8–20
calls a step, Pro up to 40). The model gets no turn inside a batch, so a clock
it must ask for, or a stamp it reads afterwards, arrives too late. Only a
harness that holds the deadline keeps both models on time, and only pacing
gets real work done before it. "Do it faster" in the prompt made Flash take
on more and overshoot; speed belongs in run settings. DeepSeek's only native
time signal is the `latest_reminder` role, date only.

Conclusions for the design:

1. The deadline is enforced per tool call, in `tools/pre-execute`, not at
   round boundaries.
2. Stamps help Flash and cost nothing in cache, so keep them, but as a durable
   rendering (§5), not as the enforcement.
3. `clock` is not a builtin: it stays a deferred, Mission-scoped tool
   (and `now` stays in Projects).
4. Send `latest_reminder` (date) with each user turn on DeepSeek routes.

## 4. Design

State is Session events, so replay, fork and the server agree:

```
mission/start      { id, objective, doneCheck?, deadline?, budget?, cadence, policy }
mission/change     { id, revision, status: active|waiting|paused|blocked|expired|done, reason? }
mission/plan       { id, revision, tasks: [{ id, parent, title, status, weight, note }] }
mission/wait       { id, waitId, until?, on?: ci|pr-review|subagents|message, note }
mission/report     { id, level, from, to, progress[], uncertainties[], userActions[] }
mission/checkpoint { id, round, planRevision, summarySeq, gitRef? }
```

`policy` holds `{ resumeUncertain: boolean }` (default false, §4.4).

### 4.1 Survive

The `mission-driver` plugin reacts to turn end on an agent whose Session has
an active Mission. On a server the next round is an effect; locally the same
driver uses an in-process timer. One node owns a Mission through
`ctx.leases` (key `mission:<sessionId>`).

### 4.2 Schedule: effect keys and cancellation

`ctx.effects` dedupes on `kind` + `key` and retries failed handlers, and has
no cancel. So every effect is keyed to one decision and fenced by Mission
state:

| Effect | Key | Runs only if |
|---|---|---|
| `mission.round` | `mission:<sessionId>:round:<round>` | Mission still `active` at that `revision`, no turn running, no newer round |
| `run.wake` (session) | `mission:<sessionId>:wake:<waitId>` | Mission `waiting` with that `waitId` |
| `mission.report` | `mission:<sessionId>:report:<level>:<periodEnd>` | at least one round or step ran in the period |

A handler that finds its fence false does nothing and succeeds (removed, not
retried). A person's message supersedes queued work by writing state, not by
deleting effects: it appends `mission/change` (new revision) and, if the
Mission was `waiting`, ends the wait; the queued round and wake then fail
their fence. Handlers are safe to repeat because they re-read the fence from
the log first. Every wake has a hard timeout (`until` defaults to 24 h).

`mission_wait` ("until 14:00", "on CI", "on PR review") records
`mission/wait`, ends the turn, lets the box pause, and enqueues the wake.

### 4.3 Checkpoint

Each plan write and round end saves plan revision, compaction summary position
and, in a box, a git ref. Plan and lessons live outside the transcript
(`mission/*`, memory folder), so a long run does not depend on the context
window.

### 4.4 Resume after a restart

At start the server reads each active or waiting Mission and decides from
durable events only:

- A `waiting` Mission whose wake is due: continue (the wake effect runs).
- An interrupted turn with `findInterruptedTurn(...).safe === true`: queue the
  recovery input and continue.
- An interrupted turn with `uncertainCalls.length > 0` (a call that is not
  `retry`-safe ended with `TOOL_OUTCOME_UNKNOWN`): `blocked: needs-you`,
  naming the calls, unless `policy.resumeUncertain` is true.
- **Crash-loop guard:** if the Session has two `turn/end` events with
  `finishReason: 'interrupted'` within 10 minutes (by their durable
  timestamps), `blocked: crash-loop` instead of continuing. No in-memory
  counter.

### 4.5 Report

15 min / 1 h / 4 h. A level fires only if at least one round or step ran
since the previous report of that level, so waiting and idle time make no
reports. Level 0 is a side request reusing the agent's messages with a
trailing system instruction (the background-compaction trick); higher levels
merge saved reports. Only `blocked` or `done` asks for attention.

### 4.6 Stop: deadline and pacing in `tools/pre-execute`

Time and spend are counted from durable events (waits count, as in OpenAI's
API). The `mission-deadline` policy on `tools/pre-execute`:

- **Guard.** Once the time left is under a buffer (default the larger of
  2 minutes and 5 % of the Mission), refuse new calls with a result that says
  the deadline is near and asks for the report.
- **Pace.** Within one batch, run calls in order and return the rest unrun
  (a normal tool error result, "not run: batch used its share of the time
  left; re-plan") once the batch has used a third of the time left. Real tool
  durations are not known in advance, so this measures elapsed wall time, not
  predicted end times.
- At the deadline: step-budget nudge, final report, `expired`; the user can
  extend (new `mission/change`). The loop guard still stops stalls.

Rules: the driver owns continuation (the model only via `mission_wait`); done
runs `doneCheck` when given; one Mission per Session (parallel work = Project
threads); nothing that needs approval is approved while unattended (it becomes
`blocked: needs-you`).

## 5. What the model sees

The prompt frame is rebuilt only at compaction, so Mission state never goes in
the system prompt. It arrives at the tail, all of it durable:

- **Tools** (deferred catalog, loaded only with a Mission): `mission_plan`,
  `mission_update`, `mission_next`, `mission_wait`, `clock`.
- **Round message:** objective, round, elapsed and remaining time, budget,
  top unfinished tasks, what woke it. It is a durable input event.
- **Time stamp on tool results.** `tool/result` gains a durable `finishedAt`
  (epoch ms), and the Mission's deadline is already durable. The stamp
  `[16:03:12 · 347 s left]` is rendered by `renderToolResult` from those two
  fields (time zone from the Session's `clientTimeZone`), so replay and resume
  produce the same text and the cache prefix stays stable. No live
  injection. Results without `finishedAt` (old logs) render as today.
  Open detail: stamp every result, or only when a Mission with a deadline is
  active (decided at render time from durable state either way).
- **DeepSeek:** a `latest_reminder` with the date before each user turn.

## 6. ChatGPT / OpenAI models

When the route is an OpenAI model with persistent reasoning (`gpt-6.3-astra`),
the Responses adapter sets `reasoning.experimental.persistent.deadline: "24h"`,
adds the hosted `clock`, leaves effort unset, uses `background: true`, and
renews past 24 h with a `configuration_update`. Plan, wait/wake, checkpoints,
reports, resume and the pre-execute deadline policy stay with the Mission.

Gap today: the adapter only sends `reasoning: { effort, summary: 'auto' }`
(`openai-responses.ts:139`) and keeps no encrypted reasoning. Stateless replay
needs `include: ['reasoning.encrypted_content']` and a provider-scoped durable
field on `assistant/message` (for example `providerState.openaiResponses:
{ responseId, encryptedReasoning[] }`) that only this adapter reads and every
other adapter and `renderToolResult` ignore. A long `mission_wait` ends the
response; the wake starts a new turn (which renews the deadline).

## 7. Packages and phases

`packages/mission/`, each a separate role:

- `mission`: Service Definition (`ctx.missions`, `mission/*` events, fences).
- `mission-driver`: Provider (rounds, wait/wake effects, resume, leases).
- `mission-deadline`: Consumer of `ctx.missions`, the `tools/pre-execute`
  guard and pacing policy.
- `tool-mission`: Consumer (model tools).
- `mission-reports`: Consumer of `ctx.missions` (reads state, writes
  `mission/report` through it); it does not depend on `mission-driver`.

Phases:

1. Mission core: events and fences, driver, `mission-deadline` guard + pace,
   durable `finishedAt` + stamp in `renderToolResult`, `latest_reminder`.
2. Plan + reports.
3. Sleep and wake: `mission_wait`, session `run.wake`, CI/PR signals, box
   pause, restart resume with the §4.4 rules.
4. ChatGPT path (encrypted reasoning field, renewals).
5. Screens (with the interface work).

## 8. Decisions (Ocean Rain, PR #139 review, 2026-12-16)

1. After a restart, continue conditionally: when a wake is due or
   `findInterruptedTurn().safe`, guarded by the durable crash-loop check;
   `blocked: needs-you` when uncertain calls are present.
2. Reports at 15 min / 1 h / 4 h, only when a step or round ran since the
   previous report.
3. The name is **Mission**.
