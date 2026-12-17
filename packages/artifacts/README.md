# Artifacts

The seam behind artifacts with versions for every task (`docs/design/app.md`,
"Artifacts"). Projects keep their own artifacts on the blackboard; these are
for plain tasks.

- `library`: Service Definition (`ctx.library`): an artifact is a title and a
  list of immutable versions (bytes by SHA-256, media type, who made it, a
  one-line note). Publish, list, read, content and restore.
- `library-local`: Provider, one folder per workspace
  (`~/.tnega/workspaces/<hash>/artifacts`): `index.json` written atomically
  and `content/<sha256>`. Writes are serialized per folder; publishing the
  same bytes and title again adds no version; restoring adds a new version.
- `tool-artifact`: Consumer, the model-visible `publish_artifact` (content or
  a workspace path, optional `artifact_id` to revise and `note` for what
  changed).
- `library-routes`: Consumer, `/api/artifacts` (list, item, content, restore).
  Content is sent with `nosniff` and a `sandbox` content policy, so a page
  opened on its own runs apart from the app.

The runtime mounts the provider and the tool with the `reply` capability
(hosts with an interface); the host mounts the routes on the same folder.
