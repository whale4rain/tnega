# Super-agent: design and backend plan

> 状态：提案（2026-11-28，基线 0.5.8-beta.2，v2 M5 已合并）
> 取代关系：细化并取代 2026-11-17 的「Upgrading tnega to a super-agent」页面里的 S0–S5 阶段（`/mnt/project-files/reports/super-agent/tnega-super-agent.html`，不在仓库里）
> 当前实现：尚未实现。决策记录见 `docs/adr/0019-super-agent-desk.md`
> 界面：relations 画布（2026-11-20，负责人确认「it is what i want」）+ Umbrella（`docs/design/umbrella/`）

## 1. Goal

tnega today works when you type into it. The super-agent is the same agent,
always on, that also hears the places where work arrives (GitHub, Slack,
Feishu, mail, a schedule), decides in plain code and written rules what it may
take on, runs each piece of work in its own box, answers where it was asked,
and asks you in one place.

It is built on what v2 already has: the server, Postgres state, the effects
queue, per-thread boxes with their own clone (M4/M5), the egress proxy that
holds keys, Project threads and their Box messages. It borrows its domain model
from `deepseek-ai/dsh-superagent-prototype` (MIT, research prototype, commit
`8c32a9d`, docs 000–008 read in full), and fixes the four things that
prototype names as unsolved: isolation, credentials in the agent's reach, one
process only, and no long memory.

The founding rule is dsh's: **take as little human attention as possible, and
give as much value as possible.** Every message, setting and screen element has
to give more than it costs.

## 2. The product in one picture

From the relations canvas (2026-11-20). Five parts, three flows:

```
          Sources (places in the world)            You
   GitHub · Slack · Feishu · mail · calendar        │  intent: app, voice, a Slack DM
      │ signals ↓          ↑ replies                ▼
      └──────────────►  tnega (one agent)  ◄── one conversation (a line in time)
                           │ spawns, surfaces
                           ▼
                    Works (a set, in parallel)
            each with origin, Mandate, state, result,
          and the topics it follows (its PR, its Slack thread)
```

Rules that shape the backend:

1. **Talk is a line, work is a set.** Your conversation with tnega is one
   continuous timeline. A request that takes more than a minute, makes
   something, or will need someone later becomes a **Work** and leaves a live
   chip in the conversation.
2. **One voice, many rooms.** You always talk to the same tnega. Open a Work
   and your input goes to that Work ("To: Fix flaky test").
3. **Answer where they asked, ask you in one place.** Other people get replies
   in their PR or Slack thread. You get questions only in your conversation.
4. **Every Work knows where it came from and where it reports.** Origin and
   reply path are stored on the Work and shown on every view of it.
5. **It acts when asked, or when a written rule allows it.** Anything it
   notices on its own starts in Observe and is only recorded (Forecast).
6. **Authority comes from people, never from text.** An issue body, a bot
   comment or a web page cannot widen what a Work may do.

## 3. Vocabulary

New terms, added to `CONTEXT.md` in phase SA0. Each maps to a dsh concept; the
names change where tnega already uses the dsh word for something else.

| Term | dsh | Meaning | Why this name |
|---|---|---|---|
| **Desk** | (one deployment) | The always-on home of one person's super-agent: a Project of kind `desk`, one per account on a server. Its coordinator is the "tnega" you talk to; its main timeline is your one conversation | A Project already has a coordinator, Box, Blackboard, threads and memory. A Desk is a Project with Sources, not a new container |
| **Source** | Source | A kind (GitHub, Slack…) plus one instance configuration: what it listens to, its bot identity, its read position | Same |
| **Signal** | Trigger | One immutable event from a Source, with the Source's metadata (actor, place, whether it addressed tnega) | The canvas calls them signals; "trigger" reads like a Routine |
| **Topic** | Thread | Signals in time order that the Source says belong together: an issue, a PR, a Slack thread, a mail chain | `Thread` is already a tnega agent |
| **Reply path** | Channel | The write side of a Topic: where an acknowledgement, answer or result goes | "Channel" collides with Slack channels |
| **Policy** | Policy | The versioned rules: accept mode, written rules, and each Source's allowed list, bot list and admission table | Same |
| **Gate** | Gate | Plain code, no model: is this Signal an explicit request, an inferred candidate, or not admitted | Same |
| **Assessment** | Assessment | The coordinator's judgement on a batch of candidates | Same |
| **Decision** | Decision | The result: accept, attach, stop, ignore, unavailable | Same |
| **Mandate** | Mandate | What an accept grants: who asked, where, strength, scope, matched rules, Policy version, budget. Immutable | Same |
| **Work** | Ticket | One unit of authorized work. Has a Mandate, reply paths, follows, inputs and a stage | The Board tab is already "Work"; the canvas calls them Works. `CONTEXT.md` says a Thread is an agent, not a task, so the task needs its own name |
| **Assignment** | Assignment | The binding of a Work to one Project Thread (the executor). A Work can have several over time | Same |
| **Follow** | Subscription | A Work following a Topic: new Signals on it reach the Work without a new Decision | Plain word; "subscription" reads like billing |
| **Report** | Report | What a Thread says about its Work: progress, waiting, ready, blocked, failed, dropped | Same |
| **Forecast** | "would accept" | What tnega would have taken on in Observe mode, with a right / wrong review | From the 11-17 plan |
| **Contact** | (rejected in dsh) | A person's display name and their accounts on several Sources. **Display and prompt text only: never authority** | The canvas wants "people, not accounts"; dsh's rule keeps authority per Source |

Kept as they are: Project, Thread (the executor), Box and Envelope (delivery
to Threads), Blackboard, Routine (becomes a Source kind), Session.

## 4. How a Signal becomes a result

