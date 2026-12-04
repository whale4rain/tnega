# Desk

The super-agent's backend (`docs/plans/super-agent-backend.md`, ADR 0019):
one Desk per account on a server, a Project of kind `desk` whose work can
also come from outside Sources. Built so far: SA0 (foundations), SA1
(hear GitHub, explicit requests only), SA2 (follow a Work's pull request
and CI), SA4 (Gate, Policy, Forecast) and, behind `TNEGA_DESK_SOURCES`, SA5's
Slack and Feishu kinds. Mounted by `packages/runtime`'s
`deskCapability` when the server has sign-in, Postgres and `TNEGA_DESK=on`.

| Package | Role |
|---|---|
| `desk` (`@tnega/desk`) | Service Definition of `ctx.desk`: the domain types, stage table, effect kinds |
| `policy` (`@tnega/desk-policy`) | Pure library: the Gate, Policy hash and validation |
| `desk-store` (`@tnega/desk-store`) | Service Definition of `ctx.deskStore`: one transaction per command under the Desk's lock |
| `desk-store-pg` (`@tnega/desk-store-pg`) | Postgres Provider of `ctx.deskStore` (PGlite in tests) |
| `sources` (`@tnega/desk-sources`) | `ctx.sources`: the registry of Source kinds |
| `source-github` (`@tnega/desk-source-github`) | The GitHub kind: signed webhooks in (comments, reviews, opened / closed / merged, failed checks), issue comments out |
| `source-slack` (`@tnega/desk-source-slack`) | The Slack kind: Events API webhooks signed with the app's signing secret in, thread replies out |
| `source-feishu` (`@tnega/desk-source-feishu`) | The Feishu / Lark kind: encrypted, signed event callbacks in, thread replies out |
| `desk-engine` (`@tnega/desk-engine`) | Provider of `ctx.desk`: intake, Gate, assessments, accept, Works, the ordered reply outbox |
| `desk-threads` (`@tnega/desk-threads`) | Executor adapter: candidates to the coordinator, Works to threads, Inputs to running threads |
| `tool-desk-route` (`@tnega/tool-desk-route`) | Coordinator tools `desk_read`, `work_route`, `work_note` (a project extension) |
| `tool-work` (`@tnega/tool-work`) | Work thread tools `work_ack`, `work_report`, `topic_follow`, `topic_unrelated`, `signal_hand_back` (a project extension) |
| `desk-routes` (`@tnega/desk-routes`) | `POST /hooks/<hookId>`; `GET /api/desk`; Sources (`GET`/`POST /api/desk/sources`, `PUT /api/desk/sources/<id>`); `PUT /api/desk/policy`; Works (`GET /api/desk/works`, `GET /api/desk/works/<id>`, `POST …/<id>/messages`, `/stop`, `/retry`); `POST /api/desk/signals/<id>/reassess`; Forecast (`GET /api/desk/forecast`, `POST /api/desk/forecast/<id>/review`) |

## How a mention becomes a reply

1. GitHub posts a signed webhook to the Source's own `/hooks/<hookId>`. The
   Source checks the signature with its own secret and makes Signals; the
   engine stores each once (by its GitHub id), and hands a person's message
   on a Topic some Work follows straight to that Work.
   A finished Work resumes only for a person the Policy allows there.
2. Otherwise the Gate decides: an allowed person who mentions the account is
   an explicit request; a listed bot, or a message the Source's admission
   table lets in, is an inferred one. The coordinator may accept an inferred
   request only under a written rule it judges to apply, and outside `act`
   mode that accept is recorded as a forecast (`GET /api/desk/forecast`,
   reviewed right or wrong). Everything else is filtered. Saving the Policy
   gates waiting Signals again and tells each open Work, once, when a rule it
   relies on or its asker changed.
3. A pass groups a Topic's queued Signals into one Assessment and stores a
   `desk.candidate` effect; the adapter puts it in front of the coordinator
   as a `signal` envelope from `desk` (never from the user).
4. The coordinator answers with `work_route`. Accept is one transaction: the
   Work, its Mandate, its Follow, its first Assignment and the optional
   acknowledgement. The adapter spawns the Work's thread with the Mandate as
   its brief.
5. The thread uses `work_ack` and `work_report`; replies leave through the
   outbox, in order per Work and Topic, as GitHub comments.
6. A thread that opens a pull request names it (`work_report`'s `pr`, or
   `topic_follow` with `opened`). The Work follows it: reviews, comments and
   failed check runs on it reach the thread with no coordinator turn. When
   all of the Work's own pull requests are closed it ends `merged` (if one
   merged) or `closed`, and its thread is stopped; a Work that opened none
   ends `closed` when the issue it was asked on closes. A person the Policy
   allows can still resume it by writing there.
7. A message that reached a Work but asks for more than its Mandate is handed
   back (`signal_hand_back`) and goes to the Gate, once, marked with why.

Every command writes the outside actions it causes in the same transaction
(`desk_effect`); the relay hands them to `ctx.effects` after commit. Every
handler checks the stored facts before acting, so a repeated effect does
nothing new.

The app reads all of this through `@tnega/client` (`api.desk*`, and
`deskDock` for the dock's groups).

## Not yet (SA5 and later)

Polling for servers without a public URL, following a pull request a thread
opened without saying so (by its branch), the Desk view in the app (the client API is ready), SSE for Desk changes, Slack and Feishu, budgets and slots. A Desk's coordinator can have at most
`maxChildren` threads at once, as any project.
