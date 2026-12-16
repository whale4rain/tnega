# Skydive's speed ideas on DeepSeek (2026-12-15)

OpenAI's Skydive is fast because the loop changed: it watches the screen as a live stream instead of taking turns, starts acting while the user is still talking, and runs on a faster serving path. We tested the parts that a harness can copy on a third-party model: DeepSeek `deepseek-flash` with `reasoning_effort: low`, through tnega's real browser tools. The whole run of 62 tasks cost about ¥2 ($0.27).

## Results

**The ideas work on DeepSeek, so nothing failed. But they save 10 to 28 % of the time, not Skydive's 5×, and they do not cut tokens.** The big token cut came earlier from sending page changes instead of whole pages (PR #132, −69 % cost). The rest of Skydive's speed needs a model that takes a video stream and a faster serving tier, and DeepSeek offers neither.

| Idea | Test | Passed | Time | Cost | Tokens |
|---|---|---|---|---|---|
| Watch for changes instead of polling (`browser_watch`) | 5 pages that change on their own, 3 runs each | 15/15 → 15/15 | 19.0 → 17.0 s (**−11 %**) | −9 % | −2 % input, −9 % output |
| Start looking while the user is still speaking | 8 tasks (5 local, 3 live sites), 2 runs each | 16/16 → 16/16 | after speech ends, 15.0 → 11.7 s on average (**−22 %**) | **+42 %** | +7 % input, +28 % output |
| Run a tool call as soon as its arguments are complete | every step of all 62 runs (628 steps) | n/a | saves 13 ms per step (median), under 1 % | none | none |

### 1. Watching instead of polling

`browser_watch` waits for the page to change on its own and returns only the change. A number that ticks, like a progress percentage, does not count as a change. Without it, the model uses `browser_wait_for` (35 calls in 15 runs) or looks at the page again (26 snapshots).

| Task | Poll | Watch |
|---|---|---|
| Export that takes 6 to 10 s, report the code | 17.4 s, 6.3 steps | 12.3 s, 5.0 steps |
| Deploy: queued, building, approve, live | 13.4 s | 15.3 s |
| Support chat that replies after 3 to 5 s, twice | 18.8 s | 17.3 s |
| Search whose results load after 3 s | 27.7 s | 25.0 s |
| Email code that arrives in an inbox after 5 to 8 s | 17.7 s | 15.2 s |

The gain is small because Flash already waits well. When it can guess the text that will appear, `browser_wait_for` with that text is as good as an event. Watching helps most when the end text is unknown, as in the export task (−29 %). Most of the remaining time is the app's own waiting, which no loop can remove.

### 2. Starting while the user is still speaking

The request arrives as speech at 2.5 words a second (about 8 to 9 s per request). The early version calls the model on every 4 new words and may only look (navigate, find, read) or wait. It never tried to act early: 0 blocked actions. It opened a page 13 times, searched 6 times and waited 57 times.

- **Lookups on live sites** finish 28 % sooner after the user stops talking (8.3 → 6.0 s), but cost 65 % more.
- **Tasks that wait on the app** gain nothing (median 14.9 → 15.1 s). Opening the page early saves one step, and then the task waits for the app anyway. The mean looks better only because two waiting runs of the search task were slow (27 s and 47 s).
- The extra cost is the extra model calls: each new piece of speech is a new message and a new step, and 4.8 of these early steps run per task.

### 3. Acting on a partial model reply

On DeepSeek a tool call comes at the very end of the reply, and its arguments are short, so it is complete 13 ms (median) before the stream ends. Only 15 of 628 steps asked for more than one tool. Running tools while the reply is still streaming would save about 0.2 s on a 19 s task.

### Where the time goes

At low effort a step takes 0.74 s (median), of which 0.55 s is waiting for the first token. Reasoning is short (about 470 characters a task). The model takes 48 % of a task's time and the tools, mostly waiting for the app, take 52 %.

## What to build

1. **`browser_watch` in `tool-browser`** (and the same idea for computer use): cheap, generic and a little faster. Keep `browser_wait_for` for known text.
2. **Speaking early only as an option** for voice or typing input, limited to look-only tools, and only for lookups. One early step per pause in speech would keep most of the time saved at a lower cost.
3. **Not streaming tool execution** on DeepSeek. It saves nothing measurable.
4. **Flash at low effort for browser work.** All 62 runs passed, at $0.75 to $1.17 per 1,000 tasks.

## Limits

- This is a small agent loop (`scripts/skydive.mjs`) that calls tnega's real browser tools, not the full app run (no compaction, loop guard or continuation nudge). The prompt and model are the same in every arm.
- 2 or 3 runs per task. The local app's waits are random per run (the export takes 6 to 10 s), which adds about ±2 s of noise per task.
- Only `deepseek-flash` at low effort was run, to keep within the $2 budget. At higher effort, reasoning takes more of each step, so the share saved by fewer steps would grow a little.
- The four groups ran at the same time on one machine.

## Rerun

1. Copy `scripts/skydive.mjs` and `scripts/asyncapp.mjs` into `packages/browser/browser-playwright/.real/` (the folder is ignored by git).
2. Bundle: `npx esbuild packages/browser/browser-playwright/.real/skydive.mjs --bundle --platform=node --format=esm --external:playwright-core --outfile=packages/browser/browser-playwright/.real/skydive.b.mjs`
3. From that folder: `ARM=poll node skydive.b.mjs poll 3 poll.json`, `ARM=event ...`, and `ARM=event SPEAK=wait TASKS=all ...` / `SPEAK=early`. In the cloud also set `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=~/.ccr/ca-bundle.crt`.
4. `python3 scripts/analyze.py` from this folder prints the summaries.

Data: `data/*.json` has one row per run, with steps, seconds, cached and uncached input, output, tool text, pass, and a timeline of every step (time to first token, when each tool call was complete, when the reply ended, and how long each tool ran).
