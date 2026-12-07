# ADR-001 — The chat architecture, and the order it gets built in

Status: **ACCEPTED for stages 1–2. Stages 3+ accepted in shape, blocked on named fixes.**
Supersedes: nothing. Record of: two adversarial design workflows, 28 agents, ~5.1M tokens.
Lives at: `docs/12_CHAT_ARCHITECTURE.md`. Decisions: `docs/13_CHAT_PRODUCT_DECISIONS.md`.

---

## The decision in one paragraph

Chat messages are relayed through the server and deleted once the recipient's device
acknowledges them. A conversation persists only if **both** people choose to keep it.
Media is stored server-side for 30 days. The conversation list is rendered from
bookkeeping that is **stored separately from message bodies**, because bodies are
deliberately destroyed and bookkeeping must outlive them. None of this is built yet
beyond stage 1; what follows is the order, and why that order.

---

## The one structural insight

Four independent repair clusters were run against the synthesised design. They produced
21 repairs and **22 new flaws**. Reading all 24 open flaws together, nearly every one is
the same failure:

> Four clusters each rewrote the same three artifacts — one migration file, one
> conversation-list statement, one set of counters — and the artifacts cannot hold
> four opinions.

Two of those artifacts tolerate a late correction. **The migration does not.**
`deploy/migrate.sh` records a sha256 per applied file and refuses to run if that file
is later edited. That is a guarantee worth keeping, and it means:

> **Contested DDL must never be in the first migration file.**

That single rule dissolves the worst collisions (open flaws 5, 12, 15, 16, 22). It is why
the first migration, `004_conversation_controls.sql`, deliberately contains **no
conversation table of any kind** — only `users.last_seen_enabled` and a foreign-key
repair. Everything contested waits for `005_chat_threads.sql`, written once the owner
has answered.

---

## Build order

| Unit | Scope | Status |
|---|---|---|
| Stage 1 | Bound a call whose peer vanished | **SHIPPED** — `99f44cf` |
| **BUILD 1** | Controls + the schema vehicle | Backend shipped — `65420a4`, `d2ec76b` |
| **BUILD 1b** | Pairing assertion (Go) | Shipped — `65420a4` |
| **BUILD 1c** | Make the unfinished redesign unshippable | Built, in verification |
| BUILD 2 | Conversations, the list, the outbox | Blocked: 12 engineering fixes |
| BUILD 3 | Last active | Blocked by BUILD 2 |
| BUILD 4 | Images + audio | Blocked by BUILD 2 |
| BUILD 5 | Video + call escalation | Blocked by BUILD 4 |

BUILD 1/1b/1c are independent of every open flaw, because **none of their statements
reads a conversation table — they do not create one.**

---

## Decisions that are now settled, and what each one costs

These came from the product owner this session. Each is a trust commitment, not a
preference, and each has a consequence that must reach the published copy.

| # | Decision | What it costs |
|---|---|---|
| D1 | State the real deletion bound rather than tighten the sweeper | The page can no longer say "within 24 hours" |
| D2 | Per-message signatures, **one stable key per device** | Anonymous users become linkable across conversations, by us |
| D3 | Retain conversation metadata **broadly** | A deliberate move away from data minimisation; the retained fields must be enumerated, because an open category cannot be published |
| D4 | Last seen is **reciprocal** | Turning yours off makes you blind too — gate both directions, test both |
| D5 | `keep_deadline` armed by **client-reported session end** | A phone that is killed never reports, so the `_unarmed` sweep index is load-bearing, not belt-and-braces |
| D6 | Pending-keep transcript may sit in `filesDir` as **plaintext, ≤24h** | Threat model is someone holding the unlocked phone. The deletion is now a promise and must be tested |
| D7 | `report_evidence` holds a 90-day pairing record **surviving both accounts** | "Delete Account" no longer deletes everything. One person can create a record about another that neither can remove |
| D8 | A refused upload is **visible**: "Photo could not be sent" | A third message state against the design's two — codec, wire and UI each grow a case |

Still open: the tombstone hold (30 days proposed). One interval literal; blocks copy, not code.

**D2 + D3 together are a deanonymisation capability over special-category health data.**
The owner was told this explicitly, including the Kenya Data Protection Act 2019
minimisation point, and confirmed it after being told. It is recorded here because the
next person to read this schema deserves to know it was a decision and not an accident.

---

## The three findings that justified the whole exercise

Each was **measured** against a real PostgreSQL 15, not reasoned about.

1. **A stranger can make you permanently undeletable by reporting you.** `DELETE FROM
   users` raises SQLSTATE 23503 on `reports_reported_user_id_fkey`. Live today, on
   `main`, with no chat feature at all. BUILD 1 fixes it.

2. **A proposed read statement destroyed undelivered messages.** Marking a thread read
   advanced `acked_n` — the *delivery* watermark — so opening a thread acknowledged
   bodies the device never received. `GET /pending` then returned nothing forever and the
   next ack deleted them. Up to three messages gone while the sender showed SENT. Caught
   independently by two lenses. The fix is one token (`LEAST(..., m.acked_n)`).

3. **The migration suite breaks on its own success.** `deploy/test-migrations.sh` writes
   `004_*.sql` probes; `migrate.sh` refuses duplicate numbers. The first real `004` turns
   the suite red — a defect in the migration work that shipped in `1654e68`.

Finding 2 is the argument for this process. It is not a bug a reviewer spots by reading;
it required running the statement against a real database and asking what the *next*
call would do.

---

## What is deliberately NOT being built

- **The enforcement terminus.** Nothing writes `users.is_suspended`, the `reports` table
  or the `blocks` table. Every improvement above makes a moderator better informed and
  none of them lets a moderator *act*. That is an operations build. It blocks no stage,
  and it should not be mistaken for done.
- **Cross-path message dedupe.** Over-specified: the live and outbox phases never
  overlap, so a message travels exactly one path.
- **A conversation row for voice matches.** BUILD 2's create gate is text-only, which
  forecloses ever keeping a voice conversation. Flagged, not decided.

---

## How to read the evidence behind this

- `synthesis.md` — the design, with `readyToBuild: false` and why
- `outstanding-flaws.md` — the 26 flaws it had to survive
- The repair ruling — 24 open flaws, each with exactly one verdict, 12 of them
  must-fix-before-BUILD-2
- `docs/13_CHAT_PRODUCT_DECISIONS.md` — the owner's answers, with the cost of each
- The privacy rewrite is drafted but deliberately unlanded: it must ship in the same
  release as the code it describes, and two of its paragraphs need the owner and a lawyer.

Every line-number citation in those documents should be re-checked before it is acted on.
Prior citations in this project were measured stale by 19–37 lines, and that is itself one
of the 24 findings.
