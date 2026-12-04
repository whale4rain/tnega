# v2 gateway and box scheduling

> 状态：提案（2026-11-28，基线 0.5.8-beta.2）；2026-11-30 负责人选定：从一开始就分出 gateway 层（§2.1）
> 取代关系：细化 `docs/plans/v2-server-mvp.md` §6「Scaling out later」与 §4.4 的 box 上限；不取代其余部分
> 当前实现：尚未实现。现状见 `packages/host/src/server.ts`、`packages/machine/machine-pool/src/`、`packages/daemon/{daemons,daemon-gateway}/src/`；模拟脚本见 `docs/research/2026-11-28-box-scheduling/simulate.py`

Two frontier questions from the owner (2026-11-28):

1. **Gateway.** How does the v2 server scale out to several instances, and how
   do clients, daemons and boxes reach the instance that serves them?
2. **Box scheduling.** How do we measure and arrange boxes so one host serves
   more of them at once, for example by letting a box sleep while the agent
   waits for the model instead of only after a turn ends?

The short answers:

1. **A gateway tier in front of agent nodes** (owner's choice, 2026-11-30).
   Gateways hold the public connections and route each request to the agent
   node that owns it over a private network; agent nodes have no public
   address and hold every key. Both are the same `tnega server` program in
   two roles. Ownership is a lease row in Postgres, and the
   unit of ownership is the **box key** (account + workspace + scope), so a
   run and the box it works in always live on the same node. One generic lease
   service (`ctx.leases`) covers sessions, boxes and the super-agent's
   long-lived listeners.
2. **A box waiting for the model costs memory, not CPU, yet today it uses up
   one of only three run slots.** The big, cheap win is to count two budgets
   separately: memory (hard) and *active* slots (held only while tool calls
   run), and to *freeze* a box between tool calls so it cannot take CPU it
   was not given. Replaying 74 real agent runs shows this halves slot use with
   no added latency. Writing a box's memory to disk on every model call
   saves at most 30–40 % memory and costs seconds per wake; it pays only for
   long waits (a person, a long reasoning call) and under memory pressure.

## 1. Where we are

The M3–M5 server is one process. Everything that decides who serves what
lives in that process's memory:

| State | Where | Breaks with two nodes because |
|---|---|---|
| Connected daemons | `DaemonRegistry.live` (`packages/daemon/daemons/src/index.ts:35`) | a box's daemon may dial node A while its run is on node B |
| Leases on boxes | `MachinePool.busy` (`packages/machine/machine-pool/src/index.ts:192`) | node B does not see A's leases and pauses a busy box |
| Idle pause clocks | `MachinePool.idleTimers` (`:193`) | two nodes pause or keep the same box |
| Start / pause lock, room on the host | `MachinePool.locks`, `room` (`:194–197`) | two nodes start the same box, or both take the last place |
| Egress keys | `MachinePool.policies` (`:196`) | the proxy only knows boxes its own node started |
| Resident agents, runs, approvals, Project hosts | `startWebServer` maps (`packages/host/src/server.ts:233–236`) | a client's next request lands on a node without its agent |

What already works across nodes: the Session log with its writer lease
(`session.lease_owner`, `packages/session-store/session-store-pg/src/store.ts:52–64`),
the effects queue and schedules (`for update skip locked`,
`packages/control/effects-pg/src/index.ts:216,258`), accounts and device
tokens, and secrets sealed in Postgres. The daemon protocol already survives a
reconnect (resumable `stream/*`), and a box's daemon already redials when its
connection drops.

## 2. Gateway

### 2.1 Shape

```
             clients (web, desktop, TUI)        webhooks (GitHub, Slack …)
                        │  HTTPS + SSE                     │
                        ▼                                  ▼
          ┌──────── gateways (public, TLS, no keys) ──────────┐
          │   gateway 1          gateway 2   (role=gateway)  │
          └────────┬────────────────┬──────────────────────────┘
                   │ private network, mTLS (forward, splice)
                ▼                    ▼                     ▼
           node A               node B                node C          ← role=agent: runtimes + control loop, no public address
     (owns box keys k1,k4)  (owns k2)            (owns k3, draining)
                │                                    │
                ▼                                    ▼
            Postgres (state, leases, NOTIFY)     blob store (S3)
                ▲   ▲ read-only: lease, node, device, account, machine
                │   └──────────────────── gateways
                │ mTLS                         wss (daemon dials a gateway)
        box host 1: boxd + egress proxy + boxes ─────────────┘
        box host 2: boxd + egress proxy + boxes
        E2B cluster (one logical box host)
```

- **Gateway** = `tnega server --role gateway`. It terminates TLS for
  clients, webhooks and daemons, checks the caller's device token, and
  forwards or splices every request to an agent node (§2.4). It runs no
  agents, opens no box, answers nothing from its own data, and holds no
  application or tenant secret: no model key, master key, webhook secret,
  sealed secret or Session contents. The only credential it has is its own
  mTLS client certificate for the private network.
  - **Database access: read-only** on the routing and token tables: `lease`,
    `node`, `device` (token hash, kind, revoked), `account` (enabled) and
    the affinity columns of `machine` (`id`, `account_id`, `workspace`,
    `scope`, `device_id`). Nothing else, and no writes.
  - **Everything that writes or reads user data goes to an agent node**,
    including sign-in, pairing and invites (`/api/auth/*`), Session lists and
    reads, webhooks and blob uploads.
- **Agent node** = `tnega server --role agent`. It runs resident runtimes and
  the control loop, holds the keys, and listens only on the private network.
  It accepts requests only from a gateway's (or another agent node's) mTLS
  certificate.
