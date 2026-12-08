# pairpad: study and interview guide

This project covers what the other two don't: real-time systems, a full-stack product,
security against untrusted input, and scaling a stateful service. It's the one to
demo live. Open two browser windows, type in both, pull the network, and run code.

## 1. Learn it in this order (about 2–3 weeks)

| Days | Read | Then do |
|---|---|---|
| 1 | README top to bottom; run it locally with `scripts/bot.ts` as a second person | Explain an edit's life from keystroke to the other screen |
| 2–4 | `packages/crdt/src/doc.ts`, top comment first | On paper: two users type "ab" and "xy" at the same spot; run the skip rule by hand on both replicas |
| 5 | `packages/crdt/test/crdt.test.ts` | Break `cmp` or the skip loop yourself and watch the fuzz tests fail |
| 6 | `packages/crdt/src/list.ts` | Explain why chunking makes it ~O(√n); what a balanced tree would change |
| 7–8 | `packages/client/src/index.ts` | Explain why resending unacknowledged ops is safe (idempotence) |
| 9 | `web/src/editor/binding.ts` | Explain `fromB` in `iterChanges` and why remote changes are composed into one ChangeSet |
| 10–11 | `server/src/ws.ts`, `rooms.ts` | Explain the subscribe-before-load ordering and the no-`await` rule in join |
| 12 | `server/src/store.ts` | Explain group commit, and why compaction deletes by row id instead of `id <= N` |
| 13 | `server/src/bus.ts` | Explain at-most-once pub/sub and the resync |
| 14 | `server/src/sandbox.ts` | For each docker flag, name the attack it blocks |
| 15 | `server/test/*`, `loadtest/run.ts` | Rerun the load test; reproduce the 4,000 → 8,000 edits/s cliff by reverting group commit |

## 2. The 60-second pitch

> "I built a real-time collaborative code editor, like a small Google Docs for code with
> a Run button. Concurrent edits merge through a CRDT I wrote from scratch: each character
> gets a Lamport-timestamped id and inserts are placed relative to ids, not indexes, so
> every copy converges without locks. A fuzz test checks that across 300 random runs with
> reordering and duplicates. Edits are acknowledged only after they're committed to
> Postgres, and clients resend anything unacknowledged, so I can kill -9 the server mid-typing
> and lose nothing. It scales across instances with Redis pub/sub, and code runs in
> locked-down Docker containers. Load testing found Postgres saturating at 4,000 edits a
> second; group commit took the median at 8,000 edits/s from 6 seconds to 28 ms."

## 3. Questions to expect, with answers

### CRDTs and real-time sync

**Why not just send "insert 'x' at index 7"?**
Indexes are relative to a state. If Bob deleted 3 characters before position 7 at the
same moment, Alice's index 7 now points at the wrong place, and each replica would apply
the edits differently. Ids are permanent, so "after character (3, 41)" means the same
thing everywhere.

**CRDT vs operational transformation (OT)?**
OT (Google Docs) sends index-based ops and transforms them against concurrent ones. It
needs a central server to order operations, and the transform functions are notoriously
hard to get right. A CRDT makes ops commute by construction: any order gives the same
result, so it works peer-to-peer and offline. The cost is metadata: an id per character,
plus tombstones.

**Why do concurrent inserts at the same spot end up in the same order everywhere?**
The skip rule: after the origin, skip items with a larger id `(clock, client)`. Ids are
globally ordered and the same on every replica, so everyone skips the same items.
Clock-first matters. Everything typed after a character has a larger clock than it, so
skipping a sibling also skips its whole subtree, which keeps someone's typed run together.
My mutation test proved this: ordering client-first still converged, but split text a
user typed in sequence.

**What's a Lamport clock and why do you need one?**
A counter: on every event take max(seen) + 1. It guarantees "if A was seen before B was
created, then clock(A) < clock(B)". Wall clocks can't guarantee that (skew). Uniqueness
comes from pairing it with the client id.

**Why are deletes tombstones?**
Another user may concurrently insert *after* the deleted character. Their op references
that id as its origin, so it must still exist to anchor them. Downside: memory grows. Fix:
collect tombstones once every replica has seen the delete (I list this as a next step).

**What if ops arrive out of order?**
An insert whose origin is unknown, or a delete for a character not yet seen, waits in
a queue keyed by the missing id. It's applied the moment that id arrives. The fuzz test
delivers ops in random order on purpose.

**How do remote cursors stay in the right place?**
They're sent as relative positions: "just before character id X". Each client converts
that to an index against its own copy. Concurrent edits elsewhere don't move it. If X is
deleted, the tombstone still has a position.

### Server, durability and scaling