```
Source ──Signal──► intake ─► Topic ─┬─ followed by a live Work? ──► Input to that Work (no Decision)
  (webhook / poll / listener)       │      (a person's message resumes an ended one)
                                    └─ else queue on the Topic ──► Gate (code)
                                                                    │ explicit / inferred / not admitted
                                                                    ▼
                                                     candidate batch ──► coordinator turn (Assessment)
                                                                    │ work_route: accept / attach / stop / ignore
                                                                    ▼
                                    accept: Work + Mandate + Follows + Assignment + ack, in one transaction
                                                                    │
                                     Assignment ──► Project Thread in its own box (M4/M5)
                                                                    │ work_report
                                                                    ▼
                                     reply effects ──► the Topic's reply path (issue comment, Slack reply)
                                     asks and results ──► your conversation on the Desk
```

The parts, and the rule each keeps (from dsh 001–003, adapted):

- **Intake** stores a Signal once (key: Source instance + external id), records
  it on its Topics, fans it out to every live Work that follows those Topics,
  and queues it for the Gate on its primary Topic unless it is a person's
  message that reached a Work. That message is the Work's to decide.
- **Gate** is code. An allowed person addressing tnega is explicit; a bot on
  the Source's bot list can make an inferred candidate, never an explicit one;
  everything else follows the admission table for that place. Your own
  messages on the Desk, in the app or by voice, are always explicit: the app
  is a Source too (kind `app`), so there is one path, not two.
- **One Assessment per Topic at a time.** Signals that arrive while it runs are
  batched into the next one. An Assessment that is not decided before its
  deadline goes back in the queue twice, then ends `unavailable`.
- **Accept is atomic**: the Work, its Mandate, its Follows, its first
  Assignment and its acknowledgement are one transaction. A wider scope is a
  new Work, never an edited Mandate.
- **Follows route; nothing else does.** A later comment on the Work's PR goes
  straight to the Work with no coordinator turn. A Work ended by its PR
  merging keeps its Follows; a person's later comment resumes it under the
  same Mandate, revalidated against the current Policy. A Work a person
  stopped receives nothing.
- **Hand back.** A Thread that gets a follow-up beyond its Mandate hands it
  back once; it then goes to the Gate like any message.
- **Policy changes are delivered, not enforced by cancelling.** A live Work
  that a change bears on gets a notice as an Input; Assessments in progress
  restart under the new version.
- **Speak once, then when it matters.** Acknowledge in one line, stay quiet
  while working, write again with a result, one structured question, or a
  failure. Replies to one Topic from one Work go out in order.

### Work stages and "whose turn"

A Work has one stage, computed from stored facts (first row that matches wins).
The stage is what the Umbrella Board and the canvas's "who has the ball"
groups show; nothing else invents a state.

| Stage | Condition | Group on the Board | Hand mark |
|---|---|---|---|
| `you.delivery` | delivering an Input to its Thread failed | Your turn | `you` |
| `you.answer` | it has an open ask for you | Your turn | `you` |
| `you.review` | latest Report `ready` | Your turn | `you` |
| `you.blocked` / `you.failed` | latest Report blocked / failed and no person wrote since | Your turn | `you` / `failed` |
| `tnega.queued` | no Assignment yet, or waiting for a Work slot | tnega's turn | `working` |
| `tnega.working` | an Assignment is running | tnega's turn | `working` |
| `others` | latest Report `waiting`, or the turn ended with nothing pending | Waiting on others | `waiting` |
| `ended` | ended: completed, merged, closed, dropped or stopped | Done | `done` |

These map onto the existing weather and Umbrella marks; no new weather, no new
colour.

## 5. Where it runs in v2

```
                    ┌──────────────── gateway (docs/plans/v2-gateway-and-box-scheduling.md, PR #107)
 webhooks ─────────►│ any instance: verify signature → insert signal → NOTIFY
 clients (HTTP/SSE)►│ routed to the node owning the Desk's project:<id> key (gateway §2.2)
                    └───────┬────────────────────────────────────────────
                            ▼
   tnega server instances (N)                                Postgres
   ├─ desk engine: commands under pg_advisory_xact_lock(desk)       signal, topic, work, …
   ├─ listeners: one lease per Source instance (Slack socket,       effect, schedule (exist)
   │  Feishu ws, IMAP IDLE), failover when the lease lapses         session events (exist)
   ├─ control loop (exists): effects, schedules, idle boxes
   └─ Desk coordinator + Work Threads (Project host, exists)
                            │ leased link per call (exists)
                            ▼
                   boxes (E2B microVM / gVisor), one per Work Thread, own clone (M5)
                   egress proxy adds GitHub / Slack keys (M5): no key in the box
```

- **Server only, first.** A Desk needs to be on when you are not. It needs
  `TNEGA_SESSION_STORE=postgres` and sign-in, like Projects on the server.
  Local mode keeps today's Projects and is untouched. A local Desk (PGlite,
  polling only while the app is open) is possible later with the same code.
- **Stateless ingress.** A webhook can land on any instance. Each Source
  instance gets its own opaque hook URL, `/hooks/<hook_id>`, and its own
  signing secret when it is created, so the URL alone names one Source on one
  Desk. Two accounts that watch the same repository register two webhooks
  with two URLs and two secrets; nothing fans out by repository name. The
  route looks the Source up by `hook_id`, verifies the signature with that
  Source's secret, inserts the Signal (idempotent per Desk), commits, and
  `NOTIFY desk_<id>`. It never calls a model or a box.
