"""Replay real agent timelines against box sleep policies.

Input: the per-step timings of the Terminal-Bench 4 run (2026-10-24, DeepSeek,
75 runs; the 74 with more than one step give 5,093 model-to-tool cycles).
Each step has `ts` (when the model answer ended)
and `ms` (how long the model call took), so a run is an alternating timeline:

    model call -> tool calls (box busy) -> model call -> ...

For each policy the script reports, relative to holding the box for the
whole run (today's `boxRuns` lease):

- resident GiB-seconds: memory a box pins on its host (the scarce resource);
- CPU-busy seconds: time the box needs a CPU slot (tools, plus pause/resume work);
- added latency: resume time the agent waits for because it was not hidden;
- sleeps per run.

Usage: python3 -I simulate.py path/to/runs.json [--mem-gib 1] [--profile bench.json]

The built-in cost profiles are assumptions. `--profile` adds two measured
ones from `pnpm try:boxes bench` on a gVisor host: its freeze / thaw times,
and its checkpoint / restore times fitted as a line over box memory.
E2B's pause and resume figures are from its docs.
"""

import json
import sys

PROFILES = {
    # name: (pause seconds per GiB, fixed pause seconds, resume seconds, frees memory)
    'freeze (cgroup / runsc pause)': (0.0, 0.03, 0.03, False),
    'gvisor checkpoint (estimate)': (1.0, 0.3, 0.5, True),
    'e2b pause (docs)': (4.0, 0.0, 1.0, True),
}


def fit(points):
    """Least-squares line (slope, intercept) through (x, y) points; one point gives a flat line."""
    if len(points) == 1:
        return 0.0, points[0][1]
    n = len(points)
    mx = sum(x for x, _ in points) / n
    my = sum(y for _, y in points) / n
    var = sum((x - mx) ** 2 for x, _ in points)
    slope = sum((x - mx) * (y - my) for x, y in points) / var if var else 0.0
    return slope, my - slope * mx


def measured_profiles(bench, mem_gib):
    """Profiles from a `pnpm try:boxes bench` JSON, at the box size simulated."""
    sizes = bench['sizes']
    freeze = sum(row['freezeMs']['p50'] for row in sizes) / len(sizes) / 1000
    thaw = sum(row['thawMs']['p50'] for row in sizes) / len(sizes) / 1000
    per_gib, fixed = fit([(row['mib'] / 1024, row['checkpointMs']['p50'] / 1000) for row in sizes])
    restore_slope, restore_fixed = fit([(row['mib'] / 1024, row['restoreMs']['p50'] / 1000) for row in sizes])
    restore = max(0.0, restore_fixed + restore_slope * mem_gib)
    return {
        'freeze (measured)': (0.0, freeze, thaw, False),
        'checkpoint (measured)': (max(0.0, per_gib), max(0.0, fixed), restore, True),
    }


def timelines(runs):
    for run in runs:
        steps = run['steps']
        if len(steps) < 2:
            continue
        items = []
        for a, b in zip(steps, steps[1:]):
            tool = max(0.0, ((b['ts'] - b['ms']) - a['ts']) / 1000)
            # How early the tool call is known while the answer streams: its
            # arguments' tokens at the call's own output rate (a lower bound:
            # the tool name arrives before the arguments).
            rate = b['out'] / b['ms'] if b['ms'] > 0 and b['out'] > 0 else 0
            lead = (b['argchars'] / 3.5) / rate / 1000 if rate else 0.0
            items.append((tool, b['ms'] / 1000, min(lead, b['ms'] / 1000)))
        yield items


def simulate(runs, mem_gib, profile, policy, threshold):
    """Totals over all runs: resident GiB-s, run-slot s, added latency s, sleeps.

    A run slot is what `maxRunning` counts today: a box that is up and may
    take CPU. Freezing frees the slot but keeps memory; a checkpoint or an
    E2B pause frees both.
    """
    per_gib, fixed, resume, frees_memory = profile
    pause = fixed + per_gib * mem_gib
    resident = slot = added = 0.0
    sleeps = 0
    for items in timelines(runs):
        for tool, model, lead in items:
            slot += tool
            resident += tool * mem_gib
            if policy == 'hold':
                slot += model
                resident += model * mem_gib
                continue
            if policy == 'oracle':
                # Knows the call's length: sleeps only when it pays, wakes just in time.
                go = model > threshold + pause + resume
            elif policy == 'sleep+prewake':
                # A tool call that starts streaming before the threshold cancels the pending sleep.
                go = model - lead > threshold
            else:
                # Ski rental: stay up for `threshold` s of model wait, then sleep.
                go = model > threshold
            if not go:
                slot += model
                resident += model * mem_gib
                continue
            sleeps += 1
            asleep_at = threshold + pause if policy != 'oracle' else pause
            if policy == 'oracle':
                wake_at = model - resume
            elif policy == 'sleep+prewake':
                wake_at = model - lead  # the tool call shows up while the answer streams
            else:
                wake_at = model
            start_wake = max(wake_at, asleep_at)  # a resume waits for the image to be written
            ready = start_wake + resume
            wait = max(0.0, ready - model)
            added += wait
            up = asleep_at + max(0.0, model + wait - start_wake)
            slot += up
            resident += (up if frees_memory else model + wait) * mem_gib
    return resident, slot, added, sleeps


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    mem = 1.0
    if '--mem-gib' in argv:
        at = argv.index('--mem-gib') + 1
        if at >= len(argv):
            print('--mem-gib needs a value, for example --mem-gib 1')
            return 2
        mem = float(argv[at])
    profiles = dict(PROFILES)
    if '--profile' in argv:
        at = argv.index('--profile') + 1
        if at >= len(argv):
            print('--profile needs the JSON `pnpm try:boxes bench` wrote')
            return 2
        with open(argv[at]) as file:
            profiles.update(measured_profiles(json.load(file), mem))
    with open(argv[1]) as file:
        runs = json.load(file)
    n = sum(1 for _ in timelines(runs))
    base_res, base_slot, _, _ = simulate(runs, mem, (0, 0, 0, True), 'hold', 0)
    print(f'{n} runs, box memory {mem} GiB')
    print(f'hold whole run (today): {base_res / 3600:.1f} GiB-h resident, {base_slot / 3600:.1f} slot-h')
    print(f"{'profile':31} {'policy':14} {'thr s':>5} {'memory':>7} {'slots':>6} {'+wait/run':>10} {'sleeps/run':>11}")
    for name, profile in profiles.items():
        for policy in ('sleep', 'sleep+prewake', 'oracle'):
            for threshold in ((0,) if policy == 'oracle' else (0, 2, 5, 10)):
                res, slot, added, sleeps = simulate(runs, mem, profile, policy, threshold)
                print(f'{name:31} {policy:14} {threshold:5} {res / base_res:7.0%} {slot / base_slot:6.0%} {added / n:9.1f}s {sleeps / n:11.1f}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