- **One process for development and tests** = `tnega server start --role all`
  (the default for `start`): both roles in one process, the gateway handing
  requests to the agent part in memory, with no private port and no mTLS.
  This is today's single-process server, so nothing breaks for local use.
- **One host in production** (the Aliyun box today): `tnega server deploy`
  starts the two roles as two processes. The gateway is on the public port,
  and the agent node is on a private loopback port. `tnega server init`
  creates the private CA and the two certificates. Nothing else changes when
  the roles move to separate machines.
- **Box host** = a machine that runs boxes. On a gVisor host that is
  `tnega boxd` (already the only root process, `packages/machine/machine-gvisor/src/boxd.ts`)
  plus one egress proxy, the only route out for that host's boxes. An E2B
  cluster counts as one box host with its own capacity.
- **Postgres** is the only shared state. Blobs move to S3-compatible storage
  (`v2-server-mvp.md` §6).

**Decided (owner, 2026-11-30): a separate gateway tier from the start.** What
it buys: agent nodes, which hold the model keys, the master key and unsealed
secrets, have no public address, so a break-in at the edge finds no keys;
deploying an agent node does not drop client connections (the gateway
re-opens its upstream with the last event it forwarded, §2.5), and daemons
only redial through the gateway they already reach (§2.6); gateways and
agent nodes scale separately (connections vs CPU and memory); a gateway can
later sit in another region. The cost is one internal hop (about a
millisecond) on every request and one more process to run. It adds little
code: the gateway is the routing that every node needed anyway, with the
runtimes turned off.

### 2.2 The unit of ownership: the box key

A run is cheap to move (it is rebuilt from the Session log); a box's daemon
link is not (it is one WebSocket on one node, and every tool call goes over
it). So we place work by the box, not by the session:

| Work | Affinity key |
|---|---|
| A session in a box workspace | its box key `(account, workspace, scope '')` |
| A Project thread | its box key `(account, thread clone, 'thread:<id>')` |
| A session on a person's own daemon (`daemon_path`) | `device:<daemon id>` |
| A Project's coordinator | `project:<id>` |
| A Session with no daemon (chat only) | `session:<id>` |
| A long-lived listener (Slack Socket Mode, IMAP IDLE …) | `source:<id>` |

All sessions that share a box therefore run on the node that holds that
box's daemon link, and no tool call ever crosses nodes.

### 2.3 Leases: one generic service

A new seam, `ctx.leases` (Service Definition `@tnega/leases`, Provider
`@tnega/leases-pg`; local mode gets an in-memory Provider):

```ts
interface LeaseService {
  /** Claim `key` for this node, or answer who holds it. */
  claim(key: string, options?: { ttlMs?: number }): Promise<{ held: true; epoch: bigint } | { held: false; owner: NodeInfo }>
  renew(key: string, epoch: bigint): Promise<boolean>      // false: lost it, stop at once
  release(key: string, epoch: bigint): Promise<void>
  owner(key: string): Promise<NodeInfo | undefined>
  /** Hold `key` for as long as this node lives; `onLost` runs if a renewal fails. For singletons. */
  hold(key: string, run: (signal: AbortSignal, epoch: bigint) => Promise<void>): () => Promise<void>
}
```

```sql
create table node (
  id text primary key,                 -- tnega/<host>/<pid>/<instance>, as session leases already use
  internal_url text not null,          -- https://10.0.0.5:8766, private network only
  started_at timestamptz not null, heartbeat_at timestamptz not null,
  draining boolean not null default false,
  capacity jsonb not null              -- {runtimes: 200}, for placement
);
create table lease (
  key text primary key, node_id text not null references node on delete cascade,
  epoch bigint not null,               -- grows on every new holder: the fencing token
  until timestamptz not null
);
create index lease_node on lease (node_id);   -- drop a dead node's keys, list what a node holds
create index lease_until on lease (until);    -- find expired keys
```

`claim()` is one statement, so two nodes never both win:

```sql
insert into lease (key, node_id, epoch, until)
values ($key, $me, 1, now() + $ttl)
on conflict (key) do update
  set node_id = excluded.node_id, epoch = lease.epoch + 1, until = excluded.until
  where lease.until < now() or lease.node_id = excluded.node_id
returning epoch, node_id;   -- no row: someone else holds it, read the owner
```