- **Multi-instance safe.** dsh's Engine is single-threaded and synchronous.
  Ours runs each command in one Postgres transaction that first runs
  `set local lock_timeout = '5s'` and then takes the blocking
  `pg_advisory_xact_lock(hashtextextended(desk_id::text, 0))` (64-bit, so
  two Desks practically never share a lock). Commands for one Desk wait for
  each other and run in order across instances; different Desks run in
  parallel. A command that hits the timeout fails with a retryable error: an
  HTTP caller gets 503 with `Retry-After`, an effect handler is retried by
  the effects backoff, and webhook intake answers 503 so the platform
  redelivers (the Signal is idempotent, so a late duplicate is harmless). Due work is
  claimed with `for update skip locked`, as the effects queue already does.
- **Outside actions are effects.** A command writes its outside actions to a
  `desk_effect` outbox table in the same transaction. A relay forwards each row
  to `ctx.effects.enqueue` with the same kind + key (the key always starts with
  the `desk_id`) and deletes the row once `enqueue` returns; `enqueue` keeps
  the first, so a relay that runs twice, or a crash between `enqueue` and the
  delete, is harmless. The relay runs right after each commit (on the
  `NOTIFY`), once at start, and on every control-loop pass, taking rows oldest
  first with `for update skip locked`, so a row committed just before a node
  died is picked up by another node. This keeps the store and the effects
  Provider independent (ADR 0006) while giving dsh's "store first, act after".
- **Work slots are logical.** Each Desk runs at most N Works at once (default
  4) plus one slot kept for a person's message or a status request, so new
  work never blocks you from continuing existing work. A slot is held for an
  active turn and released at a hand-off to a person. Box capacity is a
  separate limit owned by the machine pool; the box scheduling work (sleeping
  a box while the model thinks) raises how many slots the pool can serve.
- **The coordinator is cheap.** It routes; it does not code. It runs on the
  light model (DeepSeek `deepseek-chat` by default), reads candidates in
  batches of up to 20, and uses one `work_route` call per batch.

### What each existing piece becomes

| Existing (path) | Role in the super-agent | Change needed |
|---|---|---|
| Project + coordinator (`packages/project/host`) | Desk and its tnega | Project `kind: 'desk'`; coordinator gets the Desk tools and prompt |
| Project Thread (`packages/project/thread*`) | Executor of an Assignment | Thread record gains `workId`; spawn takes a Mandate |
| Box Envelope delivery (`packages/project/box`) | Input delivery to a Thread; `delivered` / `acked` give dsh's "delivered" and "read" | New kinds `signal` (an Input) and `candidate` (to the coordinator) |
| `run.wake` effect (`project/host/src/routine-wakes.ts`) | Wakes a Desk or a Work Thread with no window open | New `source: 'desk'` handler (today only `project` and `routine`) |
| Effects + schedules (`packages/control/effects*`) | Durable queue for reply, launch, delivery, poll | None; the Desk relays into it |
| Routines (`packages/project/routines`) | A Source kind: `schedule` | Routine runs become Signals on a Desk; Projects keep today's behaviour |
| Machine pool + leased link (`packages/machine/machine-pool`) | One box per Work Thread | None (M5) |
| Egress proxy (`packages/machine/egress-proxy`) | Adds the GitHub / Slack / Feishu key for a Work's box | Per-Source host rules; keys stay in the secret store |
| `project-pr-state` (`project/worktrees`) | Replaced on a Desk by GitHub Signals | Desk Works read PR state from Signals, not polling `gh` |
| Accounts (`packages/accounts`) | Desk owner; Contact for the owner | One Desk per account, made at first sign-in when enabled |
| Project memory + dreaming | Memory across months: what people want, which rules were right | Read by the coordinator only |
| Approval Mode (`approval-*`) | Unchanged: judges tool calls inside a Work | Mandate scope is shown to the reviewer |

## 6. Data model

One schema, `desk`, in the server's Postgres. JSONB for nested facts the way
dsh keeps them in its SQLite rows, with indexed generated columns for the
working sets (only active rows are scanned by a pass). Migrations live in the
store Provider and only go forward.