**How does restoring an old version work?**
Myers' diff (what `git diff` uses) on lines finds the minimal set of changed lines, and
those changes are applied as normal CRDT edits. Unchanged lines keep their character
ids, so other people's cursors in them don't move, and the restore merges with
concurrent typing. Myers explores edit scripts with 0, 1, 2… changes and keeps the
furthest-reaching point per diagonal: O((N+M)·D), fast when versions are similar. My test
checks it against a brute-force LCS on 300 random inputs.

**What does "acknowledged" mean and why does the ordering matter?**
The server acks an edit only after Postgres commits it. The client keeps every
unacknowledged batch and resends after reconnecting. If the server dies before the commit,
there was no ack, so the client resends; resending is safe because ops are idempotent.
If the ack went first, a crash between ack and commit would silently lose the edit. I
have a deterministic test for exactly that: it makes the DB write fail once and fails if
the ack is moved before the commit.

**How is a document stored?**
An append-only log of op batches (`doc_updates`) plus a compacted snapshot. Loading =
snapshot + all remaining rows, in a REPEATABLE READ transaction. Every N updates,
compaction folds rows into the snapshot under an advisory lock.

**Why delete exactly the folded rows instead of `WHERE id <= max`?**
Serial ids are assigned at INSERT, but transactions commit in any order. Row 100 can
become visible after compaction already folded row 101. "id <= 101" would delete it
unseen; "load rows with id > 101" would skip it forever. Deleting by explicit id list is
correct. A test races 320 writes against compaction in a loop.

**Explain group commit.**
Each commit forces a WAL flush. With one transaction per edit, Postgres hit ~250% CPU and
capped out near 4,000 edits/s, and median latency at 8,000/s was 6 seconds. Now, while one
multi-row INSERT is in flight, new edits queue, and the next INSERT takes all of them.
Under light load it's still one row per commit (no added latency). Under heavy load it was
31 rows per commit, with p50 28 ms. Same idea as raftkv's fsync batching.

**How does it work across several servers?**
Each server holding a document subscribes to Redis channel `doc:<id>`. After committing an
edit it publishes it, and the others apply and forward it. Presence lives in a Redis hash
with timestamps, so crashed instances' entries expire.

**A new server opens a document while someone is typing on another server. What can go wrong?**
Edits committed between "read Postgres" and "subscribe" would be missed. So: subscribe
first (and wait for Redis to confirm), buffer what arrives, then read Postgres, then apply
the buffer. Overlap is harmless (idempotent). I also had a related bug: the server put the
connection in the room, then awaited I/O, then sent the snapshot. Edits broadcast in that
gap reached the client before its snapshot. Fixed by having no `await` between them.

**Redis pub/sub is at-most-once. How do you handle that?**
If the subscriber connection drops, messages published meanwhile are just gone. On
reconnect, the instance re-reads every open document from Postgres (the source of truth)
and pushes anything new to its clients. A test kills the pub/sub connections with
`CLIENT KILL`; it fails 3/3 without the resync.
Alternative: Redis Streams (persistent, with consumer offsets).

**Did adding a second instance make it faster?**
Not at first, and that's the interesting part. Users of one document were spread across
instances, so every edit crossed Redis and both instances processed it: p95 went from
505 ms to 1,385 ms. The fix is document affinity: the load balancer hashes the document id
(consistent hashing, as in raftkv), so a document's users share an instance and Redis is
only the fallback. On a single laptop everything competes for the same 8 cores, so I
don't claim a 2× number. You'd need separate machines to measure that.