Expiry is judged by Postgres's clock (`now()`), never by a node's wall clock.

- TTL 30 s, renewed every 5 s: the numbers the Session lease and the local
  lock file already use.
- **Local deadline.** A node never compares its wall clock with `until`. When
  a claim or renewal returns, it sets its own deadline on the monotonic clock:
  `sent_at_monotonic + ttl − margin` (margin 5 s), measured from when the
  request was sent, so a slow answer only shortens it. Past that deadline it
  stops acting on the key, even if Postgres would still say it holds it.
  Clock skew between nodes and the database then cannot make two nodes act at
  once.
- **Fencing.** `epoch` increases with every new holder. Writes that matter
  carry it: a Session append also checks `lease_owner`, and box starts and
  pauses check the box lease epoch in the same transaction, so a node that
  froze and woke up after its lease moved cannot act on stale belief.
- **Fencing outside Postgres.** `boxd` acts outside the database, so every
  state-changing call (`start`, `pause`, `stop`, `freeze`, `thaw`) carries the
  box lease epoch. `boxd` keeps the highest epoch it has seen per box and
  refuses a call with a lower one (`STALE_EPOCH`). A node that stalled and
  woke after its lease moved can then not pause or freeze a box another node
  now drives. E2B has no such field, so for E2B boxes the node re-checks the
  epoch in Postgres right before each call; the remaining window is one API
  call long, and every E2B call is idempotent.
- The super-agent plan's singleton listeners use `hold()`; its webhook
  ingress needs no lease at all (the gateway passes it to any agent node,
  which verifies the signature with its webhook secret, writes an idempotent
  trigger row and `NOTIFY`s).

### 2.4 Routing a request

Routing runs on the gateways. Each gateway keeps a small cache
`key → owner` filled from `lease` and kept fresh by `NOTIFY lease_changed`.
A gateway never holds or claims a lease itself. For each request:

1. **At the edge, on the gateway:** TLS, the device token check (read-only
   lookup of `device` and `account`; an unknown or revoked token is refused
   here), the WebSocket upgrade check, request size limits and rate limits.
   No request is answered from data.
2. **Needs no owner** (sign-in and pairing, Session lists and reads,
   webhooks, blob uploads, settings): forward to any healthy agent node,
   least loaded first.
3. **Needs an owner** (start a turn, steer, answer an approval, a Workbench
   file call, a terminal, a daemon link): find the key, then
   - a live agent node holds it → forward to that node;
   - nobody holds it → pick a live, non-draining agent node by rendezvous
     hash weighted by free capacity and forward; that node claims the key
     (§2.3) before it serves. Two gateways racing to place the same key is
     harmless: only one claim wins, and the loser answers `421`.
4. An agent node that does not (or no longer) own the key answers
   `421 Misdirected` with the current owner; the gateway retries once.

**Who the caller is.** The gateway puts the authenticated principal
(account, device, role) in an `x-tnega-principal` header and strips any copy
the caller sent. Agent nodes trust that header only on a connection whose
mTLS client certificate is a gateway's; there is no shared signing key. A
request on any other connection with that header is refused.

**How requests travel.** Plain HTTP requests are proxied. Client SSE streams
are proxied by the gateway as described in §2.5. Daemon WebSockets are spliced
byte for byte after the gateway's token check (§2.6).

### 2.5 Live streams to clients

The gateway does not build streams itself; it proxies one stream per client
from the session's owner and repairs it when the owner changes.

- **The owner serves the whole stream.** For a session's SSE request the
  gateway forwards to the owner (or places the key, §2.4). The owner sends
  durable events (from the Session log, after `Last-Event-ID`) and its
  live-only events (token deltas, `agent/status`, tool progress) on one
  stream, as today. Durable events carry their `seq` as the SSE `id`;
  live-only events carry none.
- **The gateway remembers the last `seq` it forwarded** for each client
  stream. If the upstream ends (a deploy, a dead node, `421`), the gateway
  keeps the client's connection open, finds the new owner, and reopens
  upstream with `Last-Event-ID: <that seq>`. The client sees no gap in
  durable events and no duplicates. Live-only events in flight are lost;
  the next durable event, or a fresh `agent/status`, brings the view up to
  date. A token stream that was cut shows as the finished message once it is
  saved.
- **If the gateway itself goes away**, the client reconnects to another
  gateway with its own `Last-Event-ID` (what the browser `EventSource` does
  already), with the same result.
- Any agent node can serve a stream for a session nobody owns (reading a
  finished session): durable events only, from Postgres and
  `NOTIFY session_events` (`v2-server-mvp.md` §3.3).
- **Terminals** are byte streams with their own resumable `stream/*` offsets
  (M1). The gateway proxies them like SSE and reopens with the last offset
  it forwarded.

