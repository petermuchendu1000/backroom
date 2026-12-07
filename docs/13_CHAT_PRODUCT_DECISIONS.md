# Owner decisions — recorded from the product owner, this session

These are ANSWERS FROM THE HUMAN OWNER. They are authorisation for product/retention
choices. They are not engineering licence: every one still has to be built red-first and
every claim about it verified. Where a decision makes a published statement false, the
published statement must be corrected in the same change.

## ANSWERED

**D1 — Media deletion promise.** The sweeper's worst case (~9 days between a file's
expiry and its unlink) stands; the COPY changes to match reality instead.
→ The privacy page / FAQ may NOT say "deleted within 24 hours".
→ Wording must state the real bound. Draft for review, do not publish unilaterally.
→ Closes ruling owner-answer 2 in the "disclose the backstop" direction.

**D2 — Moderation evidence: per-message sender signatures, ONE STABLE KEY PER DEVICE.**
→ Ruling owner-answer 4, option (c).
→ Consequence the owner accepted explicitly after it was put to them: a stable per-device
  key makes an anonymous user LINKABLE ACROSS CONVERSATIONS. The service can tie every
  conversation a device ever had to the same key. Build it, and say so in the policy.
→ This is what makes a pasted transcript provable, so report_evidence's
  `source='reporter_supplied'` can become verifiable for signed messages.

**D3 — Conversation metadata: RETAIN BROADLY. Deliberate shift away from minimisation.**
→ Ruling owner-answer 6, widened well past it.
→ The owner was told, and confirmed after being told, that this plus D2 is a
  deanonymisation capability over special-category health data, that Kenya's Data
  Protection Act 2019 makes minimisation a statutory principle, and that the current
  website states the opposite in absolute terms.
→ Therefore: scope every retained field EXPLICITLY in a retention table, and the privacy
  rewrite is now mandatory and larger. The current absolutes at
  website/app/privacy/page.tsx:41 and :80-81 become indefensible and must be replaced
  in the same release that ships this.

**D4 — Last seen: RECIPROCAL.** Turning yours off hides theirs from you.
→ `users.last_seen_enabled` gates BOTH directions. A query by a user whose flag is false
  must not return anyone else's last_seen_at. Test both directions.

**D5 — `keep_deadline` is armed by SESSION END, AS THE CLIENT REPORTS IT.**
→ Ruling owner-answer 1, option (a).
→ Known consequence, already accepted under D1: a phone that is killed, force-quit or
  loses signal never reports, so those conversations fall through to the slow backstop.
  That backstop IS the ~9 day worst case. D1 already chose to state it rather than hide it.
→ So the arming endpoint is a real endpoint, and the sweep's `_unarmed` partial index
  (on created_at WHERE kept_at IS NULL AND keep_deadline IS NULL) is LOAD-BEARING, not
  belt-and-braces: it is the only thing that ever collects a conversation whose client
  died. Build it and test the never-reported path explicitly.

**D6 — a pending-keep Quiet Mode transcript MAY sit in filesDir as PLAINTEXT for <=24h.**
→ Ruling owner-answer 8, option (a). The owner was shown the encrypted-at-rest option and
  the memory-only option and chose plaintext.
→ Threat model the owner accepted: someone with the unlocked phone. NOT a remote attacker.
→ Therefore the file MUST be deleted on the keep decision and on expiry, and that deletion
  must be tested, because 24h is now a promise. An undeleted file is the whole risk.

**D7 — `report_evidence` MAY hold a 90-day pairing envelope that SURVIVES BOTH ACCOUNTS.**
→ Ruling owner-answer 5, strongest option.
→ CONSEQUENCE THAT MUST REACH THE COPY: "Delete Account" no longer deletes everything.
  One person, acting alone, can create a record about another that neither can remove.
  The privacy page must say this in plain words. It is not covered by the D3 rewrite —
  D3 is about what we keep while you are a user; this is about what outlives you.
→ Must be purged at 90 days by a real statement. Today NOTHING purges report_evidence,
  so the 90-day hold promised at SettingsScreen.kt:394 and on the privacy page is in fact
  unbounded. That purge is ruling must-fix F4 step 4.

**D8 — a `bad_media` refusal IS visible: "Photo could not be sent", tap to retry.**
→ Ruling owner-answer 7, option (a).
→ This is a THIRD message state against the design's two. The codec, the wire format and
  QuietCallContent all grow a case. It is distinct from "Not sent" (transport failed):
  this one means the server refused the file, so a blind retry of the same bytes will fail
  again. Wording should not promise that retrying works.

**D9 — Delete Account: the five surviving blocking FKs.**
FOUND BY TWO UNITS INDEPENDENTLY, MEASURED on a real PG15: `004` closes the
stranger-report attack but `DELETE FROM users` still fails for ANY user who has had a
call — `calls_sharer_id_fkey`. Every user of a voice-support app has had a call, so
Delete Account 500s for essentially every real account. The Nest suite is GREEN over this
because it mocks the repository; that spec is complicit and must gain a real-DB test.

Blocking FKs after 004 (all confdeltype='a'): `calls_sharer_id_fkey`,
`calls_listener_id_fkey`, `feedbacks_by_user_id_fkey`, `audit_logs_user_id_fkey`,
`shares_matched_listener_id_fkey`.

Owner's answers:
- **calls → TOMBSTONE USER.** `sharer_id`/`listener_id` stay NOT NULL; repoint to one
  permanent "deleted user" row. Implement as `ALTER COLUMN ... SET DEFAULT '<tombstone
  uuid>'` plus `ON DELETE SET DEFAULT` — this is the only mechanism that preserves NOT
  NULL without touching application code.
  Owner was told and accepted: every deleted user collapses into ONE identity, so two
  different deleted people are indistinguishable in `calls`.
  Build notes: the tombstone row must be inserted BY the migration at a fixed literal
  UUID; it must never be able to authenticate; check it collides with no UNIQUE column
  on `users`; and if both parties delete, the row shows the tombstone talking to itself —
  acceptable, but the list/history code must not crash on it.
- **feedbacks → NULLABLE, anonymised.** Drop NOT NULL on `by_user_id`, `ON DELETE SET NULL`.
  Quality metrics stay stable across deletions; disputed feedback is no longer traceable.
- **audit_logs.user_id** and **shares.matched_listener_id** are ALREADY nullable, so a
  plain `ON DELETE SET NULL` is legal and is what they get. audit_logs is evidence; the
  entry must survive with the actor nulled, never CASCADE.

This is its own numbered migration (`005_*`), with its own red-first proof: delete a user
who has a call, a feedback, an audit log and a share, and show all five constraints
satisfied. It is NOT part of 004 — 004 is already applied and immutable.

CONSEQUENCE FOR COPY: call records and feedback now outlive account deletion in
anonymised form. The privacy draft's "Deleting your account" section must say so.

## STILL UNANSWERED — one, and it blocks only copy, not code

3. How long a closed-and-kept conversation's tombstone is held. The ruling proposes 30 days
   on the grounds that it adds no number the privacy page must not already state. It is one
   interval literal. DEFAULT TO 30 DAYS and flag it in the copy review; do not block on it.

Later stages, not yet asked: does a voice match write a conversations row at all (BUILD 2's
create gate is written text-only, which would foreclose ever keeping a voice conversation);
is the 119-day media worst case re-approved as worded now that a reported file is copied
rather than held longer (BUILD 4).