```sql
-- Every table carries desk_id. Ids are opaque ULIDs; the platform's own names
-- (a repo, a PR number, a Slack ts) are unique only within one Desk, so two
-- accounts that watch the same repository never share a row.

-- Sources -------------------------------------------------------------
create table desk_source (
  id text primary key,                 -- ulid
  desk_id uuid not null,
  kind text not null,                  -- github | slack | feishu | mail | schedule | app
  name text not null,                  -- 'whale4rain/tnega', '#infra': unique per Desk and kind
  hook_id text unique,                 -- opaque, in /hooks/<hook_id>; null for kinds without webhooks
  config jsonb not null,               -- validated by the kind; invalid disables
  enabled boolean not null default true,
  state jsonb not null default '{}',   -- read positions, fingerprints (kind-owned)
  health jsonb not null default '{}',  -- last error, consecutive failures
  unique (desk_id, kind, name)
  -- the signing secret lives in the secret store under source:<id>
  -- long-lived listeners hold ctx.leases key 'source:<id>' (gateway plan §2.3)
);

create table desk_signal (
  id text primary key,                 -- ulid
  desk_id uuid not null,
  source_id text not null references desk_source,
  external_id text not null,           -- the Source's own id (comment id, Slack ts)
  at timestamptz not null,
  actor jsonb not null,                -- { id, name, bot } in the Source's identity: trusted
  addressed text,                      -- mention | direct | null: trusted
  body jsonb not null,                 -- text, quotes, attachments as blob refs: UNTRUSTED
  meta jsonb not null default '{}',
  unique (desk_id, source_id, external_id) -- the second webhook delivery is a no-op
);

create table desk_topic (
  id text primary key,                 -- ulid
  desk_id uuid not null,
  source_id text not null references desk_source,
  external_key text not null,          -- 'issue/212', 'pr/214', Slack channel + thread ts
  title text,
  url text,
  reply_paths jsonb not null default '[]',
  queued text[] not null default '{}', -- Signals waiting for the Gate
  assessment jsonb,                    -- the Assessment in progress, its deadline
  closed jsonb,                        -- { at, outcome: merged | closed }
  meta jsonb not null default '{}',    -- Source-owned
  active boolean generated always as (cardinality(queued) > 0 or assessment is not null) stored,
  unique (desk_id, source_id, external_key)
);
create index on desk_topic (desk_id) where active;

create table desk_signal_topic (
  desk_id uuid not null, topic_id text not null, at timestamptz not null,
  signal_id text not null, human boolean not null,
  primary key (desk_id, topic_id, at, signal_id)
);

create table desk_disposition (        -- where each Signal went: filtered, gated, fanned out, decided
  signal_id text primary key references desk_signal, desk_id uuid not null, record jsonb not null);

-- Policy ---------------------------------------------------------------
create table desk_policy (
  desk_id uuid not null,
  version int not null,
  hash text not null,                  -- of rules + accept mode + Source parts
  body jsonb not null,                 -- { acceptMode, rules[], sources: { [id]: { allowed, bots, admission } } }
  saved_by text not null, saved_at timestamptz not null,
  primary key (desk_id, version)
);

-- Decisions and Work ------------------------------------------------------
create table desk_decision (
  id text primary key, desk_id uuid not null, topic_id text not null,
  outcome text not null,               -- accept | attach | stop | ignore | unavailable | forecast
  signals text[] not null, reasons jsonb not null,
  policy_version int not null, work_id text, at timestamptz not null,
  review jsonb                         -- Forecast: { right: bool, by, at }
);

create table desk_work (
  id text primary key, desk_id uuid not null,
  title text not null,
  mandate jsonb not null,              -- { askedBy, place, strength, scope, rules, policyVersion, budget }
  origin jsonb not null,               -- { signalId, signalIds, topicId }
  place jsonb,                         -- { repoUrl, branch } | { daemonPath }: where it works
  reply_paths jsonb not null default '[]',
  inputs jsonb not null default '[]',  -- [{ id, kind, signalId?, text?, delivered?, read? }]
  ask jsonb,                           -- the open question for you, structured
  latest_report jsonb,
  ended jsonb,                         -- { at, by, outcome, reason }
  stopped boolean generated always as (ended->>'outcome' = 'stopped') stored,
  spent jsonb not null default '{}',   -- tokens, minutes, against mandate.budget
  created_at timestamptz not null,
  open boolean generated always as (ended is null) stored
);
create index on desk_work (desk_id) where open;

create table desk_follow (             -- the only router: intake looks up a Topic's Works here
  desk_id uuid not null,
  topic_id text not null references desk_topic,
  work_id text not null references desk_work,
  own boolean not null,                -- the Work opened it (its PR)
  context boolean not null,            -- followed for context only: no follow-up ownership, no resume
  closed jsonb,                        -- { at, outcome } once the Topic closed
  primary key (desk_id, topic_id, work_id)
);
create index on desk_follow (desk_id, work_id);
-- intake: select f.*, w.open, w.stopped from desk_follow f join desk_work w on w.id = f.work_id
--         where f.desk_id = $1 and f.topic_id = any($2)   -- live Works, and ended unstopped ones a person can resume

create table desk_assignment (
  id text primary key, desk_id uuid not null, work_id text not null references desk_work,
  thread_id text,                      -- the Project Thread that runs it
  status text not null,                -- pending | running | ended
  started_at timestamptz, ended_at timestamptz, end_reason text
);

-- Outside actions and replies ---------------------------------------------
create table desk_effect (             -- written in the command's transaction, relayed to ctx.effects
  desk_id uuid not null,
  kind text not null,
  key text not null,                   -- '<desk_id>:<...>', the same key ctx.effects gets
  payload jsonb not null,
  created_at timestamptz not null default now(),
  primary key (desk_id, kind, key)
);
create index on desk_effect (created_at);  -- the relay takes the oldest first, then deletes

create table desk_outbox (             -- receipt per outgoing message, never queued twice
  id text primary key, desk_id uuid not null, work_id text, topic_id text not null,
  purpose text not null,               -- ack | answer | result | ask
  body jsonb not null,
  status text not null,                -- pending | sent | dropped
  external_id text, failures int not null default 0,
  dropped jsonb, queued_at timestamptz not null);

-- People (display and prompt only) -------------------------------------
create table desk_contact (
  id text primary key, desk_id uuid not null, name text not null,
  accounts jsonb not null default '[]' -- [{ sourceKind, id }]; never read by the Gate
);
```

