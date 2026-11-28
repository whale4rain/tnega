# Box scheduling simulation (2026-11-28)

`simulate.py` replays the per-step timings of the Terminal-Bench 4 run
(2026-10-24) against box sleep policies: freeze between tool calls, a
checkpoint after some seconds of model wait, waking early when the tool call
starts streaming. It backs section 3.4 of
[`docs/plans/v2-gateway-and-box-scheduling.md`](../../plans/v2-gateway-and-box-scheduling.md).

```sh
python3 -I simulate.py path/to/runs.json [--mem-gib 1]
```

`runs.json` (4.7 MB, not in the repository) is in the project files at
`reports/tnega-terminal-bench-4/deep/runs.json`; `docs/eval/2026-10-25-terminal-bench-4/`
has the scripts that built it. The gVisor cost profile is an estimate until a
bench on a real gVisor host replaces it.
