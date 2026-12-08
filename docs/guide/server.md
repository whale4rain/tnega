# Running a tnega server

A tnega server is tnega on Postgres that several people sign in to from a
browser. It is the v2 server MVP of
[`docs/plans/v2-server-mvp.md`](../plans/v2-server-mvp.md) with accounts on
top: Sessions live in Postgres, saved secrets are sealed with a master key,
and everyone signs in.

## Quick start with Docker

On a Linux host with Docker and its compose plugin:

```sh
npm install -g tnega
tnega server deploy --domain tnega.example.com --email you@example.com
```

`deploy` writes a Compose project to `~/.tnega/server/deploy/`, starts it,
waits for the server, and prints a link that creates the **owner** account.
Open it, choose a login and password, and you are in.

| Service | What it is |
| --- | --- |
| `postgres` | Sessions, accounts, devices, sealed secrets |
| `server` | `tnega server start`, built from `server.Dockerfile` (tnega from npm) |
| `caddy` | HTTPS for `--domain`, with a certificate from Let's Encrypt |

Without `--domain` there is no Caddy: the server is published on
`127.0.0.1:8765` only, and you reach it over an SSH tunnel
(`ssh -L 8765:127.0.0.1:8765 host`).

`.env` next to `compose.yaml` holds the Postgres password and
`TNEGA_MASTER_KEY`. **Back it up.** Every saved secret is sealed with that key;
without it they cannot be opened. A second `deploy` keeps both.

### Hosts in mainland China

Docker Hub, Debian and npm can be slow or unreachable. Point each at a mirror:

```sh
tnega server deploy --domain tnega.example.cn \
  --mirror <registry mirror>/library \
  --apt-mirror http://mirrors.aliyun.com \
  --npm-registry https://registry.npmmirror.com
```

`--mirror` replaces the Docker Hub prefix of the `postgres`, `node` and
`caddy` images. `--package tnega-x.y.z.tgz` installs a packed tnega
(`npm pack`) instead of the npm release, for trying a build before it is
published.

## Without Docker

With your own Postgres:

```sh
tnega server init --database-url postgresql://tnega:secret@db/tnega --public-url https://tnega.example.com --trust-proxy
tnega server start
```

`init` writes `~/.tnega/server/server.env` (owner-only), creates the tables,
and prints the owner's invite link. `start` listens on `127.0.0.1:8765`.
To listen on another address it needs HTTPS in front of it: `--trust-proxy`
at init when your own reverse proxy terminates TLS, or `TNEGA_ALLOW_HTTP=1`
if you accept plain HTTP. The environment wins over `server.env`.

## Gateways and agent nodes (preview)

One process does everything by default (`--role all`). To put the keys out
of reach of the internet, split it in two tiers on one Postgres:

```sh
tnega server init --gateway          # private CA + certificates in ~/.tnega/server/tls,
                                     # and a read-only database login for gateways
tnega server start --role agent --port 8766   # private network only; set TNEGA_INTERNAL_URL
tnega server start --role gateway             # the public port
```

- **Agent nodes** run the sessions and hold the model keys, the master key and
  unsealed secrets. Their door takes only connections with a certificate from
  the private CA, so nothing on the internet reaches them. Gateways reach a
  node at its `TNEGA_INTERNAL_URL` (default `https://<host>:<port>`).
- **Gateways** check each request's token and forward it to the node that
  owns its workspace (or place it on one). They run no agent and keep no
  secret: their only key is their certificate, and their database login
  (`TNEGA_GATEWAY_DATABASE_URL`, made by `init --gateway`) reads who holds
  which workspace and the token tables, never Sessions or secrets. Copy
  `tls/ca.pem`, `tls/gateway.pem`, `tls/gateway-key.pem` and that URL to a
  gateway's machine, and `tls/ca.pem`, `tls/agent*.pem` to an agent node's.
- **A workspace lives on one node at a time.** A node keeps it while
  requests on it are open and for five minutes after; when the node stops,
  the next request moves it to another node, which rebuilds the session from
  Postgres.

The gateway's login assumes Postgres 15 or later, where nobody may create
tables in the `public` schema by default; on an older Postgres run
`revoke create on schema public from public` once. Behind gateways a
device's "last seen" time on the Devices page is not updated yet.