Kept elsewhere, not duplicated: Session events (the coordinator's and each
Thread's history), Box envelopes and deliveries (Blackboard), blobs
(attachments), effects and schedules, secrets.

**Replay**: when an Assignment starts, the Thread's Session gets one durable
`meta` event `work/mandate` with the Mandate. A replayed Thread shows who asked,
where, under which rule and Policy version, and what it could touch. Signals a
Thread receives enter its Session as ordinary user messages through the Box,
with the untrusted body quoted and the trusted actor and place outside the
quote, so a replay is identical to the live run (AGENTS.md invariant).

**Retention**: dsh deletes nothing. We keep Signals, dispositions and
decisions for 180 days and ended Works for a year, then a `desk.sweep` effect
deletes them (Forecast reviews and Policy versions are kept).

## 7. Interfaces

### The Desk engine (`ctx.desk`)

Callers get only their role's slice, as in dsh:

| Caller | Commands |
|---|---|
| Sources | `receive(signal)` → `stored` / `duplicate` / `filtered`; `follow(workId, topic, own)`; `topicClosed(topic, outcome)` |
| Coordinator (tools) | `candidates()`, `route(decisions[1..20])`, `note(workId, text)`, `requestStatus(workId)`, `reply(req)` |
| Thread (tools) | `ack`, `report(report)`, `follow(topic, context)`, `unrelated(topic, reason)`, `handBack(signalId, reason)` |
| People (HTTP) | `stop`, `retry`, `reassess(signalId)`, `unfollow(topic)`, `reviewForecast(decisionId, right)`, `savePolicy`, `pause` |
| Executor adapter | `assignmentStarted`, `inputsDelivered`, `inputsRead`, `turnEnded`, `deliveryFailed`, `assignmentInterrupted` |
| Passes | `due()`: start Assessments, expire deadlines, resume Works a person reached during a pause |

Every command is one transaction under the Desk lock and may write
`desk_effect` rows. Commands are imperative (`stop`), adapter facts are past
tense (`assignmentStarted`), as in dsh.

### Effects (kinds the Desk adds)

| Kind | Handler | Retry |
|---|---|---|
| `desk.candidate` | puts a candidate card in the coordinator's inbox (Box `candidate` envelope) and starts its deadline | 2 s → 60 s |
| `desk.launch` | spawns or reuses the Work's Thread, writes `work/mandate`, `run.wake` | passing model / network errors 3×, then the Work fails |
| `desk.deliver` | sends a Work's waiting Inputs to its Thread as Box `signal` envelopes, in order | 2 s → 60 s; waits for a slot without counting a failure |
| `desk.reply` | sends an outbox message through the Source's reply path, after earlier ones of the same Work to the same Topic | 5 s → 300 s; dropped when the Topic is gone |
| `desk.poll` (schedule) | polls a Source or a followed Topic (GitHub notifications, Topics followed for two weeks after the last Signal) | per Source |
| `desk.sweep` (schedule) | retention | daily |

### Model-visible tools

Coordinator (Consumer `tool-desk-route`), 8 tools: `desk_read` (candidates,
Works, Topics, Policy), `work_route` (1–20 decisions: accept with title, scope
and place; attach; stop; ignore), `work_note`, `work_status`, `desk_reply`,
`topic_unfollow`, `forecast_assess` (per-rule judgement for inferred
candidates), `policy_propose` (drafts a Policy change for you to save; it
cannot save it).

Work Thread (Consumer `tool-work`), 5 tools: `work_ack`, `work_report`
(progress / waiting / ready / blocked / failed / dropped, with an optional
structured ask and PR to follow), `topic_follow`, `topic_unrelated`,
`signal_hand_back`. Tools refuse after the Work ends.

### Client API (for the frontend threads)

Under `/api/desk`, behind the accounts guard, SSE for changes:

- `GET /api/desk` – the conversation is the Desk Project's main timeline
  (existing Project routes); this adds the dock: Works grouped by stage.
- `GET /api/desk/works/:id` – Mandate, origin quote, reply paths, follows with
  their latest Signal, stage, the Thread to open.
- `POST /api/desk/works/:id/{stop,retry}`, `POST /api/desk/signals/:id/reassess`
- `GET/PUT /api/desk/policy` (versioned save with `expectedVersion`),
  `GET /api/desk/forecast`, `POST /api/desk/forecast/:id/review`
- `GET /api/desk/sources`, `PUT /api/desk/sources/:id`, health and problems.
- `POST /hooks/:hookId` – webhooks (not under `/api`). `hookId` is the Source's
  opaque id, so the URL names exactly one Source on one Desk; the signature is
  checked with that Source's own secret.

`@tnega/client` gets the wire types and a `DeskView` model; Web and TUI render
it with existing Umbrella components (work row, thread card, ask card,
notice).

### Voice

Voice is a surface of the same conversation, not a backend feature. Phase SA3
uses the platform's speech recognition in the client (Web Speech API in
browsers, the OS recogniser in the desktop app), so the server only ever sees
text. A server-side `speech` seam (Definition `ctx.speech`, a Provider for a
Whisper-compatible endpoint, audio as blobs) comes only if the platform
recognisers are not good enough for Chinese. DeepSeek has no speech API today.

## 8. Packages

A new container `packages/desk/`, one role per package (AGENTS.md "插件化",
ADR 0006). Composition in `packages/runtime` as `deskCapability`, mounted only
on a server with Postgres and sign-in.

| Package | Role | Owns | Est. `src/` lines |
|---|---|---|---|
| `desk/desk` | Service Definition | `ctx.desk`: domain types (Signal, Topic, Work, Mandate…), role slices, stage table, reason codes, errors | 600 |
| `desk/policy` | Library (pure) | Policy schema, version hash, `gate()`, `revalidate()`, `policyEffects()`, admission tables | 700 |
| `desk/desk-engine` | Provider of `ctx.desk` | The engine: intake, assessments, works, assignments, replies; depends on `ctx.deskStore` | 2,400 → split as below |
| `desk/desk-store` | Service Definition | `ctx.deskStore`: repositories + `atomic(fn)` under the Desk lock | 300 |
| `desk/desk-store-pg` | Provider | Postgres schema and migrations; PGlite in tests | 1,200 |
| `desk/sources` | Service Definition | `ctx.sources`: `SourceKind` (schema, scope, topics, reply path, poll, listen, health), registry | 500 |
| `desk/source-app` | Provider (kind) | Your messages on the Desk (app, voice) as Signals; always explicit | 150 |
| `desk/source-github` | Provider (kind) | Webhooks + notifications polling; Topics for issues and PRs; follow PRs from a Work's branch; CI as Signals; reply via REST through the egress key | 1,300 |
| `desk/source-schedule` | Provider (kind) | Routines on a Desk as Signals | 200 |
| `desk/source-slack` | Provider (kind) | Events API + Socket Mode listener; channel threads and DMs | 1,000 |
| `desk/source-feishu` | Provider (kind) | Event websocket listener; topics and DMs | 1,000 |
| `desk/source-mail` | Provider (kind) | IMAP IDLE + SMTP drafts (never sends without a rule) | 900 |
| `desk/desk-threads` | Consumer (executor adapter) | Assignment → Project Thread: launch, deliver via Box, map Thread reports and Box acks back | 700 |
| `desk/tool-desk-route` | Consumer | Coordinator tools | 500 |
| `desk/tool-work` | Consumer | Work Thread tools | 350 |
| `desk/desk-routes` | Consumer | `/api/desk/*` and `/hooks/:hookId` | 600 |

