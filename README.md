# pairpad

**Live demo:** https://pairpad-kpcx.onrender.com — create an account, open a document, and share its URL
(or open it in a second tab) to edit together. Hosted on Render's free tier, so the first
load after it has been idle takes 30–60 s while it starts. The free tier can't run Docker, so
there the Run button executes code in your browser's sandbox instead ([how](#in-the-browser-when-the-host-has-no-docker)).
The first Python run downloads Python (WebAssembly) and takes a few seconds.

A real-time collaborative code editor: several people edit the same file at once and
see each other's cursors. Anyone in the document can run the code in a sandbox, and
everyone sees the output. It works offline and syncs on reconnect, keeps version
history, supports view-only sharing, and scales across several server instances.

* **A CRDT written from scratch** (RGA family) merges concurrent edits with no locks and
  no central ordering. 300 randomized multi-replica fuzz runs plus mutation testing.
* **Durable before acknowledged.** Each edit is committed to Postgres before its author
  gets an ack, and unacknowledged edits are resent after a reconnect. A test SIGKILLs the
  real server process 8 times while two people type; no edit is lost.
* **Horizontal scaling** with Redis pub/sub, including recovery from Redis's at-most-once
  delivery.
* **Sandboxed code execution** in throwaway Docker containers: no network, read-only,
  memory/CPU/process/time/output limits, non-root.
* **Measured.** A load tester times keystroke → other people's screens. It found two real
  bottlenecks, both fixed (below).

Stack: TypeScript, Node.js, Fastify, WebSockets, PostgreSQL, Redis, React, CodeMirror 6,
Docker. The CRDT, sync protocol, client and sandbox are all in this repo.

![editor](docs/screenshot.jpg)

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    CM[CodeMirror] <--> B[binding] <--> SC[SyncClient<br/>+ CRDT replica]
  end
  SC <-- "WebSocket<br/>ops, acks, presence" --> S1
  subgraph S1[server instance]
    R1[Room: CRDT replica<br/>per open document]
  end
  S1 -- "1. append (group commit)" --> PG[(Postgres<br/>update log + snapshots<br/>versions, users)]
  S1 -- "2. publish" --> RD[(Redis pub/sub<br/>+ presence)]
  RD -- subscribe --> S2[other instances]
  S1 -- "Run" --> D[[Docker sandbox]]