- **Daemons dial a gateway**, like any client. The gateway checks the daemon
  token and passes the connection on to the node that owns the daemon's box
  (or, for your own computer's daemon, the node that took it). When that node
  stops, the daemon dials again and lands on another one.
- **Boxes on agent nodes** dial a gateway too, never the node that started
  them, so a box keeps working when its node goes away. Set
  `TNEGA_BOX_SERVER_URL` on each agent node to the gateway address boxes
  reach (`ws://10.0.0.4:8765/daemon` on the private network).

- **A run's stream survives its node.** When a node stops in the middle of a
  run, the gateway keeps the browser's stream open and goes on with the node
  that takes the workspace next: that node picks the turn up again when
  repeating it is safe (no cut-off call may have taken effect), or asks you
  first, as after a restart.
- **Rolling restarts.** Stop an agent node with `SIGTERM` (or Ctrl-C) and it
  drains: gateways send it nothing new, each workspace moves on as soon as
  nothing runs there, and the node stops once it holds none. A run still
  going after `TNEGA_DRAIN_SECONDS` (default 600) is left as it is, and the
  next node picks its turn up as after a crash. A second `SIGTERM` stops at
  once. Restart the nodes one at a time; gateways keep nothing, so restart
  them one at a time behind your load balancer. Give the service manager a
  stop timeout longer than the drain (`TimeoutStopSec=` in systemd,
  `stop_grace_period` in Compose).

Not yet: a daemon on your own computer serves only the workspaces on the node
it landed on; Project thread streams and terminals are not repaired when
their node stops (the window reconnects); and `tnega server deploy` still
writes one `--role all` process.

## People

| Role | May |
| --- | --- |
| Owner | everything, including other owners |
| Admin | run the server (models, approvals, tools, plugins, terminals, every workspace) and manage members |
| Member | work in their own folder only (`<server dir>/members/<login>`), with the sandbox on |

Add people from **Settings → Account → People** (owners and admins), or on the
server host:

```sh
tnega server invite --role member      # prints a one-time link (3 days)
tnega server user list
tnega server user add mia --role admin # asks for a password
tnega server user set mia --disable    # signs her out everywhere
tnega server user passwd mia
tnega server pair mia --daemon         # pairing code for a daemon (10 minutes)
tnega server user devices mia          # her signed-in browsers and daemons
tnega server user revoke mia <id>      # sign one of them out
```

There is always one owner who can sign in: the last one cannot be demoted or
disabled.

### From the desktop app

**Settings → Servers → Add server** takes the server's address (HTTPS, or
plain HTTP only on this computer or a private network), checks that it answers
as a tnega server (`GET /api/info`) and asks you to sign in. Its sessions then
list in the sidebar next to your computer's, under the server's name; the token
stays in the tnega on your computer and never reaches the page. **Open its own
page** opens the server in your browser, for the pages that only it has (people
and devices under Settings → Server, the Desk).

Servers saved by the old Settings → Connection move to Settings → Servers the
first time the new version starts (one that cannot be reached is tried again on
the next two starts); sign in to each once.

On a server, *Open a workspace* browses folders on the server, with *New
folder*. A member sees their own folder and the folders in it. The Workbench
terminal and the agent browser are offered only to owners and admins, and only
when sessions run on the server itself: with boxes the work is in the box, and
a shell or page on the server would not be where the agent works.

### What protects what

- Passwords are scrypt hashes; device tokens and codes are stored as SHA-256.
- Browsers keep the token in an `HttpOnly`, `SameSite=Strict` cookie
  (`Secure` behind HTTPS). Every API request also needs the `x-tnega-client: 1`
  header, which a page on another site cannot send: without it the answer is
  `403` before the token is looked at; with it and no token, `401`.
- Five failed sign-ins or code exchanges a minute from one address lock it out
  for five minutes. The count is kept in Postgres, so it holds across every
  agent node behind your gateways.
- Members reach only the workspace routes, and only with a folder inside their
  own; a link that leads out of it is refused. They cannot turn the sandbox
  off: in their folder `bypass` acts as `workspace-write`, and a command the
  agent asks to escalate still runs in the sandbox, even once approved. Their
  Sessions belong to their account in the database.
- `tnega server start` removes `DATABASE_URL` and `TNEGA_MASTER_KEY` from its
  own environment before any agent runs, so commands do not inherit them.

## Boxes: each person's work in a sandbox of its own

With boxes on, every signed-in person's sessions run in a box of their own,
one per person and workspace: commands, files and search go to the daemon
inside it, not to the server host. Turn them on in `server.env` (or the
environment) and restart:

```sh
TNEGA_MACHINE=gvisor          # gvisor (no KVM needed), e2b, or off (default)
TNEGA_BOX_TEMPLATE=tnega-box  # built with deploy/gvisor/build-rootfs.sh
```

