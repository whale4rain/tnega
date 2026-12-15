# Persistent mode (Mission)

Status: design for review, 2026-12-15. Nothing here is built yet.

**Thesis.** Persistence is a loop outside the model, not a better goal. A
persistent mode is a **Mission**: one durable record per Session (objective,
done check, deadline, budget, plan) and a **driver** that runs rounds, sleeps,
wakes, checkpoints and reports on the server, with or without a window open.
The model plans, works and reads the clock.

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

Goal mode is a `while` loop inside the HTTP run handler
(`packages/host/src/runs.ts`, `runResidentTurn`): 5 rounds, no time, lives as
long as that request and process. Parts that already exist: durable Session
log and inbox, crash repair + recovery nudge (`packages/agent/src/recovery.ts`),
`ctx.effects` + `run.wake` (Project routines), `ctx.leases`, boxes that pause
when idle, compaction with indexed summary + `recall`, the memory folder, the
loop guard, unattended limits, the `now` tool (Projects only), and the Responses
API adapter (`packages/llm/src/openai-responses.ts`).

## 3. Time on DeepSeek (live, deepseek-flash, 2026-12-15)

DeepSeek's API has no clock, deadline or persistent mode.

- Asked the time without tools: 2/3 said it cannot know, 1/3 invented a date.
- "I need this by 17:30, is there time?" with a `clock` tool: called it 3/3.
- Pacing: audit 40 items in "10 minutes in total", each read 0.5–3 simulated
  minutes, 2 runs per variant. Elapsed at the final report:
  - no time given: 71 and 60.5 min
  - elapsed/remaining appended to tool results: 9 and 8.5 min
  - same text as a separate user-role notice: 9 and 60.5 min
  - With "each read takes about 1 minute" in the prompt, all variants
    stopped at 8–9 min (the model counts steps).
  - Prompt cache hit 70–88 % in all variants.

Script: project files `reports/persistent-mode/data/time-test.py`.

Conclusion: make `clock` a builtin, append elapsed/remaining to the tail of
tool results, and let the driver enforce the hard stop.

## 4. Design

State is Session events, so replay, fork and the server agree:

```
mission/start      { id, objective, doneCheck?, deadline?, budget?, cadence, policy }
mission/change     { id, revision, status: active|waiting|paused|blocked|expired|done, reason? }
mission/plan       { id, revision, tasks: [{ id, parent, title, status, weight, note }] }
mission/wait       { id, until?, on?: ci|pr-review|subagents|message, note }
mission/report     { id, level, from, to, progress[], uncertainties[], userActions[] }
mission/checkpoint { id, round, planRevision, summarySeq, gitRef? }
```

- **Survive.** The round loop leaves `runs.ts` for a `mission-driver` plugin
  that reacts to turn end. On a server the next round is an effect
  (`mission.round`) owned by one node via `ctx.leases`; locally the same
  driver uses an in-process timer.
- **Schedule.** `mission_wait` ("until 14:00", "on CI", "on PR review")
  records `mission/wait`, ends the turn, lets the box pause, and schedules a
  `run.wake` (generalised from routines). Every wake has a hard timeout.
- **Checkpoint.** Each plan write and round end saves plan revision,
  compaction summary position and, in a box, a git ref. Plan and lessons live
  outside the transcript (`mission/*`, memory folder).
- **Resume.** At start the server continues Missions that were active or whose
  wake is due, after crash repair (`TOOL_OUTCOME_UNKNOWN` kept). Two restarts
  within 10 min mark it `blocked: crash-loop`. (Open choice, see §8.)
- **Report.** Level 0 every 15 min of work, rollups at 1 h and 4 h, as a side
  request reusing the agent's messages with a trailing system instruction (the
  background-compaction trick). Only blocked or done asks for attention.
- **Stop.** Driver counts time and spend from durable events (waits count).
  80 %: "wrap up" in the next tool result. 100 %: step-budget nudge, final
  report, `expired`; the user can extend. Loop guard still stops stalls.

Rules: the driver owns continuation (the model only via `mission_wait`); done
runs `doneCheck` when given; a person's message pauses the next queued round;
one Mission per Session (parallel work = Project threads); nothing that needs
approval is approved while unattended (it becomes `blocked: needs-you`).

## 5. What the model sees

The prompt frame is rebuilt only at compaction, so Mission state never goes in
the system prompt. It arrives at the tail:

- Tools: `mission_plan`, `mission_update`, `mission_next`, `mission_wait`,
  builtin `clock` (deferred catalog when no Mission).
- Round message: objective, round, elapsed/remaining, budget used, top
  unfinished tasks, what woke it.
- Tool-result tail while a deadline is set:
  `[time 3h12m of 8h · 61% · wrap up at 6h24m]`, at most every few minutes.

## 6. ChatGPT / OpenAI models

When the route is an OpenAI model with persistent reasoning (`gpt-6.3-astra`),
the Responses adapter sets `reasoning.experimental.persistent.deadline: "24h"`,
adds the hosted `clock`, leaves effort unset, uses `background: true`, keeps
encrypted reasoning items for stateless replay, and renews past 24 h with a
`configuration_update`. The harness clock and tail stamps turn off; plan,
wait/wake, checkpoints, reports and resume stay with the Mission driver. A long
`mission_wait` ends the response; the wake starts a new turn (which renews the
deadline).

## 7. Packages and phases

`packages/mission/`: `mission` (Service Definition, `ctx.missions`),
`mission-driver` (Provider), `tool-mission` (Consumer), `mission-reports`.
`clock` becomes a builtin; `@tnega/goal` maps old goals to Missions.

1. Mission core: events, driver off the HTTP handler, builtin clock, deadline
   and wrap-up, goal migration.
2. Plan + reports.
3. Sleep and wake: `mission_wait`, session `run.wake`, CI/PR signals, box
   pause, restart resume.
4. ChatGPT path.
5. Screens (with the interface work).

## 8. Open choices

1. After a server restart, does an active Mission continue by itself?
   Proposed: yes, with the crash-loop guard (dsh: no).
2. Report cadence: 15 min / 1 h / 4 h (proposed) or 1 h / 1 day.
3. Name: "Mission" (proposed) or keep "Goal" for users.