```

**An edit's life:** keystroke → applied to the local CRDT immediately (typing never
waits for the network) → batched for 20 ms → sent → server validates it → **group-commits
it to Postgres** → applies it to its own replica → broadcasts it to the other local
connections and publishes it on Redis → **acks the author**. Other instances apply it and
forward it. Each recipient's CRDT turns the op into an index-based change for its editor.

## The CRDT in one paragraph

Each character gets a permanent id `(client, clock)`, where `clock` is a Lamport clock.
An insert says *"after the character with id X"*, not *"at index 7"*, because indexes
shift under concurrent edits. Deletes leave tombstones, so later inserts still have an
anchor. To place a new character: go right after its origin, **skip every item with a
larger id**, insert. Everything typed after a character has a larger clock, so skipping
a sibling skips its whole subtree, and every replica computes the same order. Ops are
idempotent and commute, so delivery order and duplicates don't matter. Ops that arrive
before their dependencies wait in a queue. Details in
[`packages/crdt/src/doc.ts`](packages/crdt/src/doc.ts).

**Version restore** uses a line diff (Myers' algorithm, as in `git diff`), applied as
ordinary CRDT edits. Unchanged lines, and the cursors of people working in them, stay put,
and the restore merges with whatever others type at that moment.

## Guarantees and how they are achieved

| Guarantee | Mechanism |
|---|---|
| Everyone converges to the same text | CRDT: deterministic placement by id, idempotent and commutative ops |
| An acknowledged edit is never lost | Ack is sent only after Postgres `COMMIT`; clients keep and resend everything unacknowledged |
| Reconnects don't duplicate edits | Resent ops already applied are no-ops (idempotence); a signed client id lets a tab keep its identity across reconnects |
| Users on different instances see each other | Redis channel per document. A joining instance subscribes **before** reading Postgres, so nothing falls in the gap |
| Redis drops messages during a disconnect | On subscriber reconnect, every open document is re-read from Postgres (the source of truth) |
| Compaction never loses an update | It deletes exactly the rows it folded into the snapshot, not "everything with id ≤ N" (ids can commit out of order) |
| View-only links are really view-only | Checked by the server on every edit against the current setting, not just hidden in the UI. A client that was mid-typing when the owner switched drops its rejected edits and resyncs |
| One client can't corrupt a document | Every op is validated; inserts must carry the connection's own client id; rate limit and message size limits |
| Cross-site WebSocket hijacking blocked | `Origin` checked before the upgrade; cookie is `HttpOnly` + `SameSite=Lax` |
| Untrusted code can't hurt the host | See the sandbox table below |

## Measured performance

**CRDT** (`npx tsx packages/crdt/bench/bench.ts`, Apple M1):

| | 10k-char doc | 100k-char doc |
|---|---|---|
| Local keystroke | 2.3 µs | 2.2 µs |
| Apply a remote keystroke | 1.2 µs | 1.3 µs |
| Edit at a random position | 4.6 µs | 4.4 µs |
| Load a document from its state | 9 ms | 48 ms |

**End to end** (`loadtest/`). 100 documents × 4 people each = 400 WebSocket
clients, everything (server, Postgres, Redis, load generator) **on one MacBook Air**.
The latency is from a keystroke to it appearing on the other 3 people's clients. Every
run delivered 100% of edits and all documents converged.

| Load (keystrokes/s) | p50 | p95 | p99 |
|---|---|---|---|
| 1,000 (200 clients × 5/s) | 23 ms | 30 ms | 85 ms |
| 1,000, client batching off | 4.7 ms | 11 ms | 20 ms |
| 4,000 | 24 ms | 55 ms | 258 ms |
| 8,000 (400 clients × 20/s) | 28 ms | 467 ms | 587 ms |

About 20 ms of every median is the client's batching window (it trades a little latency
for far fewer messages). A fast human types 5–10 keys/s, so 8,000 keystrokes/s is
roughly 1,000 people typing flat out at once.

## Bugs found by measuring and testing

1. **Every CRDT operation was O(n).** Benchmarking showed 257 µs per keystroke at 100k
   characters, because items were a flat array (`indexOf`, `splice`, counting). I replaced it
   with a chunked list that caches visible counts per chunk (about O(√n)):
   **257 µs → 2.2 µs** per keystroke, and document load **481 → 48 ms**.
2. **Quadratic batch apply.** `queue.shift()` is O(n). Applying 100k ops took 26 µs each;
   with a stack it's **1.3 µs**.
3. **Postgres commits saturated at about 4,000 edits/s.** At 8,000/s the median latency was
   **6.1 seconds**. Postgres was at ~250% CPU while the server idled, because each edit was
   its own transaction. **Group commit** (while one INSERT is in flight, the rest queue
   and go in the next multi-row INSERT) gave **31 edits per commit**, and at 8,000/s
   **p50 6.1 s → 28 ms, p99 10.6 s → 0.59 s**. Postgres CPU dropped to ~40–85%.
4. **Infinite reconnect loop after an outage.** Edits typed while the server was down
   were sent as one message after reconnecting. That exceeded the server's per-message limit,
   so it was rejected, retried, and rejected again forever. Found by the `kill -9` test.
   Fix: chunk messages, and coalesce consecutive keystrokes into one op
   (`h,e,l,l,o` → `hello`).
5. **A joiner could receive edits before its initial snapshot.** The server registered
   the connection, awaited two I/O calls, and then sent the snapshot. Found by a test that
   joins via a second instance while someone types. Fix: no `await` between joining and
   snapshotting.
6. **Scaling out made things worse at first.** Spreading one document's users across 2
   instances made every edit cross Redis and be processed twice: p95 **1,385 ms** vs 505
   ms on one instance. Routing by document (consistent hashing in
   [`deploy/nginx.conf`](deploy/nginx.conf)) brought it to 663 ms. On one 8-core laptop the
   two instances, Postgres, Redis and the load generator all compete for CPU, so a clean
   2× needs separate machines. At the highest load (40 keys/s × 400 clients) two
   document-routed instances had p50 1.2 s against 3.8 s for one.
7. **View-only didn't take effect on the instance that changed it.** A test that keeps
   typing for 150 ms after the owner switches a link to view-only found those edits being
   *accepted*. The room's cached settings were only updated for changes arriving from
   *other* instances via Redis, not for changes made through the same instance. Fixed;
   the test fails if the fix is removed, and also fails if the client doesn't drop its
   rejected edits (it would resend them forever).
8. **Failover hung for a minute.** Stopping the instance that held a document while two
   people typed left them waiting with no acks. A stopped container's address stops
   answering entirely, so nginx waited its default 60 s connect timeout. Separately, the
   client had no handshake timeout at all. With a 2 s connect timeout, `max_fails`, and a
   10 s client handshake timeout, the editors reconnect to the other instance and
   **everything is saved within ~270 ms of typing stopping**, with clients and Postgres
   identical (`scripts/failover.ts`, run twice).

## Testing (351 tests)

| Suite | What it proves |
|---|---|
| CRDT + diff, 318 tests | 300 seeded fuzz runs: 3–5 replicas, random concurrent edits, random delivery order, duplicates, ops before their dependencies, chunk sizes of 2 to force constant splits; all replicas converge and the editor-change stream reproduces the text exactly. Plus single-writer = plain string, state merge, cursor positions, op validation, and the line diff checked against a brute-force LCS on 300 random inputs (always minimal). **Mutation-tested:** removing the skip rule, the tie-breaker, the early-delete handling or the chunk-split bookkeeping each fails hundreds of tests; a test for "text typed after a character stays attached to it" was added when ordering by client-then-clock survived. |
| Server, 19 tests | Auth, rate limiting, origin/session/404 checks before upgrade, forged ops rejected, convergence, presence and cursors, offline edits resent exactly once, compaction, **compaction racing with 320 concurrent writes** (deleting *all* rows instead of the folded ones loses ~310 of them, which the test catches), version restore merging with typing, run results broadcast (server-side and relayed browser runs, with size/status validation and the runner's name set by the server), view-only enforcement (edits, renames, versions, sharing), **switching to view-only mid-typing**, **an edit whose DB write fails is not acknowledged and arrives via resend** (fails deterministically if the ack is moved before the commit) |
| Redis, 3 tests | Two instances, three people; joining while someone types; **killing the pub/sub connections**, after which the edits lost meanwhile are recovered by resync (fails 3/3 with resync disabled) |
| `kill -9`, 1 test | The real server binary is killed with SIGKILL 8 times while two people type: **6,367 keystrokes, identical text on both clients and in Postgres** |
| Sandbox, 10 tests | JavaScript, TypeScript and Python. Real hostile programs: infinite loop, fork bomb, memory bomb, network access, writing outside /tmp, output flood, concurrency queueing |

The browser runner was verified by hand: correct output, errors with line numbers and
tracebacks, timers, a 5 s kill of `while (true)` without freezing the page, the 64 KB cap,
`fetch` to the app's API blocked from inside the sandbox, Python reloading after a kill, and
the output appearing in a second tab.

Also verified by hand in a browser: two scripted collaborators plus 335 random edits
through the real CodeMirror binding, with **editor and CRDT identical after every edit**;
version restore; and stopping the server mid-typing, then restarting it, with the offline
edits synced.

```bash
npm run services   # Postgres + Redis in Docker (ports 55432, 56379)
npm test           # everything (~1 min; the sandbox tests need Docker)
```

## The sandbox

| Threat | Limit |
|---|---|
| Attacking other hosts, exfiltration, crypto mining pools | `--network none` |
| Tampering with the image / filling disk | `--read-only`, 16 MB `tmpfs` at /tmp |
| Memory bomb | `--memory 128m` (no swap) |
| Infinite loop | half a CPU, wall-clock limit, then `docker kill` (killing the `docker run` client alone leaves the container running) |
| Fork bomb | `--pids-limit 64` |
| Privilege escalation | user `nobody`, `--cap-drop ALL`, `no-new-privileges` |
| Output flood | 64 KB cap, then the program is stopped |
| 1,000 runs at once | 2 concurrent containers, bounded queue, per-user rate limit |

Code goes in on stdin, so nothing from the host is mounted. Containers share the host
kernel, so this is weaker than a VM. gVisor or Firecracker would be the next step.
JavaScript and TypeScript (Node 22's type stripping) use `node:22-bookworm-slim`; Python
uses `python:3.13-alpine`. A missing image makes runs report "unavailable" instead of
downloading anything at request time.

### In the browser, when the host has no Docker

Free hosts have no Docker daemon. There the server reports `{"runner":"browser"}` from
`/api/config`, and the browser of whoever pressed Run executes the code
([`web/src/runner`](web/src/runner)). The output is then sent to `POST /run/result`, which
labels it with the runner's own name and broadcasts it like a server-side run. The program may
have been written by someone else in the document, so it runs in layers:

| Threat | Defence |
|---|---|
| Using the runner's session (read or delete their documents) | `<iframe sandbox="allow-scripts">` without `allow-same-origin`: an opaque origin, so no cookies, storage or access to the page |
| Sending data anywhere | CSP `connect-src` allows only the CDN that serves Python |
| Redirecting the page, popups | no `allow-top-navigation` / `allow-popups` |
| Infinite loop freezing the tab | code runs in a Web Worker; after 5 s the whole iframe is removed |
| Output flood | same 64 KB cap, then the iframe is removed |

JavaScript runs as an async function (top-level `await` works) and, like Node, finishes when
no timers are left. TypeScript is type-stripped with Sucrase (loaded only when needed). Python
is Pyodide (CPython 3.14 compiled to WebAssembly), loaded once per tab; each run gets fresh
globals, and `input()` raises `EOFError` as on the server. The time limit starts after Python
has loaded.

## Run it locally

Requires Node 22+ and Docker.

```bash
npm install
npm run services              # Postgres + Redis
npm run dev:server            # API + WebSockets on :3001 (migrates the DB on start)
npm run dev:web               # open http://localhost:5173
npx tsx scripts/bot.ts http://localhost:5173/d/<doc-id>   # a scripted second person
```

Load test: `loadtest/server.sh 1` (or `2` for two instances with Redis), then
`npx tsx loadtest/run.ts --servers http://127.0.0.1:3101 --docs 100 --users 4 --rate 10`.

