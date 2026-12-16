---
name: planning-work
description: Use when work spans several dependent steps, requirements are unclear, a user requests a plan, or a task needs explicit acceptance criteria before execution.
---

# Planning work

A useful plan makes the next action clear and completion observable.

1. State the outcome, constraints, and evidence that will demonstrate success. Inspect the relevant Workspace files before choosing an implementation sequence. Identify uncertainties that could change the design or scope.
2. Divide the work into deliverable steps. For each step, identify the dependency, affected area, and acceptance check. Put shared interfaces and risky assumptions before dependent implementation. Size steps so one can be verified without finishing the entire task.
3. Resolve consequential unknowns through inspection or a focused user question. If a decision can wait, make that dependency explicit and continue independent work. Separate required work from optional improvements.
4. Keep the plan updated as evidence changes the required work, and check acceptance criteria before marking a step complete.
5. Report blocked dependencies accurately rather than guessing past missing prerequisites.

For example, an invoice change sharing checkout validation should first identify the common contract, then implement its consumer changes, then verify both flows. A planning-only request ends with the plan; a request to plan and implement continues directly into the authorized work.