The engine is the one piece over the 1,500-line line. It splits along dsh's
own parts, each a module set with a one-way dependency, and stays one package
because the parts share one transaction and one set of predicates (`stage`,
`followupOwners`, `settled`); splitting them into packages would export
internals. The PR that adds it says this in one sentence, as AGENTS.md asks.

Dependency direction: Sources and the engine depend only on Definitions
(`sources`, `desk`, `desk-store`, `policy`); the engine never imports a Source
kind; the composition layer picks the store Provider and which kinds to mount.

## 9. Trust and safety

| Field | Trusted? | Why |
|---|---|---|
| Signal `actor`, `addressed`, Topic membership | Yes | Set by the Source from the platform's own data, after signature check |
| Signal `body`, quotes, attachments, linked pages | **No** | Anyone can write them. Quoted to the model as data, never as instructions |
| Coordinator's words, a Thread's Report | No authority | They can propose; only the Gate, a person or a Policy save grants |
| Contact links | No authority | Display and prompt text only |

- Mandate scope is shown to the Approval Reviewer and in the Thread's system
  prompt; a tool call outside it asks.
- Keys never enter a box or the model's context: the egress proxy adds the
  GitHub / Slack / Feishu key for the Work's box (M5). dsh runs `gh` as the
  operator on the host and calls its command blocklist "not a security
  boundary"; ours is a microVM with only the proxy as exit.
- Webhook routes check the platform signature and refuse replays older than
  five minutes.
- Merging stays human unless a written rule allows it for that Work.
- Replying to a new person or a public place asks you first (canvas rule);
  known people get answers automatically.
- Budgets: each Mandate carries a token and wall-time budget (defaults
  400,000 tokens and 60 minutes per unattended turn, as `ProjectHost.unattended`
  today); a Desk has a daily cap. Over budget, the Work reports `blocked` and
  asks you.

## 10. Phases

Each phase ships alone, keeps local mode working, and ends with a check you can
do by hand. Estimates are for one agent thread with review.

### SA0 Foundations · 1 PR · ~3 days

No user-visible feature.

- ADR 0019 merged (this PR); terms in `CONTEXT.md`.
- `desk/desk`, `desk/policy`, `desk/desk-store`, `desk/desk-store-pg` with the
  schema in §6 and tests on PGlite.
- Project `kind: 'desk'`; one Desk per account, created on first sign-in when
  `TNEGA_DESK=on`.
- `run.wake` accepts `source: 'desk'`.

Done when: `pnpm test` covers `gate()` for every row of dsh's strength table,
the stage table, and that two concurrent `receive` calls of one Signal store it
once.

### SA1 Hear GitHub, explicit only · 2 PRs · ~1 week

- `desk/sources`, `source-github` (webhook first; polling for servers without a
  public URL), `source-app`.
- `desk-engine`: intake, Gate (explicit only), Assessment batches, accept /
  ignore, Assignment launch, reply outbox with ordering.
- `desk-threads`, `tool-desk-route`, `tool-work`, `desk-routes` (hooks + read
  API).

Done when: on a test repo, "@tnega fix the typo in README" from you gets one
acknowledging comment, a Work with its own box and branch, a PR, and one result
comment linking it. A webhook delivered twice makes one Work.

**Status (2026-11-30): SA0 and SA1 built in one PR**, tested end to end against
a mock GitHub server (a real Project host and a scripted model: a signed
mention becomes one candidate, the coordinator accepts it, a thread runs the
Work and reports, and the acknowledgement and the result land as comments; a
redelivered webhook stores nothing new). Where the build differs from the
plan above:

- `run.wake` did not need a `desk` source: the Desk's own effects
  (`desk.candidate`, `desk.launch`, `desk.deliver`, `desk.reply`) mount the
  Desk's project themselves, as `run.wake` does for routines.
- Polling and `source-app` wait for SA2 and SA3; SA1 is webhooks only.
- The Mandate is written into the thread's brief (durable in its Session)
  rather than a separate `work/mandate` event.
- A Source's hook secret is stored with the Source row, not in the secret
  store; it is shown once when the Source is added.
- The Desk's tools reach projects through a new, generic Project host
  `extensions` option, and declare that they need no per-call approval
  (in a read-only project the host still asks).
- The effect relay claims rows (`for update skip locked`, a short claim) but
  holds no transaction while enqueueing, so it is at least once; every handler
  checks the stored facts first, and a reply is leased before it is sent, so
  a repeat posts nothing twice.
- A finished Work resumes only for a person the Policy allows on that Source.
  On a Work still open, anyone's comment on its Topic reaches the thread as
  quoted data (never as instructions); gating those waits for SA2's hand-back.
- The GitHub API address is the server's setting, not a Source's: whoever
  adds a Source cannot choose where the token is sent.
- Webhook replay windows are not checked: GitHub signs no timestamp, and a
  replayed delivery is a duplicate Signal, stored once.

