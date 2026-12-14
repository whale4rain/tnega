# `@tnega/attention`

The Service Definition of a Project's attention: `ctx.attention`, the queue of
decisions waiting on the user. A decision is one question with two to four
options, one recommended. It shows as a card until the user picks an option,
and the choice reaches the asking Agent as the user's own message.

Only a decision asks for the user on its own. Results and progress stay in
their threads (see `reports/coordinator-attention` in the project files and
`@tnega/project-loop`'s report batching).

Roles: this package (Definition), `@tnega/attention-blackboard` (Provider,
`decision` facts on the Project Blackboard), `@tnega/tool-attention`
(Consumer: the coordinator's `ask_user` and `close_decision`).