**As built (G4).** A run's stream (`POST /api/sessions/:id/runs`) carries
live frames only; the client reads the saved Session when the run ends, so
the gateway needs no `seq` to resume. When the stream ends before its `done`
or `error` frame, the gateway keeps the caller's response open (a `:` comment
while it waits), forwards whole frames only, and asks the session's owner
`POST /api/sessions/:id/attach` until one answers, for up to 90 s (`409`
while the stopped node's Session lease runs out, `421` to the named owner).
The owner answers with the frames of a run in flight there, or picks up a
turn its node left unfinished when `findInterruptedTurn` calls it safe, or
`done`. The web client asks `attach` itself when its own connection is cut
(its gateway went away, a one-process server restarted). Project thread
streams and terminals are not repaired yet.

### 2.6 Daemons and boxes on the gateway

- A daemon (box or laptop) dials the public URL as today, which is a
  gateway. The gateway checks the token (read-only, as in §2.4), looks up
  the device's affinity key (the `machine` row for a box, `device:<id>` for a
  laptop) and splices the socket to the owner's private `/daemon` door. The
  owner runs the handshake and puts the link in its own `ctx.daemons`.
  Nothing in `DaemonRegistry` changes: it stays "the daemons connected to
  **this** node".
- **When the owner changes, the daemon redials.** A spliced WebSocket
  carries the handshake and state of one agent node and cannot be moved to
  another. So when the owner ends (a deploy, a dead node), the gateway
  closes the daemon's socket. The daemon redials at once (it already does on
  any drop), lands on a gateway, gets spliced to the new owner, handshakes
  again and resumes its open `stream/*` from their offsets (M1). In-flight
  calls end as interrupted, as today. This takes about a second; what the
  gateway saves is a new TLS connection to the public address, not the
  reconnect itself.
- If nobody owns the key yet (a box resumed with no run waiting), the
  gateway picks an agent node as in §2.4 and that node claims it.
- gVisor boxes on a box host with no node on it reach the cluster over the
  host's network like any daemon; the plain-`ws://` shortcut
  (`plainServer`) stays for the one-machine setup only.
- `tnega boxd` gets a network door (mTLS, a client certificate per node) next
  to its Unix socket, so any agent node can start, pause or stop a box on any box
  host. Only the node holding the box lease calls it for that box.

### 2.7 What moves out of process memory

| Today | Becomes |
|---|---|
| `MachinePool.busy` (lease count) | `machine_lease (machine_id, holder, epoch, until)` rows; a box is idle when it has none. Holders renew like any lease |
| `idleTimers` | the control loop: `select … from machine where state = 'running' and idle_since < now() - $idle for update skip locked` |
| `locks` (per box) and `room` (host cap) | `select … for update` on the `machine` row and on its `box_host` row, in the transaction that decides |
| `policies` (egress keys) | `box_egress (token_hash, machine_id, workspace)`: no policy and no secret in the row. The box host's proxy asks a node's mTLS-only `/egress-policy` with the token hash; that node builds the policy on demand: allowed hosts from the environment, key values unsealed from the secret vault (`TNEGA_MASTER_KEY`, as today). Secrets stay sealed at rest in Postgres. The proxy keeps the answer in memory only, for 30 s; `NOTIFY egress_changed` drops it when a secret or the environment changes |
| `maxRunning` per process | `box_host (id, kind, address, capacity jsonb, used jsonb, heartbeat_at, draining)`: the budgets of §3.4 per host |
| `residentAgents`, `activeRuns`, `projectHosts` | stay in memory, keyed by the lease the node holds; dropped when the lease is lost |
| `ApprovalBroker` | a pending approval is already a Session event; the answer is forwarded to the owner like any request |

### 2.8 Failure and deploys

- **Node dies.** Its leases expire within 30 s. The next request or daemon
  redial for each key claims it elsewhere; the runtime reloads from the log
  and `findInterruptedTurn` decides whether a turn resumes. Boxes keep
  running; their daemons redial and land on the new owner (§2.6). In-flight
  tool calls end as interrupted, as they do today when a daemon drops.
- **Deploy.** An agent node set to `draining` stops claiming, releases leases
  of idle keys at once, and releases busy ones at the next turn boundary or
  after a deadline (default 10 minutes, then the turn is interrupted and
  resumes on another node). Then it exits. Client streams continue through
  the gateway (§2.5); daemons redial once (§2.6). Gateways restart one at a
  time behind the load balancer; their clients and daemons reconnect to
  another gateway with no loss. Rolling restarts need no maintenance window.
- **Postgres down.** Nodes stop claiming and appending; live turns finish
  their current model call and stop. No split brain, because every
  meaningful write checks a lease epoch inside Postgres.
- **Split network.** A node that cannot renew stops serving its keys at its
  local monotonic deadline (§2.3), which falls at least the margin before
  Postgres lets another node claim them.