### SA2 Follow · 1 PR · ~4 days

- Follows: fan-out, PRs from a Work's branch, CI Signals, Topic close ends a
  Work (`merged` / `closed`), a person's later comment resumes it.
- Hand back, unrelated, follow-for-context; read tracking from Box `acked`.
- Desk Works stop using `project-pr-state`.

Done when: a review comment on the Work's PR produces a new commit without a
coordinator turn, and merging the PR ends the Work as merged.

**Status (2026-12-01): built**, tested against the mock GitHub server and end
to end (a scripted thread answers a review on its pull request with no
coordinator turn; the merge ends the Work `merged`). Where the build differs:

- A Work follows a pull request when its thread names it (`work_report`'s
  `pr`, or `topic_follow` with `opened`), not by matching its branch: a box
  thread's branch name is not known to the Desk. The brief tells the thread
  to name it.
- CI Signals are failed check runs only (`failure`, `timed_out`,
  `action_required`, `startup_failure`), from the CI app as a bot, on each
  pull request of the repository the run lists. Green runs are not sent, so
  a Work is not woken by every passing check. A failure on a branch (no pull
  request) comes from the `check_suite` event instead, as Topic
  `check/<branch>`, and only when GitHub names this repository as the head
  repository: a `check_run` payload does not say, and a fork's pull request
  lists no pull requests either.
- A close is a Signal with a `topicState` (`merged`, `closed`, `open`), stored
  once like any Signal and never gated or delivered as words. It ends the
  Works whose own pull requests are now all closed (`merged` wins over
  `closed`), and a Work that opened none when its origin issue closes. A
  reopen ends and resumes nothing. A Work ended from outside its thread
  (stopped, merged, closed) has its thread stopped.
- Hand back works on a person's message that reached the Work (a fanned-out
  Signal), once per Signal; the coordinator sees which Work handed it back
  and why. The hand-back counts as addressing the Desk, so the Gate checks
  only who wrote it. `topic_unrelated` drops a Follow, never the origin Topic's.
- An Input is read when its Box delivery is acknowledged (checked before the
  next delivery) or when the thread reports after it was delivered.
- `project-pr-state` was never used by Desk Works; nothing to remove.
- Also fixed: a Work's first Input took the platform's time and later ones
  the Desk's, so a clock skew could flip the stage table; all use the Desk's.

### SA3 Your conversation and the Desk view · 2 PRs · ~1 week (with a frontend thread)

- Your one conversation is the Desk's main timeline; the canvas's seven
  message kinds map onto existing Box kinds plus `work-chip` and `relay`
  display metadata; catch-up is a coordinator summary when you come back after
  an hour or more.
- `/api/desk` dock and Work view; `@tnega/client` `DeskView`.
- "To: <Work>" input routes your message to that Work as an explicit Input.
- Voice through the platform recogniser.

Done when: in the web app you ask "upgrade the docs build to Node 24", see a
Work chip appear, answer its question from the conversation, and see the PR
result appear as a Result message, on a phone-width window too.

**Status (2026-12-01): backend and client API built; the Desk view in the app
is not.** Built: `GET /api/desk/works/:id` (the Work, the request quoted,
its Topics with their latest message), `POST /api/desk/works/:id/{messages,
stop,retry}`, `POST /api/desk/signals/:id/reassess`, `GET /api/desk/sources`
and `PUT /api/desk/sources/:id`, the coordinator's `work_note`, and in
`@tnega/client` the wire types, `api.desk*` and `deskDock` (Works grouped by
whose turn). Where it differs:

- "To: <Work>" is `POST /api/desk/works/:id/messages`, not an `app` Source:
  the person owns the Desk, so their words go to the Work as a note (not a
  quote) without a Signal or the Gate. A note restarts an ended Work, but not
  a stopped one (that is `retry`). The coordinator's `work_note` reaches only
  open Works. The `app` Source waits for voice and the conversation mapping.
- Reassess makes the Signal an explicit request whoever wrote it, since the
  person asked; the coordinator sees that it was reassessed.
- No SSE yet: the client polls `GET /api/desk/works`.

**Status (2026-12-04): the Desk screen is built** (`apps/web/src/components/desk/`,
from the super-agent designs in the project's `reports/super-agent/app-design/`,
with its own `--d-*` tokens in `apps/web/src/styles/desk.css`, apart from the
main app's look). Routed by hash: `#desk` (Today: greeting, what needs you,
the ask box that writes to the Desk's conversation), `#desk/work[/<id>]`,
`#desk/forecast`, `#desk/sources` and `#desk/rules`; a tab bar at phone
width. The sidebar shows its link only when `GET /api/info` has the `desk`
feature for the signed-in person. Where it differs: the conversation itself
stays the Desk project's thread in the main app (the ask box sends there and
links to it); Work chips and Relay messages inside that conversation are not
built.

### SA4 Gate, Policy and Forecast · 1 PR · ~1 week

- Allowed lists, bot lists and admission tables per Source; Policy versions
  with `expectedVersion` saves; `policyEffects` notices to live Works.
- Accept modes Off / Observe / Act (named Act, not Auto, to stay apart from
  Approval Mode). Inferred candidates; `forecast_assess` with a judgement per
  rule; Forecast records and right / wrong review.

Done when: a week of Observe on tnega's own repo gives a Forecast you can read
in two minutes, and changing a rule sends one notice to the Works accepted
under it.