| Setting | Default | What it does |
| --- | --- | --- |
| `TNEGA_BOX_NETWORK` | `egress` | `egress`: out only through the egress proxy, to allowed hosts; `none`: only the server; `open`: anywhere |
| `TNEGA_BOX_ADDRESS` | first private IPv4 | where boxes reach this host: the daemon door (`TNEGA_BOX_DAEMON_PORT`, 7779) and the egress proxy (`TNEGA_EGRESS_PORT`, 7778) listen here |
| `TNEGA_BOX_MEMORY_MB` | ¾ of the host's memory after 1 GiB for the server | gVisor: memory the host's boxes may hold together (each box counts its memory limit, 768 MiB by default). A box waiting for the model still holds its memory. When a new box does not fit, the least recently used idle box is paused; if every box is busy, the run is refused for now |
| `TNEGA_BOX_SLOTS` | CPU count | boxes running a tool call at once; a box waiting for the model holds no slot, and a call waits for a free slot instead of failing |
| `TNEGA_BOX_DOZE_MS` | `1000` | gVisor: freeze a box this long after its last command or file call, when nothing runs in the background, and let it run again on the next call (about 10 ms each way; memory and connections stay). `off` turns it off |
| `TNEGA_BOX_MAX` | none on gVisor, `3` on E2B | an extra cap on boxes running at once, whatever their size |
| `TNEGA_BOX_IDLE_MINUTES` | `10` | a box with no run pauses after this long (memory and processes kept) |
| `TNEGA_BOX_RECLAIM_DAYS` | `7` | a box unused this long is stopped and forgotten (a gVisor box's workspace is the person's folder, which stays) |
| `TNEGA_BOX_SERVER_URL` | see below | where a box's daemon dials |
| `TNEGA_BOX_DAEMON` | `node` | `go` starts the Go daemon (`tnega-daemon`) in boxes instead of `tnega daemon`; the template needs it (`TNEGA_DAEMON_GO=<binary>` for `build-rootfs.sh`, or Go on the machine that runs `pnpm try:boxes template`), else the box falls back to `tnega daemon` |

**gVisor** (as root, on the server host): the box mounts the person's own
folder as `/workspace`, so the Workbench, change tracking and skills see the
same files. Its daemon dials `ws://<box address>:7779/daemon` over its own link
to this host; the box's firewall lets it reach only that address and the
egress proxy. Do not open ports 7778 and 7779 to the internet in your cloud
firewall. Rebuild the template after upgrading tnega, so the daemon in it
matches.

gVisor boxes need root on the host: runsc, the network namespaces, the
nftables rules and the cgroups all do. Rootless runsc cannot put a box behind a
firewall rule on the host, so tnega does not use it. Keep root to one small
process: **`tnega boxd`** runs the boxes as root, and `tnega server start` runs
as an ordinary user that asks boxd, over a unix socket, to start, pause, stop
or look at a box. Those four requests are all boxd answers: a server that is
taken over cannot make boxd run any other command, mount a folder outside the
workspace roots, or start a box from anything but a template already on the
host.

```
tnega server (user tnega-server)
   │  /run/tnega/boxd.sock  (0660 root:tnega-box)
   ▼
tnega boxd (root)  ── runsc, ip, nft, cgroups
   ▼
box (uid = owner of the mounted folder, no capabilities)
```

Set it up once:

```sh
groupadd --system tnega-box
usermod -aG tnega-box tnega-server
```

