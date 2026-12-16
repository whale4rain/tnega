# GitHub pull requests

The seam behind the app's Pull request tab, the review screen and the Pull
requests list on Home (`docs/design/app.md`, "GitHub").

- `pulls`: Service Definition (`ctx.pulls`): the shapes a client sees (a pull
  request with its checks, review threads and merge readiness; a list entry)
  and the actions (merge, merge when ready, close, reply, resolve, review).
  Every call carries the caller's own token.
- `pulls-github`: Provider on GitHub's GraphQL and REST APIs.
- `pulls-routes`: Consumer, the HTTP routes under `/api/pulls`. Composition
  says where a request's token comes from (a member's saved `GITHUB_TOKEN`
  on a server; locally the saved secret, `GITHUB_TOKEN` / `GH_TOKEN`, or
  `gh auth token`).

- `tool-pull-review`: the model-visible `draft_review`, tnega's draft notes for
  a pull request the person is reviewing. Its durable call is the record; the
  review screen shows the notes beside the diff, and nothing is posted.

tnega never posts a review or merges by itself: every write here is a person
pressing a button.
