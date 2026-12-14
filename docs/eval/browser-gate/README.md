# Browser gate

A standing check for browser perception changes: six real browser tasks, run with the real `browser_*` tools on DeepSeek. Run it before and after a change to the browser tools or the browser worker, and compare.

**Gate.** A change passes when the pass rate stays within 2 points and cost per task does not rise. A change that claims to save cost should show at least 50% less.

## Tasks

Three tasks run on a local shop that `shop.mjs` serves (from `../2026-12-14-browser-perception/scripts/`): checkout, a settings form, and finding an order in a long table. Three run on public sites: a Wikipedia site search, a sentence in the Python `os.path` docs, and an attribute on MDN. Each task checks the answer and, for the shop, the server's state.

## Modes

- `direct`: the main model drives the browser tools itself.
- `worker`: the main model has one tool, `browse`, which hands the task to a browser worker on `deepseek-flash` with `BROWSER_WORKER_PROFILE` (the same prompt and tools as the `browser` subagent profile). Only the worker's answer enters the main context.

## Result, 2026-12-14

Main model `deepseek-v4-pro`, worker `deepseek-flash`, 3 runs per task, off-peak prices. Data is in `data/`.

| Task | Passed (direct / worker) | Cost per 1k tasks, direct | Worker | Main context per task, direct | Worker |
|---|---|---|---|---|---|
| shop-checkout | 3/3 / 3/3 | $9.71 | $6.95 | 77.2k | 5.6k |
| shop-settings | 3/3 / 3/3 | $3.49 | $5.92 | 22.5k | 4.0k |
| shop-orders | 3/3 / 3/3 | $3.79 | $1.84 | 21.9k | 1.5k |
| wiki-cb | 3/3 / 3/3 | $3.10 | $1.63 | 17.9k | 1.6k |
| py-join | 3/3 / 3/3 | $5.19 | $1.71 | 52.1k | 1.9k |
| mdn-details | 3/3 / 3/3 | $3.99 | $1.99 | 30.5k | 2.3k |
| **All** | **18/18 / 18/18** | **$4.88** | **$3.34 (−32%)** | **37.0k** | **2.8k (−92%)** |

- The worker keeps page text out of the main context: 92% less per task. In a long session that is the larger win, because every later step re-reads that context.
- Cost per task fell 32%, short of the 50% gate, and time rose 34% (17.2 s against 12.9 s). Flash takes more steps than Pro on forms: 17.7 worker steps on the settings form against 4.7 for Pro, which made that task cost 70% more.
- So the worker stays an option the agent picks (`spawn_subagent` with `profile: browser`), not the default. It pays off for lookups (−48% to −67%) and long flows. Forms run better directly, with `browser_steps`.

## Run it

1. Copy `gate.mjs` here and `../2026-12-14-browser-perception/scripts/shop.mjs` into `packages/browser/browser-playwright/.real/` (git ignores that folder).
2. Bundle: `npx esbuild packages/browser/browser-playwright/.real/gate.mjs --bundle --platform=node --format=esm --external:playwright-core --outfile=packages/browser/browser-playwright/.real/gate.b.mjs`
3. From that folder: `node gate.b.mjs <direct|worker> 3 <out.json>`. Set `DEEPSEEK_API_KEY`, or in the cloud container `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=~/.ccr/ca-bundle.crt` so the proxy adds the key. `MAIN_MODEL` picks the main model and `ONLY=<task id>` runs one task.

The `py-join` check accepts "ignored", the docs' current wording; the first run used the older check, and its `py-join` rows were run again.