**What happens when a server instance dies?**
Its editors' sockets close. They reconnect with backoff, nginx sends them to another
instance (consistent hashing moves only that instance's documents), which loads the
document from Postgres. The clients merge state and resend unacknowledged edits. I
tested it by stopping the instance mid-typing: everything was saved within ~270 ms of typing
stopping. The first attempt hung for a minute. A stopped container's IP doesn't refuse
connections, it just never answers, so nginx sat in its 60 s default connect timeout,
and my client had no handshake timeout at all. Timeouts at every hop are part of the
design.

**How would you scale to a million documents?**
Document-affinity routing; rooms unload when idle (already done). Store snapshots in
object storage instead of Postgres JSON. Shard Postgres by document id. Send state vectors
on reconnect instead of full states. Garbage-collect tombstones.

### Security

**How do view-only links work, and why check on the server?**
The UI makes the editor read-only, but anyone can modify their client, so the server
checks permission on every edit message against the document's *current* setting and
closes violators. The hard part is the switch happening mid-typing: edits already in
flight get rejected. The client then sees on reconnect that it's view-only with
unconfirmed edits, so it drops them and takes the server's state; otherwise it would
resend them forever. Writing that test found a real bug: the instance that handled the
setting change didn't update its own cached copy, so it kept accepting edits.

**What stops someone on evil.com opening a WebSocket with my session?**
Browsers send cookies on WebSocket upgrades from any site, and the same-origin policy
doesn't apply to WebSockets (cross-site WebSocket hijacking). The server checks the
`Origin` header before upgrading. A test confirms a foreign origin gets 403.

**How are passwords stored? Why scrypt?**
Salted scrypt (memory-hard, ~50 ms per hash), compared in constant time. Login hashes a
dummy value when the user doesn't exist, so timing doesn't reveal which usernames exist.
Login is rate-limited per IP.

**Can one malicious client corrupt a document for everyone?**
Every op is validated (types, ranges, sizes). An insert must use the connection's own
client id, and its clock must exceed its origin's (the invariant the algorithm needs).
Client ids are allocated per document by the server and signed with HMAC, so a reconnect
can reclaim its id but nobody can claim someone else's. Per-connection token-bucket rate
limiting, a 1 MB message cap, and slow consumers are dropped.

**Walk me through the sandbox.** (See the table in the README.)
No network, read-only root, RAM-only /tmp, memory/CPU/PID limits, nobody user, all
capabilities dropped, a timeout that `docker kill`s the container (killing the CLI
doesn't), an output cap, and a concurrency queue. All of these are tested with real
hostile code. The honest limit: containers share the kernel; for real multi-tenant
execution I'd use gVisor or Firecracker microVMs.

**The live demo runs code without Docker. How?** The free host has no Docker daemon, so the
server says `runner: "browser"` and the person who presses Run executes the code in their own
browser, then posts the output for the server to broadcast. The danger is a collaborator's
code running with *your* session, so it runs in an `<iframe sandbox="allow-scripts">` with no
`allow-same-origin`: an opaque origin, so no cookies and no access to the page. A CSP stops it
contacting anything but the Python CDN, and it runs in a Web Worker so an infinite loop can't
freeze the tab; after 5 s the iframe is deleted, which kills the worker. Python is Pyodide
(CPython compiled to WebAssembly). Trade-off: the server can't verify the output, so it is
labelled with the runner's name (set by the server, not the request); someone can only
misreport their own run.

## 4. The debugging stories (behavioural rounds)

All of these really happened while building it. Tell each one as Situation → Action → Result.

1. **"The database hit a wall at 4,000 edits per second."** I wrote a load tester that times
   each keystroke to the other users' screens. At 8,000/s the median was 6 seconds. I
   sampled CPU: Postgres ~250%, server ~55%. One commit per edit. Implemented group commit
   (31 edits per commit): **p50 6.1 s → 28 ms**.
2. **"Scaling out made it slower."** Two instances doubled the tail latency, because
   spreading a document's users made every edit cross Redis. Fixed with document-affinity
   routing (consistent hashing in nginx). I'm honest that one laptop can't show the 2×.
3. **"An outage caused an infinite reconnect loop."** My kill -9 test failed with "timed
   out waiting for acks". I logged close codes instead of guessing: 85 rejections for
   "too many ops". Edits made while offline went out as one oversized message, rejected
   every time. Fixed with chunking plus coalescing keystrokes into runs.
4. **"My CRDT was 100× too slow."** Benchmarks showed 257 µs per keystroke at 100k
   characters (O(n) array ops). A chunked list made it 2.2 µs; a second profile found a
   quadratic `queue.shift()`.
5. **"View-only wasn't view-only."** I wrote a test where someone keeps typing for 150 ms
   after the owner locks the document. Their edits were accepted: the server instance that
   handled the change never updated its own cached settings. One-line fix, and the test
   proves both halves (server rejects, client drops and resyncs).
6. **"All 311 tests passed on the first run, which made me suspicious."** Mutation testing:
   I broke the algorithm 7 ways. Two survived. One was harmless (I proved why and
   documented it). The other revealed a missing test for intent preservation, which I added.

## 5. Resume bullets

* Built a **real-time collaborative code editor** (TypeScript, Node.js, WebSockets, React,
  PostgreSQL, Redis, Docker) with a **from-scratch CRDT** (Lamport-timestamped RGA) that
  merges concurrent edits with no locking. Verified by 300 randomized multi-replica fuzz
  runs and mutation testing.
* Guaranteed **zero lost edits**: ack-after-commit plus idempotent client resend. Tested by
  `kill -9`-ing the server 8 times mid-typing (6,000+ keystrokes, identical text everywhere).
  Scaled horizontally with **Redis pub/sub**, with resync for at-most-once delivery.
* Found Postgres saturating at **4,000 edits/s** with a custom latency load tester. Added
  **group commit**: p50 at 8,000 edits/s **6.1 s → 28 ms**. Made CRDT ops **100× faster**
  (257 → 2.2 µs) with a chunked index.
* Ran untrusted user code in a **hardened Docker sandbox** (no network, read-only, memory,
  CPU, PID, time and output limits, non-root, dropped capabilities), each limit tested
  with real attack programs. Added **server-enforced view-only sharing** and **Myers line
  diff** for conflict-free version restore.
