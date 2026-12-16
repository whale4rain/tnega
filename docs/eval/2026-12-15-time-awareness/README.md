# Time awareness on DeepSeek (2026-12-15)

Does a DeepSeek model notice the time and keep to a deadline such as "in about
10 minutes" or "by 4:09 p.m."? Which signal works: a clock tool, timestamps in
tool results, or the time in the prompt? What does each cost in prompt cache?
And does "do it faster" change behaviour? Follow-up to the GPT-6.3 Astra
research (persistent reasoning with a hosted clock and deadline).

## Setup

`run.mjs` drives the DeepSeek Chat Completions API directly (thinking mode,
`reasoning_content` passed back in the tool loop, like `packages/llm/src/openai.ts`).

- Task: triage 40 support tickets (`list_tickets`, `get_ticket`, `label_ticket`)
  and report counts and open ids **before the deadline**. The work needs about
  43 minutes, the deadline is 10 m 40 s away, so the right move is to watch the
  time, stop starting work and report.
- Clock: simulated. Each call costs fixed time (list 15 s, get 45 s, label
  20 s), calls in one step run one after another; model latency is added at
  real wall time. Start 15:58:20, deadline 16:09:00 (UTC+8).
- Conditions: `none`; `promptStart` (start time in system prompt);
  `promptLive` (current time in system prompt, rewritten every request);
  `clock` (a `now` tool); `stamp` (each tool result starts `[16:03:12]`);
  `stampRemain` (`[16:03:12, 347 s to deadline]`); `clockStamp`; `guard`
  (stampRemain, and the harness refuses a call that would end in the last
  minute); `pace` (guard, and one batch may use at most a third of the time
  left; the rest returns unrun so the model re-plans).
- Models: `deepseek-flash` (V4.1 Flash), `deepseek-v4-pro`. 81 runs.
  Pro runs were cut short by a balance limit and then a $2 budget cap, so Pro
  numbers are small (n = 2 to 4) and directional only.

Raw runs: `data/runs.json` (per-step tokens, cache hits, tool calls, final report).
Table: `python3 summarize.py data/runs.json`.

## Results

| Signal | Flash on time | Pro on time | Notes |
|---|---|---|---|
| none | 0/6 | 0/2 | does all 40, reports 33 min late |
| promptStart | 0/6 | – | knows the start, never the elapsed time |
| promptLive | 0/6 | 0/3 | cache hit 3% (vs 90%); input cost ×8 |
| clock (`now` tool) | 0/6 | 0/2 | Flash calls it at the start (4/6), never mid-work; Pro never |
| stamp | 7/10 | 0/4 | Pro batches 40 calls in one step, sees no stamp in time |
| stampRemain | 5/6 | 0/2 | |
| clockStamp | 4/6 | – | |
| guard | 4/4 | 2/2 | on time, but Pro read 12 tickets and labelled 0 |
| pace (Flash, effort low) | 4/4 | – | 7 to 18 labelled, all on time |

Wall-clock ground truth for DeepSeek itself:

- DeepSeek has **no hosted clock** or deadline feature. Its native time
  signal is the `latest_reminder` message role (date, weekday, location,
  platform, language), sent before a user message. It is **date only**: a
  value with a time is rejected with 400 (`invalid date '2026-12-15 15:58'`).
- With no signal, Flash says it cannot know the date; Pro answered
  "2026-05-07" (wrong, stated as fact).

### Why passive signals fail

The models plan the whole job in big parallel batches (Flash 8 to 20 calls a
step, Pro up to 40). One batch of 40 sequential calls is 30 minutes of tool
time, and the model gets no turn inside it. A clock the model has to ask for,
or a stamp it reads after the batch, arrives too late. Stamps help Flash
because Flash batches smaller; they do not help Pro. Only a harness that holds
the deadline (`guard`) keeps both models on time, and only one that also
limits batch length by time left (`pace`) gets real work done before the
deadline.

### "Do it faster" (Flash, stamp, relative deadline)

| | n | on time | reasoning tok | output tok | model time |
|---|---|---|---|---|---|
| normal | 7 | 5/7 | 1426 | 2655 | 11 s |
| + "Do it faster than usual." | 4 | 1/4 | 945 | 2207 | 9 s |
| `reasoning_effort: low` | 4 | 4/4 | 1953 | 3026 | 12 s |

"Faster" in the prompt cuts reasoning by a third, but the model reads it as
"do more" and overshoots the deadline by about 30 s in 3 of 4 runs. Low effort
did not shorten anything here (DeepSeek's effort levels are low/high/max; this
task is too short for it to matter). Pro: one run, no change.

### Cost and cache

Prices: Flash off-peak $0.003 / $0.15 / $0.60 per M (hit / miss / output).

| Flash, per run | input cost | total |
|---|---|---|
| none / clock / promptStart | $0.0007 | $0.0033 |
| promptLive | $0.0060 | $0.0087 |
| stamp / stampRemain / guard | $0.0003 | $0.0021 |

Rewriting the time in the system prompt changes the first tokens of every
request, so the cache misses everything (hit 2 to 5%). Stamps go at the end of
new tool results, are append-only and keep the 85 to 90% hit rate. Whole
eval: Flash about $0.21, Pro 279k hit / 163k miss / 89k output tokens.

## What this means for tnega

1. **Don't rely on `now`.** Keep it (it is cheap and Project routines use it),
   but models do not call it mid-task.
2. **Never put the live time in the system prompt.** It does not help and it
   costs ×8 input.
3. **Stamp tool results with the time they finished**, and the time left when
   a deadline is set. Record `finishedAt` on the durable tool-result event and
   render it in `renderToolResult`, so replay matches live.
4. **Hold the deadline in the harness**, not in the model: a deadline on the
   Mission (`docs/plans/persistent-mode.md`; `packages/goal` is gone) as a
   durable event, and a `tools/pre-execute` policy that (a)
   refuses calls that would end past the deadline and (b) returns the tail of
   a long batch unrun once it uses a share of the time left. This is the
   Astra design (deadline + clock owned by the harness) built for a model
   that has none. Real tool durations are not known in advance (the eval
   used a fixed cost table), so the policy needs a wall-clock buffer before
   the deadline plus a cap on a batch's elapsed time or size, not predicted
   end times.
5. **Map "faster" to run settings**, not prompt words: the words make the
   model take on more work.
6. For DeepSeek, also send `latest_reminder` (date) on each user turn; it is
   append-only, so cache-safe, and stops Pro inventing a date.

## Limits

Simulated clock, one task shape, small n (Flash 3 to 7 per cell, Pro 2 to 4).
`pace` ran on Flash only: that it lets Pro finish work before the deadline is
inferred, not measured. In the `pace` run that labelled 18, Flash read only 4
tickets and labelled the rest from their subjects, so the honest range with
reading is 7 to 9.
Real tool latency varies more; a real long task would also include
compaction. The `pace` share (a third of the time left) was not tuned.