```ini
# /etc/systemd/system/tnega-boxd.service
[Unit]
Description=tnega box host
After=network.target

[Service]
# runsc needs namespaces, mounts and cgroups: this is the one root process.
ExecStart=/usr/local/bin/tnega boxd --socket /run/tnega/boxd.sock --group tnega-box --workspace-root /home/tnega-server/.tnega/server/members --owner tnega-server
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/tnega.service
[Unit]
Description=tnega server
After=network-online.target postgresql.service tnega-boxd.service
Wants=tnega-boxd.service

[Service]
User=tnega-server
Environment=TNEGA_SERVER_DIR=/home/tnega-server/.tnega/server
ExecStart=/usr/local/bin/tnega server start
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

and in `server.env`:

```sh
TNEGA_BOXD_SOCKET=/run/tnega/boxd.sock
```

On `SIGTERM` the server stops within about 20 seconds, even with turns in
flight: open event streams are closed, handlers still running are given up
(their effects stay stored and run again on the next start), and anything left
ends with the process. A second `SIGTERM` or `Ctrl-C` exits at once. Boxes
keep running; their daemons connect to the next server.

- `--workspace-root` names the folders whose subfolders a box may mount
  (never the root itself), and `--owner` the users those folders may belong
  to: the box writes as the folder's owner, so every folder of an `--owner`
  user under a root is writable by the server through a box. Keep both narrow:
  usually the members folder and `tnega-server`. Root is never allowed.
- boxd opens the folder once, checks what it opened (a real folder, not a
  link, below a root, an allowed owner) and bind mounts that open folder to a
  fresh folder under `/run/tnega/pins` (`--pin-root` to change; root-only, and
  never inside a workspace root), so a link swapped in after the check is not
  followed and runsc gets an ordinary folder to mount. The pin lives while the
  box lives, because a checkpoint restore needs the same path; `stop` releases
  it. A second `start` of a box that is still running keeps the pin it has
  (and is refused if it names another folder). A new boxd clears pins left by
  a previous one, so a box paused across a boxd restart starts cold instead of
  restoring its checkpoint. A pin is removed only once it is unmounted, and
  never recursively, so a pin that would not unmount keeps the member's files.
- boxd bind mounts the pin root onto itself and makes it a private mount, so
  pins do not spread into other mount namespaces; it undoes that on exit.
- The socket's folder must belong to boxd's user (root) and be writable by
  nobody else; boxd refuses to start otherwise.
- The socket is `0660` with the group from `--group`; without `--group` only
  root may connect. Someone not in the group is refused by the kernel.
- boxd checks the host when it starts (runsc with its `gvisor-bin/`, `ip`,
  `nft`, cgroup v2) and exits with the reasons when something is missing. Its
  state stays root's: `/var/lib/tnega` and `/run/tnega-runsc`. The server keeps
  only the `machine` rows in the database.
- Without `TNEGA_BOXD_SOCKET` the server runs the boxes itself and must then be
  root, as before.

Root is only boxd's (or, without boxd, the server's). A box runs as the owner of the folder
it mounts (for example `tnega-server`, uid 1001), with no capabilities, so
what an agent writes in `/workspace` belongs to that owner, and the box cannot
write anything else of the host's. A box is its own sandbox: commands in it
run without an inner sandbox at every Session permission, and approvals still
apply as they do on the host.

**E2B**: set `E2B_API_KEY` (and `E2B_API_URL` for a self-hosted runtime).
The box dials `wss://<TNEGA_PUBLIC_URL host>/daemon`, so the server must be on
HTTPS, and `TNEGA_BOX_ADDRESS` must be the server's public IPv4 for the egress
proxy. An E2B box has its own volume, so the Workbench shows the files in
your box (the file tree, Changes and `@` file search, with git and ripgrep
run in the box) while the box runs. Looking never wakes a box: while it
sleeps, the Workbench says so (503) until the next run wakes it. One file
moves in one daemon message, so files over 16 MiB are refused (413).

How it fits together:

- A box's daemon signs in with a daemon token minted for that box start; the
  token is revoked when a newer one replaces it or the box is stopped, and
  the server drops a connected daemon within a minute of its device being
  revoked or its account disabled.
- `machine` rows in the database remember each box (account, workspace,
  provider handle, state) and `machine_session` which Sessions used it, so a
  restarted server finds its boxes and their daemons dial back in by
  themselves.
- No secret values reach a box: keys the egress proxy adds stay with the
  proxy, and every other secret is withheld from commands. For each key the
  proxy adds (for example `GITHUB_TOKEN`), commands see the variable set to a
  placeholder (`tnega-egress-adds-GITHUB_TOKEN`), so tools that want it set
  still start, and the proxy puts the real key on the request. Only
  remembered secrets reach the proxy; a secret kept for one session stays out
  of the box. Saving or removing a remembered secret applies to running boxes
  at once.
- **GitHub.** Save a `GITHUB_TOKEN` secret (remembered) for the folder. The
  egress proxy then sends it to `github.com` (for `git push`) and
  `api.github.com`, unless the folder's `.tnega/environment.toml` sets keys for
  those hosts itself. Project threads open and check their pull requests
  through GitHub's API from the server with the same key, so a box needs no
  `gh`. The server never uses its own `gh` login for members. A box that was
  paused reads its keys again when it resumes.
- **Each project thread has its own clone.** Its box mounts
  `.tnega/clones/<thread>` in the folder. This is a local clone of the
  folder's repository at its HEAD, with `origin` set to the folder's own
  `origin`. The box never mounts the folder itself, so threads do not see each
  other's files or the folder's uncommitted ones. They share work through pull
  requests and the project's artifacts. A folder that is not in a git
  repository is mounted as it is. Deleting the project first fetches each
  thread's branch back into the folder's repository, then removes the clones.
  It also removes those branches, unless a branch has commits that are not on
  a remote branch or on the folder's HEAD.