**As built (G6).** `SIGTERM` on an agent node calls `ownedKeys.drain()`:
the node row is marked draining, keys it does not hold are refused (`421`),
and a held key goes as soon as its workspace has no run, no working Project
and no open request (daemon links do not count; their daemons redial). Idle
Projects are unmounted even while watched. At `TNEGA_DRAIN_SECONDS` the
process exits without closing the runs still going, so their turns read as
interrupted and resume on the next owner, as after a crash; closing them
would record a cancel instead. `tnega server deploy` still writes a single
`--role all` Compose service; rolling restarts are the operator's loop over
nodes. G5 (boxd network door, `box_host` capacity, egress policy over the
internal API) is not built yet.

### 2.9 Security

- Agent nodes have no public address. Their port listens only on the
  internal network and requires mTLS (gateways and other agent nodes). Boxes
  cannot reach it: the box host's nftables rules allow only the egress proxy
  and the gateway address.
- Gateways hold no application or tenant secret (§2.1); their only
  credential is their own mTLS client certificate. A gateway's database role
  is read-only on the routing and token tables listed in §2.1, so a stolen
  gateway can neither read Sessions or sealed secrets nor change anything.
- An agent node trusts `x-tnega-principal` only on a connection with a
  gateway's mTLS certificate (§2.4). Revoking a gateway certificate cuts it
  off.
- `boxd`'s network door accepts node certificates only and keeps its existing
  narrow method list (`start`, `pause`, `stop`, `status`, plus `freeze`,
  `thaw`, `stats` from §3). State-changing calls carry the lease epoch
  (§2.3).

### 2.10 Build order

| Step | Delivers | Proof |
|---|---|---|
| G1 | `ctx.leases` + `leases-pg`, `node` heartbeat table | PGlite tests: claim race, expiry, epoch fencing, `hold()` failover, a node whose clock runs ahead or behind the database never acts past its deadline |
| G2 | Box pool state in Postgres (§2.7), still one node | Today's machine-pool tests pass; a second pool on the same database never pauses a busy box |
| G3 | `--role gateway` / `agent` / `all`, owner routing and forwarding (§2.4), principal over mTLS, the gateway's read-only database role | A gateway and two agent nodes on one Postgres in a code-layer test: a turn started on A and steered through the gateway after it moved to B; an `agent` node refuses a request without a gateway certificate; the gateway's role cannot read `session_event` or `secret`; `--role all` still passes today's server tests |
| G4 | Daemon splice and redial (§2.6), SSE proxy with `Last-Event-ID` repair (§2.5) | Kill the owner mid-turn: the box daemon redials onto B, the turn resumes, the client's stream stays open with no missing or repeated durable event |
| G5 | `boxd` network door, `box_host` capacity, egress policy over the internal API | Host-layer test on two box hosts |
| G6 | Draining and `tnega server deploy` rolling restart | Deploy with a turn running; it finishes or resumes |

## 3. Box scheduling

### 3.1 What a box does during a turn

The Terminal-Bench 4 run (2026-10-24, DeepSeek, 74 runs with more than one
step, 5,093 model-to-tool cycles, data in
`/mnt/project-files/reports/tnega-terminal-bench-4/deep/runs.json`) gives real
timelines. A step ends when the model answers (`ts`) after `ms` of model time;
the gap until the next model call starts is tool time.

| | p10 | p25 | p50 | p75 | p90 | p99 | total |
|---|---|---|---|---|---|---|---|
| Model call | 1.7 s | 2.3 s | 4.5 s | 10.2 s | 19.7 s | 85 s | 13.6 h |
| Tools between calls | 0.05 s | 0.18 s | 0.38 s | 1.5 s | 12.6 s | 240 s | 13.9 h |
| How early a tool call is known while the answer streams (arguments only) | 0.3 s | | 1.0 s | | 3.6 s | | |

So, during a turn:

- About half of the box's time is spent waiting for the model.
- Most tool calls are short (median under half a second), so anything done
  per tool call must take milliseconds.
- The tool call is visible about a second before the answer ends, which is
  enough to wake a box early.

This is a tool-heavy benchmark (builds, tests). Everyday sessions spend more
time waiting for the model and much more waiting for a person; human waits are
already handled: a Project thread's `LeasedLink` lets go 60 s after its last
call (`packages/machine/machine-pool/src/leased-link.ts:206`) and the pool
pauses the box after `TNEGA_BOX_IDLE_MINUTES` (default 10).

### 3.2 The finding: slots are counted wrong

The pool caps running boxes per host at `TNEGA_BOX_MAX`, default **3**
(`packages/runtime/src/machines.ts:203`). A person's run holds its box lease
for the whole run (`boxRuns`, `packages/host/src/server.ts:200–212`). A box
waiting for the model uses almost no CPU, but it still fills one of the three
places, so a fourth run gets `POOL_FULL` while the host's CPUs sit idle.

What a waiting box really holds is **memory**. CPU is needed only while a tool
runs. So:

- **Admission by two budgets.** A host has a memory budget (sum of running
  and dozing boxes' memory limits, hard) and an active-slot budget (boxes
  running a tool call right now, about one per vCPU, soft: a call waits a
  moment for a slot rather than failing).
- **Freeze between tool calls (doze).** A box with no tool call, terminal,
  background job or open stream is frozen. Frozen processes cannot take CPU,
  so the active-slot budget is enforced, not hoped for; a box's runaway
  watcher cannot slow its neighbours.
- **Sleep (write memory out) only when it pays**: when a person is the one
  being waited for, when a model wait has already lasted long, or when the
  host's memory is under pressure.

### 3.3 The sleep ladder

| Level | Mechanism | Enter / leave | Frees | Keeps |
|---|---|---|---|---|
| **Hot** | running | — | — | everything |
| **Doze** | gVisor: `runsc pause` / `resume` (cgroup freezer). Firecracker: VM pause (`PATCH /vm {state: Paused}`) | ~10–50 ms each way (to measure) | CPU | memory, processes, open connections, the daemon's socket |
| **Squeezed** | a dozing box's memory pushed to zram or swap by the host (`memory.reclaim` on its cgroup); Firecracker: balloon | ~tens of ms + page faults on wake | most memory, compressed | processes and connections |
| **Asleep** | gVisor `runsc checkpoint` (today's `pause`, `packages/machine/machine-gvisor/src/index.ts:388–399`); E2B pause | E2B: ~4 s per GiB to pause, ~1 s to resume (E2B docs). gVisor: unmeasured; background restore starts the app before memory is loaded | memory and CPU | processes; open connections are cut (the daemon redials) |
| **Archived** | work bundle in blobs, box stopped (`v2-server-mvp.md` §4.7) | minutes | everything | the workspace only |

E2B's API has no freeze, so on E2B the ladder is Hot → Asleep → Archived,
and the win there comes from slot accounting alone (an idle microVM takes no
CPU anyway). gVisor hosts get the whole ladder.

### 3.4 Replaying real runs against policies

`docs/research/2026-11-28-box-scheduling/simulate.py` replays each run's
timeline. "Memory" is resident GiB-hours and "slots" is time a box occupies a
run slot, both relative to holding the box for the whole run (today). "Wait"
is time the agent waits for a box to wake, per run (runs average about 22 minutes).
Policies: **sleep** after `thr` seconds of model wait (ski rental), wake when
the answer ends; **+prewake** wakes when the tool call starts streaming, and a
tool call that starts before `thr` cancels the pending sleep;
**oracle** knows each call's length (the ceiling). Box memory 1 GiB.

| Mechanism | Policy | Memory | Slots | Wait / run | Sleeps / run |
|---|---|---|---|---|---|
| Freeze | sleep, thr 0 | 100 % | **51 %** | 2.1 s | 69 |
| Freeze | sleep + prewake, thr 0 | 100 % | **60 %** | **0 s** | 68 |
| Freeze | oracle | 100 % | 51 % | 0 s | 69 |
| gVisor checkpoint (estimated 1 s/GiB + 0.3 s, 0.5 s resume) | sleep + prewake, thr 0 | 66 % | 66 % | 5.1 s | 68 |
| gVisor checkpoint (estimated) | sleep + prewake, thr 10 | 84 % | 84 % | 1.5 s | 14 |
| gVisor checkpoint (estimated) | oracle | 60 % | 60 % | 0 s | 60 |
| E2B pause (docs: 4 s/GiB, 1 s resume) | sleep + prewake, thr 10 | 87 % | 87 % | 10 s | 14 |
| E2B pause | oracle | 70 % | 70 % | 0 s | 32 |

Read:

- **Freezing between tool calls roughly doubles how many runs a host's CPUs
  can carry, with no added wait** when the box thaws as the tool call starts
  streaming. It is the change to make first.
- **Writing memory out per model call is a poor trade during a turn.** Even
  an oracle saves only 30–40 % of memory, and a real policy pays seconds of
  wait per run; on E2B it costs 10 s or more per run for ~13 % memory. Keep
  checkpoints for long waits.
- Memory, not CPU, then becomes the ceiling. The cheap lever there is
  **squeezing** dozing boxes (compressed swap) under memory pressure, which
  keeps processes and connections; checkpoint the coldest boxes only when
  that is not enough.

The gVisor checkpoint and freeze numbers are estimates until measured (§3.7);
the conclusions above hold unless a checkpoint of 1 GiB turns out to take well
under a second.

### 3.5 The policy

Per box, the server tracks one phase, derived from what it already sees:
`tool` (a daemon call in flight, or a hold: background process, open stream,
open terminal), `model` (the run is in a model call), `person` (the run waits
for an approval, a question, a secret, or the turn ended), `idle` (no run).

| Phase | Action |
|---|---|
| `tool` | Hot. Takes an active slot; if none is free the call waits (queue order: a person's own run, then resumed approvals, Project threads, routines, as `v2-server-mvp.md` §4.7) |
| `model` | Doze at once. Thaw when the answer starts a tool call (prewake), or when it ends |
| `model`, waited longer than `T_sleep` | Asleep, if the host is above its memory target. `T_sleep` = the measured pause + resume time for this box's size (ski rental: at most twice the best possible cost) |
| `person` | Doze at once; Asleep after 60 s (today's `LeasedLink` delay) |
| `idle` | Asleep after `TNEGA_BOX_IDLE_MINUTES`; Archived after `TNEGA_BOX_RECLAIM_DAYS` (unchanged) |
| Host memory pressure (PSI `some avg10` over a threshold, or used above target) | Squeeze dozing boxes, coldest first (`person` and `idle` before `model`); still over: checkpoint them in the same order |

Admission when a box must start or wake:

1. Memory: `used + box.memoryLimit ≤ host.memoryBudget`, where dozing and
   hot boxes count in full, squeezed ones at their measured resident size,
   asleep ones not at all. Over budget: put the coldest dozing box to sleep
   first; if every box is hot, try another box host; else queue.
2. Active slots are not reserved at wake: a woken box dozes until its first
   tool call takes a slot.

Rules that keep this safe:

- A hold (background process, open stream, terminal) blocks doze and sleep,
  as it blocks the lease release today. A dev server the person is looking at
  keeps its box hot.
- **Heartbeats on both ends.** A frozen daemon sends no heartbeats, and the
  check runs on both peers: each `Peer` closes the link when
  `Date.now() - lastHeard` passes 30 s (`packages/daemon/protocol/src/peer.ts:166–176`,
  `HEARTBEAT_TIMEOUT_MS` in `methods.ts:18`; the Go daemon mirrors it). The
  host's clock keeps running while the box is frozen, so after a doze longer
  than 30 s the daemon's first timer tick would close the link itself.
  Two changes, both needed:
  - **`$/doze` notification.** Before it freezes a box, the node sends
    `$/doze` and suspends its own timeout for that link. The daemon answers
    by suspending its timeout check until it next hears anything; on thaw the
    node sends a heartbeat at once, which resets `lastHeard` on the daemon.
    The node dozes only daemons that announce a `doze` capability in the
    handshake; an older daemon is never frozen.
  - **Suspension guard.** A timer tick that arrives much later than its
    interval (more than twice `HEARTBEAT_INTERVAL_MS` since the last tick)
    means this process was frozen, not that the peer went silent. The tick
    then resets `lastHeard` and waits one more timeout instead of closing.
    This covers a `$/doze` lost in a race and a freeze the node did not
    announce (a host suspend), on either side.

  The TCP connection stays open across a doze. A doze ends with a
  checkpoint (Asleep) only after the node has stopped expecting heartbeats
  from that link; the daemon then redials as it does today.
- **The Workbench never wakes a dozing box.** Files in a box change only
  while a tool runs, or while a hold (background process, terminal) is open,
  and a hold keeps the box hot. So the Workbench's polling (`/api/files`,
  `/api/changes`, every few seconds while open) can be served without the
  box:
  - gVisor boxes that mount the host folder (`hostWorkspace`): the node reads
    the folder on the host, as today. The box is not touched.
  - Boxes that keep their own volume (E2B, and later Firecracker doze): at the
    end of each `tool` phase the node takes a snapshot of the file list and
    the change summary over the daemon while the box is still hot, and serves
    polls from it while the box dozes or sleeps. `peek` reports a dozing box
    as not live, so a poll never sends a call to a frozen daemon (which would
    hang until thaw).
  - Opening a file's contents, or a terminal, is a person's action: it thaws
    the box at a person's priority, holds it while the call runs, and lets it
    doze again afterwards. It never wakes an asleep box; that still waits for
    the next run, as `peek` does today.
- Prewake needs a generic stream event from the model service: a
  `tool_call_start` (name and id, before the arguments) next to today's
  `message_delta` and `reasoning_delta` (`packages/agent/src/types.ts:74–83`).
  Adapters that cannot tell emit nothing and the box thaws when the answer
  ends.
- After a checkpoint, `CLOCK_REALTIME` jumps forward and open connections are
  reset (gVisor docs); the daemon already redials. Doze and squeeze have
  neither problem.
- Freezing is the Provider's job: `MachineProvider` gains optional
  `freeze(ref)`, `thaw(ref)` and `stats(ref)` (resident memory, CPU time).
  A Provider without them (E2B) is never dozed; the pool falls back to
  counting it as hot, which is today's behaviour, not a weaker sandbox.

### 3.6 Metrics

What to record (per box, per host, and per run), so the policy is tuned by
numbers instead of guesses:

| Metric | Source | Why |
|---|---|---|
| Phase time per box: tool / model / person / idle seconds | the pool's phase tracker | duty cycle; shows the slot waste directly |
| Box resident memory (cgroup `memory.current`, after squeeze) and limit | `stats(ref)` via boxd | memory budget; squeeze effect |
| Host PSI memory and CPU (`/proc/pressure/*`), memory used vs budget | boxd `stats` | pressure trigger; over-commit safety |
| Transition latency by kind and box size: freeze, thaw, squeeze, checkpoint, restore-to-daemon-connected | pool, timed around each Provider call | sets `T_sleep`; catches regressions |
| Checkpoint image size | boxd | disk budget; restore cost |
| Wake wait seen by the agent: tool call ready → box can run it | runtime around the first daemon call after a wake | the user-visible cost (target p95 < 200 ms for doze, < 2 s for sleep) |
| Active-slot queue wait and `POOL_FULL` count | pool | capacity planning |
| Boxes per host at target (concurrent runs with wake-wait p95 inside target) | derived | the headline density number |
| Memory GiB-h and slot-h per run-hour | derived | cost per unit of work |

They go to one `box_metrics` table rolled up per minute (raw transition
timings kept 7 days), and to the server admin page (Settings → Server admin)
as a per-host strip: memory used / budget, hot / dozing / asleep counts, wake
p95.

### 3.7 Measure first

Before tuning, measure the real costs on the owner's gVisor host (the cloud
container cannot run `runsc`):

- `pnpm try:boxes bench` (new): for boxes holding 256 MiB, 1 GiB and 2 GiB of
  touched memory, time `runsc pause`/`resume`, `memory.reclaim` to zram and
  the first touch after, `runsc checkpoint` with and without
  `--exclude-committed-zero-pages`, `restore` with background restore, and
  restore until the daemon has reconnected. Write a JSON file the simulator
  reads as a profile.
- Run the simulator again with those profiles and with the timelines of a few
  real Project threads (which have person waits), not only the benchmark.

### 3.8 How others do it

- **E2B**: pause writes memory and disk (about 4 s per GiB), resume takes
  about 1 s; clients connected into the box are dropped and must reconnect;
  paused boxes are kept until killed; auto-pause on timeout is opt-in.
- **Modal** (gVisor memory snapshots): restore about 2.5× faster than a cold
  container start; misses fetch pages lazily (tens of ms each); live network
  connections are not kept; snapshots break when the host's CPU features,
  GPU driver or runtime change, and they fall back to a cold start.
- **gVisor**: checkpoint/restore is built in; background restore lets the
  program run before all memory is loaded (needs no compression); restore
  needs the same CPU features as the checkpoint host, so a fleet pins a CPU
  feature set (`dev.gvisor.internal.cpufeatures`).
- **Firecracker**: snapshots load memory lazily per page fault, or through a
  user-space fault handler (UFFD) that can prefetch; the balloon device hands
  free guest memory back to the host. This is what a squeeze looks like for a
  microVM.
- **Agent Substrate** (ADR 0018's later Provider): multiplexes many agent
  actors over few workers and snapshots idle ones, the same ladder at
  cluster scale.

Sources: [E2B persistence](https://docs.e2b.dev/sandbox/persistence),
[gVisor checkpoint/restore](https://gvisor.dev/docs/user_guide/checkpoint_restore/),
[Modal memory snapshots](https://modal.com/blog/mem-snapshots),
[Firecracker page faults on resume](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/handling-page-faults-on-snapshot-resume.md).

### 3.9 Build order

| Step | Delivers | Proof |
|---|---|---|
| S1 | Phase tracker + metrics table + admin strip (no behaviour change) | Code-layer tests on the tracker; a week of real numbers |
| S2 | `try:boxes bench`; simulator profiles from it | Bench JSON from the gVisor host |
| S3 | Two budgets in the pool (memory, active slots); `TNEGA_BOX_MAX` becomes a memory budget default | A fourth run starts on a host with free memory while three wait on the model |
| S4 | `freeze` / `thaw` in `machine-gvisor` and boxd (epoch-fenced); doze in `model` and `person` phases; `$/doze` + suspension guard in both daemons' `Peer`; Workbench snapshots; `tool_call_start` prewake | Wake wait p95 < 200 ms in `try:v2`; a frozen box's background loop gets no CPU; a 2-minute doze keeps the same daemon link; a stale-epoch freeze is refused |
| S5 | Squeeze and pressure-driven sleep | Host-layer test filling memory: boxes squeeze, then checkpoint, none is killed |

S1–S3 do not depend on the gateway; G2 (§2.10) and S3 touch the same pool
code and should land in that order.

## 4. Open questions for the owner

1. ~~Every node a gateway, or a separate gateway tier?~~ Decided 2026-11-30:
   a separate gateway tier from the start (§2.1).
2. Placement by box key means one busy workspace cannot spread over two
   nodes. Fine for now?
3. Squeezing to compressed swap needs swap or zram on box hosts. Allowed on
   the Aliyun host?
4. Default memory target for over-commit: 90 % of host memory for hot and
   dozing boxes?
