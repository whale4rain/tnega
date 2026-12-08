# Cloud and local sessions in one list

Status: M1 built (this PR). Asked for by Ocean Rain on 2026-12-04: the client
app should let sessions on a tnega server live next to the sessions on this
computer, instead of the window showing either this computer or one server.

## What the person sees

- **Settings → Servers** (on this computer's host only): add a server by its
  address, sign in with a user name and password, sign out, remove it.
- The **sidebar** keeps one list. A linked server's workspaces are groups like
  this computer's folders, with the server's name after the folder name
  (`app  Lab`). Sessions, projects, search, "Your turn" and New session work in
  them the same way.
- When the server is away, its groups stay (from the last list it gave) and say
  `Lab · offline`; the tooltip has the error. A server that wants a sign-in
  says `signed out`; one with nothing to list shows one line with a Sign in
  button that opens Settings → Servers.
- In a server's workspace the composer lists the server's models, and the
  Workbench offers what reaches this computer: files and changes, not the
  server's terminal or browser.

## How it works

```
page (this computer's origin)
  │  /api/sessions?workspace=@<server id>:/home/ada/app
  ▼  routingFetch rewrites it
this computer's host  /api/remote/<server id>/api/sessions?workspace=/home/ada/app
  │  @tnega/server-links adds Authorization: Bearer <device token>
  ▼  streams piped as they arrive; cookies and redirects never cross
tnega server (sign-in guard, Postgres, boxes)
```

1. **Linked servers live in this computer's host** (`packages/server-links`,
   mounted by `serverLinksCapability` only when the host has no sign-in). The links and their client
   device tokens are in `<tnega home>/servers.json`, mode 0600. Signing in
   calls the server's `POST /api/auth/session` with `token: true` and a device
   name (`tnega on <hostname>`), so the server lists this computer under
   Account → devices and can revoke it. The token never reaches a page.
2. **Workspace address.** The page names a server's workspace
   `@<server id>:<path on the server>`. Every workspace-scoped request already
   carries `?workspace=`, so one `fetch` wrapper (`@tnega/client/remote`) sends
   each request to the machine its workspace is on; no component had to learn
   about servers. Calls with no workspace (a server's config, `/api/info`,
   folders) use `serverApi(id)`, a client with base `/api/remote/<id>`.
3. **States.** The forwarder answers `401` + `x-tnega-remote: signed-out`
   before sign-in or when the server refuses the token (which it then
   forgets), and `502` + `x-tnega-remote: unreachable` when the server does
   not answer within 15 s (reaching it, then its first answer once the request
   is sent; uploads and quiet streams are not timed), redirects, or drops. It remembers the last
   `/api/workspaces` answer per server, which is what keeps offline groups.
4. **Safety.** Only loopback requests reach `/api/servers` and `/api/remote/`
   (they act as the person on every linked server). Only `/api/` paths are
   forwarded, never pages (which would run on this host's origin) and never
   `/api/auth/*` (the token must not mint other tokens or pairing codes, or
   be signed out by a page). A 401 forgets the token only if it is still
   the one that request used. `https://` is required except on private networks.

## Why this shape

- *Host-side forwarding, not CORS on the server or Electron's protocol
  handler.* It works in the desktop app, in `tnega web` in a browser, and
  later the TUI, keeps tokens out of pages, needs no change on servers, and
  is testable in plain Node.
- *Workspace address, not a "source" prop through 50 components.* The UI is
  already organised by workspace; adding the machine to the workspace name
  makes routing one function.

## Desktop Connection (M2, done)

The desktop app's Settings → Connection, which swapped the whole window to a
server, is gone. Each server in Settings → Servers has **Open its own page**
(the system browser) for what only the server's page has: Server admin and the
Desk. The window only ever shows this computer's page, so the preload has one
bridge and one trust level. Servers saved in `connections.json` are linked in
this computer's host on the next start, before the page loads (at most 5 s),
and the file becomes `connections.json.moved`; only servers that could not be
reached stay in it, tried again for up to three starts.

## Not done yet (next milestones)

- **M3: open a folder on a server** from the Open a folder dialog (its folder
  browser through `serverApi`), and pairing codes as a sign-in option.
- **M4: offline polish.** Show cached session titles for an away server
  (today the groups stay but their sessions load empty), retry with backoff,
  and a CodeMode toggle that saves to the right host.
- The server's terminal and browser are not forwarded (WebSocket / screencast).
