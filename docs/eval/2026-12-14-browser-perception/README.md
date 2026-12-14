# Browser perception: changes, search and section reads (2026-12-13/14)

We measured what the browser tools put in front of the model after each step, then compared the old tools with the new ones from PR #132 on real tasks. The model was DeepSeek `deepseek-chat`, and the prices are Flash off-peak.

## Results

Six multi-step tasks, 3 runs each per version (36 runs). Both versions ran through the same harness, model and tasks. The only difference was the browser tools, from `main` at `af041a1` or from the PR branch.

| | Old (full snapshot after every action) | New (changes, find, read) | Change |
|---|---|---|---|
| Passed | 18 / 18 | 18 / 18 | same |
| Steps per task | 6.2 | 5.9 | −5 % |
| Time per task | 8.9 s | 8.2 s | −8 % |
| Cost per 1,000 tasks | $3.11 | $0.97 | **−69 %** |
| Page text the model reads per task | 68k characters | 11k characters | −84 % |
| Context per step | 15.6k tokens | 4.9k tokens | −68 % |

| Task | Cost | Time | Steps (old → new) |
|---|---|---|---|
| Shop checkout: add items, fill the form, place the order (local app) | −62 % | −24 % | 12.0 → 9.0 |
| Settings page with 200 checkboxes: change two, save (local app) | −84 % | −38 % | 7.3 → 5.0 |
| Find one customer in a 200-row orders table (local app) | −51 % | −10 % | 5.0 → 5.0 |
| Wikipedia: search, open the article, read the infobox | −75 % | +2 % | 3.7 → 4.0 |
| Python docs: one sentence on a long page | −39 % | +22 % | 4.3 → 6.0 |
| MDN: follow a link from a list, read an attribute | −72 % | +34 % | 4.7 → 6.3 |

Every answer was checked automatically. For the local shop, the test server also checked what really happened: the order's code, and which settings were saved.

## What was wrong before

Measured on six sites at a 1280×800 viewport (`data/snapshot-sizes.json`):

1. **Every action paid for the whole page.** After each action, `tool-browser` added the full AI snapshot, cut at 40,000 characters. That is about 9,500 to 10,400 tokens on Wikipedia, Hacker News, MDN, the Python docs and BBC News.
2. **A scroll sent the same page again.** The snapshot covers the whole page whatever the scroll position. On 5 of the 6 sites it was the same before and after a scroll.
3. **Long pages were mostly cut off.** The cut kept 8 % of the Wikipedia "Cloud" article and 5 % of the Python `os` docs. The cut text was not saved anywhere, and the note told the model to scroll, which could never show the rest.

## What changed (PR #132)

- `ctx.browser.tree()` returns the page's accessibility tree as data, with element boxes and the viewport position. Refs stay the same across reads.
- The tools show it in a compact form. Small pages (12k characters or less) are shown whole. Large pages show an outline and what is in the viewport. After an action, the model gets only the lines that changed, or "no change".
- `browser_find` searches the whole page, and `browser_read` reads one block by ref, or the whole section under a heading.
- Computer use: an action aimed at element tokens answers in words when the driver confirms it or lists what changed. It still answers with a screenshot when aimed at a pixel. This part was not run live, because there was no desktop to run it on.

## Findings

1. **Cost falls on every task, and time falls on tasks with many actions.** Forms and long app pages save both, because each action returns a few changed lines instead of the page.
2. **Short lookups on long reference pages can take a step more.** On the Python and MDN tasks, the model now searches first and then reads the section. Before, it saw the top of the page at once. They still cost 39 to 72 % less, but were up to 2 seconds slower. A search result that already holds the answer often gets read again anyway.
3. **Diff keys need structure.** In the first version, typing "milk" into a field and then adding a "milk" list item looked like no change. Fields now show their text as `value=…`, and lines are compared with their indentation.
4. **Search must match text the page splits up.** A Python signature is 14 separate nodes, so matching ignores spacing. Search must also point at the smallest useful element, such as a link "More" and not the table around it.

## Limits

- The harness is a small agent loop (`scripts/real.mjs`) that calls tnega's real browser tools, not the full app run. The prompt and model are the same for both versions.
- `deepseek-chat` was run without reasoning. With reasoning on, output is a larger share of the bill, so the percentage saved would be smaller. The tokens saved stay the same.
- Three runs per task. Step counts move by about one step between runs.

## Rerun

1. Copy `scripts/real.mjs` and `scripts/shop.mjs` into `packages/browser/browser-playwright/.real/` of the checkout you want to measure.
2. Bundle it: `npx esbuild packages/browser/browser-playwright/.real/real.mjs --bundle --platform=node --format=esm --external:playwright-core --outfile=packages/browser/browser-playwright/.real/real.b.mjs`
3. From that folder, run `node real.b.mjs <label> 3 <out.json>`. It needs a DeepSeek key on the request (the cloud proxy adds it) and a Chromium that Playwright can launch. Use `ONLY=<task id>` for one task.

Data: `data/real-tasks-old.json` and `data/real-tasks-new.json` have one row per run, with steps, seconds, cached and uncached input, output, tool text and pass.