- **Subagents and MCP servers.** A run in a box can start subagents; their
  commands and files are the box's, and their Sessions stay on the server.
  A coding session's MCP servers come from the box's own
  `.tnega/mcp.json` and run in the box, talking over stdin and stdout
  through its daemon (`tnega daemon --pipes`, which the box start script
  passes). They have the box's network rule and get keys only through the
  egress proxy. A box image built before this release cannot run them: rebuild
  the template (`pnpm try:boxes template`, or `deploy/gvisor/build-rootfs.sh`)
  and the session uses them; until then it goes without.

## The Desk (preview)

The Desk hears GitHub for each signed-in person and turns what is asked of
them into work in their projects (see `docs/plans/super-agent-backend.md`).
It is off by default. Turn it on in `server.env` (or the environment) and
restart:

```sh
TNEGA_DESK=on
```

Each person then has a Desk at `GET /api/desk`. `POST /api/desk/sources` with
`{"kind": "github", "config": {"repo": "owner/name", "account": "<bot login>"}}`
answers with the webhook path and its secret, shown once: point a GitHub
webhook at `<public url><hookPath>` with that secret, sending issue comments,
issues, pull requests, pull request reviews and review comments, check runs and
check suites. `PUT /api/desk/policy`
with `{"policy": {...}, "expectedVersion": n}` sets who may start work;
`expectedVersion` is the version `GET /api/desk` showed, and a stale one is
refused with 409.

A Policy has an accept mode (`off`, `observe`, `act`), written rules, and per
Source an allowed list, a bot list and an optional admission table. A mention
from an allowed person is an explicit request. A mention from a listed bot,
or a message an admission row lets in (for example
`{"from": "anyone", "event": "opened", "topic": "issue/"}` for every new
issue) (a `topic` ending in `/` matches a family of Topics; otherwise it
matches that Topic and those under it, so `check/main` never takes
`check/main-experimental`), is only an inferred request: the coordinator may accept it only under
a written rule it judges to apply, and outside `act` mode that accept is
recorded as a forecast instead of starting work. `GET /api/desk/forecast`
lists the last week's forecasts with a count per rule, and
`POST /api/desk/forecast/<id>/review` with `{"right": true}` marks one right
or wrong. Saving a Policy tells each open Work, once, when a rule it relies on
or the person who asked for it changed.

### Slack and Feishu (preview)

GitHub is always there. Slack and Feishu are off until the server lists them
in `TNEGA_DESK_SOURCES` (`slack`, `feishu`, or `lark` for Lark's international
API), then a restart:

```sh
TNEGA_DESK_SOURCES=slack,feishu
```

The Desk's Sources screen then offers them. Both use webhooks, so the server
needs a public URL (`TNEGA_PUBLIC_URL`).

- **Slack.** Make a Slack app with a bot user. Add the Source with the
  workspace id (`T…`), the bot's user id (`U…`) and the app's signing secret.
  Set the Source's hook URL as the Request URL under Event Subscriptions and
  subscribe the bot to `app_mention`, `message.channels`, `message.groups` and
  `message.im`. Save the bot token (`xoxb-…`) as `SLACK_BOT_TOKEN` in the
  person's folder secrets; replies go into the thread the request came from.
- **Feishu / Lark.** Make a custom app with a bot and set an Encrypt Key (events
  without one are refused). Add the Source with the app id (`cli_…`), the bot's
  open id (`ou_…`), the Verification Token and the Encrypt Key. Set the hook URL
  as the Request URL under Events and callbacks and add `im.message.receive_v1`.
  Save the App Secret as `FEISHU_APP_SECRET` in the person's folder secrets.

Who may ask lists Slack user ids or Feishu open ids. Neither kind has been
tried against a real workspace yet.

## Your own computer as a daemon

`tnega daemon` serves folders on your own computer to the server. Ask an
owner or admin for a code (`tnega server pair <login> --daemon`, valid 10
minutes), then:

```sh
tnega daemon --server wss://tnega.example.com/daemon --pair ABCD-1234 --workspace ~/code/app
```

The token it gets is kept in `~/.tnega/daemon.token` (owner-only), so later
starts need only `--server`. To cut a daemon off, `tnega server user devices
<login>` lists the devices and `tnega server user revoke <login> <id>` revokes
one; a connected daemon is dropped within a minute.

**Limits today.** Without boxes, members' agents run on the server host: the
sandbox limits what their commands write, not what they read. Invite only
people you would trust with read access to the host, or turn boxes on.
