# @tnega/desk-source-slack

The Slack kind: signed Events API webhooks in, thread replies out.

- **In.** The Source's hook URL is the app's Request URL. Requests are checked
  with the app's signing secret (pasted when the Source is added, stored as the
  Source's hook secret) and refused when older than five minutes. A message in
  a channel the app is in, or a direct message to it, is a Signal on its thread.
- **Out.** `chat.postMessage` into the thread, with the bot token saved as the
  Desk folder's `SLACK_BOT_TOKEN` secret.
- **Later.** Socket Mode, for a server with no public URL, needs a listener
  under `ctx.leases`.

Part of the Desk (see `packages/desk/README.md` and `docs/plans/super-agent-backend.md`).