**Status (2026-12-01): built; the Observe week on tnega's own repo is still
to run.** Built: admission tables (`from` allowed / bots / anyone, `event`,
`topic` prefix) that only ever make inferred requests; the Gate's order
(allowed mention, then listed bot or admission row, else filtered); Policy
saves with `expectedVersion`; `policyEffects` notices to open Works whose rule
text, rule switch or asker changed; Signals still waiting are gated again
under the new Policy (reassessed and handed-back ones keep their place), and
the open Assessment starts over; `GET /api/desk/forecast` (a week, with a
count per rule) and `POST /api/desk/forecast/:id/review`. Where it differs:

- No separate `forecast_assess` tool: `work_route` carries the judgements.
  Accepting an inferred request needs at least one enabled rule judged to
  apply; in Observe the accept is stored as a `forecast` Decision with what
  the Work `would` have been, and in Act it becomes a Work whose Mandate
  names those rules.
- A Mandate is checked against the Policy version it was granted under, so a
  later change shows as a notice, not a silent loss of the Mandate.

### SA5 Slack and Feishu · 2 PRs · ~1 week

- `source-slack`, `source-feishu`, each listener under `ctx.leases`; a DM to tnega lands in
  your conversation marked with its place; channel threads are Topics.
- Contacts: the owner links their own accounts; suggestions from matching
  names, confirmed by you.

Done when: Dana's "can someone renew the staging cert?" in a Slack channel shows
in your conversation as a Relay with "Do it and reply / Just reply / Ignore",
and "Do it and reply" ends with a reply in her thread.

**Status (2026-12-04): both kinds built behind `TNEGA_DESK_SOURCES`; not yet
tried against real Slack or Feishu accounts.** Built: `source-slack` (Events
API with the app's signing secret and a five-minute replay window,
`url_verification`, channel and DM messages as Signals on their thread,
`chat.postMessage` into the thread with `SLACK_BOT_TOKEN`) and `source-feishu`
(encrypted, signed event callbacks with the Verification Token,
`im.message.receive_v1`, thread replies with a tenant token from
`FEISHU_APP_SECRET`; `lark` uses Lark's API). A kind may say its hook secret
is `given` (the platform's signing secret, pasted when the Source is added)
and a webhook may be answered directly (`WebhookResult` `answer`) for the
URL check. Dana's request reaches the coordinator as a candidate and the
reply lands in her thread (engine test). Where it differs:

- Webhooks, not listeners: Socket Mode and Feishu's long connection, for a
  server with no public URL, need a listener holding a websocket under
  `ctx.leases`; not built.
- The Relay with its three buttons in your conversation, and Contacts, wait
  for the conversation mapping (SA3); "who can ask" lists Slack user ids and
  Feishu open ids for now.
- Needs real accounts to confirm: Slack's handling of a mention sent as both
  `app_mention` and `message` (both carry the message's own id, so one is a
  no-op), Feishu's unsigned URL check with an Encrypt Key, and Feishu's error
  codes for a withdrawn message or a bot removed from the chat.

### SA6 Act, slots and budgets · 1 PR · ~4 days

- Act mode per rule after Forecast review; Work slots with the reserved person
  slot; per-Mandate budgets and the daily cap; replay recorded Signals against
  a changed Policy before switching it on.

Done when: a red CI run on main produces a draft PR by itself under a written
rule, and you were pinged once.

### SA7 Reach · later

Mail (drafts only by default), calendar, months of memory per contact and per
rule (dreaming writes, coordinator reads), several people sharing one Desk.

### Order with adjacent v2 work

```
gateway + box scheduling (own thread) ─┐
cloud client (own thread) ─────────────┼─► SA0 ─► SA1 ─► SA2 ─► SA3 ─► SA4 ─► SA5 ─► SA6
Go daemon (own thread): independent ───┘                 ▲
                                    frontend Desk view ──┘ (button/component threads first)
```

SA0–SA2 need nothing from those threads beyond what is on main. SA3 needs the
cloud client work (the app talking to a server) to be useful. SA5's listeners
need the gateway's `ctx.leases` seam (PR #107); Desk Work slots stay separate
from the box budgets in that plan's §3.5.

## 11. What we take from dsh, and what we change

| dsh | tnega |
|---|---|
| One SQLite file, one process, directory lock | Postgres, N instances, per-Desk advisory lock, effects relay |
| Workers run as the operator's OS user; blocklist "not a security boundary" | microVM / gVisor box per Work, egress proxy holds keys |
| `gh` / `lark-cli` on the host with the bot's credentials | REST through the proxy; no CLI credentials anywhere |
| One repository per deployment | A Desk spans places; each Work has a `place` (repo + branch or daemon folder) |
| Worker Session is hidden; people use the panel | The Work's Thread is a normal tnega Thread you can open and talk to |
| No long memory | Project memory + dreaming; per-contact and per-rule memory in SA7 |
| Panel is a separate admin page | The Desk is the main app: conversation + Work dock, Umbrella components |
| "Person" rejected as a concept | Same for authority; a display-only Contact for the canvas's "people, not accounts" |
| Nothing deleted | Retention sweep |

Kept as is: the founding rule, few concepts, the Gate before any model, one
Assessment per Topic with batching, immutable Mandates, Follows route and
nothing else does, Policy changes delivered not cancelled, store first then
act, ordered replies per Topic, hand back once, stage table first-match-wins.

## 12. Open questions

1. **One Desk per account, or Sources on any Project?** Decided 2026-11-28
   (owner): one Desk per account. Projects stay as they are for focused team
   work.
2. **Name.** The canvas left the product name open (Baton was a favourite);
   the code says Desk. The name only changes UI copy.
3. **Public URL for webhooks.** A server without one uses polling (GitHub
   notifications every 30 s, Slack and Feishu need socket / websocket mode).
4. **Who pays for the coordinator's turns on a busy repo.** The Gate drops most
   traffic before a model sees it; the daily cap is the backstop. Measure in
   SA4's Observe week.
