# @tnega/desk-source-feishu

The Feishu (Lark) kind: encrypted, signed event callbacks in, thread replies out.

- **In.** The Source's hook URL is the app's event Request URL. The app must
  have an Encrypt Key (pasted when the Source is added, stored as the Source's
  hook secret): events are decrypted, their `X-Lark-Signature` checked and their
  Verification Token compared. `im.message.receive_v1` in a group the bot is in,
  or a direct chat with it, is a Signal on its thread.
- **Out.** A reply in the thread (`im/v1/messages/:id/reply`) with a tenant
  token made from the app id and the Desk folder's `FEISHU_APP_SECRET` secret.
- **Later.** The long-connection mode, for a server with no public URL, needs a
  listener under `ctx.leases`.

People are Feishu open ids (`ou_…`): that is what "who can ask" lists.

Part of the Desk (see `packages/desk/README.md` and `docs/plans/super-agent-backend.md`).