Everything in Docker, with two instances behind nginx routing by document:
`docker compose --profile app up --build`, then open http://localhost:8090. Then
`npx tsx scripts/failover.ts` stops the instance holding a document while two people type
and checks nothing was lost.

## Deploying for free

[`render.yaml`](render.yaml) deploys the single image (frontend + API + WebSockets) to
Render's free tier, with Postgres from Neon's free tier. Redis is optional for one
instance (Upstash has a free tier). Free hosts have no Docker daemon, so code runs in the
browser there (`RUNNER=off`, see [above](#in-the-browser-when-the-host-has-no-docker)); the
Docker runner would need a small VM or a separate runner service.
The [live demo](https://pairpad-kpcx.onrender.com) runs exactly this setup. After the first
deploy, set `PUBLIC_ORIGIN` to the Render URL; the server rejects WebSocket connections
from any other origin.

## Project layout

```
packages/crdt/       the CRDT: doc.ts (algorithm), list.ts (chunked list), validate.ts, tests, bench
packages/protocol/   WebSocket message types
packages/client/     SyncClient: batching, acks, resend, reconnect with backoff, presence (browser + Node)
server/src/          app.ts, auth.ts, docs.ts (REST), ws.ts (sync), rooms.ts, store.ts (Postgres,
                     group commit, compaction), bus.ts (Redis / in-process), sandbox.ts
server/migrations/   SQL schema
server/test/         integration, Redis, kill -9 and sandbox tests
web/src/             React UI; editor/binding.ts connects CodeMirror to the CRDT
loadtest/            load generator and multi-instance launcher
deploy/, render.yaml nginx (document-affinity routing), Render config
```

## Limitations and next steps

* **Tombstones are never collected.** Deleted characters stay as items forever. Production
  CRDTs (Yjs) compact them once every client has seen the delete.
* **Reconnecting sends the full state.** A state vector would let each side send only
  what the other lacks. It's harder here than in Yjs: Lamport clocks have gaps per
  client, so "highest clock seen" doesn't prove nothing is missing. It needs per-client
  sequence numbers alongside the Lamport clock.
* **O(√n) not O(log n).** A balanced tree (as in Yjs/diamond-types) would scale to
  multi-megabyte files.
* **Sharing is link-based** (the owner chooses edit or view for everyone with the link).
  No per-person roles or invitations.
* **Sandbox = containers**, not VMs (see above).
