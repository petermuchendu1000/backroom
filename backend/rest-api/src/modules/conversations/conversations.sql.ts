/**
 * The conversation statements, as named constants.
 *
 * WHY THEY LIVE IN THEIR OWN FILE AND NOT INLINE IN THE SERVICE
 *
 * Every defect this module exists to avoid is a defect in one of these strings,
 * and every one of them was MEASURED against a real PostgreSQL 15.20 before it
 * was written here. Keeping them as constants means a spec can execute the exact
 * bytes the service executes, and a mutation test can break one token and watch
 * one named assertion go red. Inline SQL inside a method body cannot be mutated
 * that precisely, and a spec that re-types the statement proves nothing about
 * the one that ships.
 *
 * The schema is owned by backend/migrations/*.sql. TypeORM runs with
 * synchronize:false (src/config/database.config.ts) and the entities do not
 * describe these tables at all — deliberately. There is no Conversation entity,
 * no ConversationMember entity, and nothing here infers DDL. Raw parameterised
 * SQL through the DataSource is the whole access path.
 *
 * ---------------------------------------------------------------------------
 * THE THREE COUNTERS AND THEIR THREE WRITERS (007_chat_threads.sql:210-223)
 *
 *   conversation_members.sent_n   written ONLY by SEND_MESSAGE
 *   conversation_members.acked_n  written ONLY by ACK_MESSAGES
 *   conversation_members.read_n   written ONLY by MARK_READ
 *
 * read_n is written by the explicit thread-open call and by nothing else — not
 * by a push handler, not by a fetch, not by an ack. That is why it is a third
 * counter and not a reuse of acked_n, and it is the reason F2 below is a bug
 * and not a shortcut.
 *
 * ---------------------------------------------------------------------------
 * WHY EVERY STATEMENT BELOW IS TOP-LEVEL A SELECT, EVEN THE PURE UPDATES
 *
 * TypeORM's postgres runner special-cases the command tag:
 * node_modules/typeorm/driver/postgres/PostgresQueryRunner.js, in query(),
 * returns `[raw.rows, raw.rowCount]` for an UPDATE or a DELETE and bare
 * `raw.rows` for anything else. So `UPDATE ... RETURNING x` hands the caller a
 * two-element array whose [0] is the rows, while `WITH upd AS (UPDATE ...
 * RETURNING x) SELECT x FROM upd` hands back the rows directly — the tag of
 * the outermost statement is what pg reports. Wrapping the updates makes every
 * statement in this file answer in one shape, so no call site has to know
 * which kind it just ran. A service that got that wrong would read
 * `rows.length` on a two-element array and find a member for every caller.
 */

/**
 * CREATE A CONVERSATION FROM A CALL.
 *
 * $1 call id, $2 caller (from the JWT), $3 topic (nullable).
 *
 * Returns exactly one row: { authorised, conversation_id, created, member_rows }.
 *
 * AUTHORISATION IS THE STATEMENT. The two member rows are derived from the
 * calls row itself — `calls.sharer_id` and `calls.listener_id` — and never from
 * the request body, so there is no shape of this request that opens a thread
 * with a stranger. The caller must be one of those two. `authorised` is false
 * when the call does not exist, or the caller is not in it.
 *
 * F10, BOTH HALVES, MEASURED (PostgreSQL 15.20, 2026-12-07):
 *
 *  (a) The casts are load-bearing. Without `::conversation_role` the member
 *      insert raises SQLSTATE 42804:
 *        ERROR:  column "role" is of type conversation_role but expression is
 *                of type text
 *      so the statement never ran at all in the drafted form.
 *
 *  (b) THE "BOTH CONCURRENT CALLERS GET THE SAME ID" CLAIM IS FALSE and has
 *      been deleted rather than asserted. `ON CONFLICT DO NOTHING` does not
 *      return the conflicting row, and the `existing` CTE reads this
 *      statement's own snapshot, which predates the winner's commit. So the
 *      concurrent loser gets `conversation_id = NULL` from this statement —
 *      measured, not assumed. What DOES hold, and is what the ON CONFLICT is
 *      for, is that the loser does not lose the row: the winner's conversation
 *      and both member rows are committed exactly once.
 *
 *      The usable id reaches the loser through FIND_CONVERSATION_BY_CALL, run
 *      as a SEPARATE statement afterwards. That is not a cosmetic split: at
 *      READ COMMITTED every statement takes a fresh snapshot, so the second
 *      statement sees the committed winner while a CTE in the first could not.
 *      conversations.service.ts chains them, and the spec measures the chain
 *      under genuine interleaving (two connections, the winner holding its
 *      transaction open while the loser blocks).
 *
 * The `sharer_id <> listener_id` guard keeps a self-conversation out of the
 * table. It is reachable: D9 repoints a deleted user's calls rows at one
 * tombstone uuid, so a call both of whose parties have deleted their accounts
 * shows the tombstone talking to itself. A conversation with one member breaks
 * the peer self-join every other statement here depends on.
 */
export const CREATE_CONVERSATION = `
WITH src AS (
    SELECT k.id, k.sharer_id, k.listener_id
      FROM calls k
     WHERE k.id = $1::uuid
       AND $2::uuid IN (k.sharer_id, k.listener_id)
       AND k.sharer_id <> k.listener_id
),
existing AS (
    SELECT c.id FROM conversations c JOIN src ON c.origin_call_id = src.id
),
created AS (
    INSERT INTO conversations (origin_call_id, topic)
    SELECT src.id, $3::text FROM src
     WHERE NOT EXISTS (SELECT 1 FROM existing)
    ON CONFLICT (origin_call_id) DO NOTHING
    RETURNING id
),
members AS (
    INSERT INTO conversation_members (conversation_id, user_id, role)
    SELECT created.id, r.uid, r.role
      FROM created
      CROSS JOIN (
           SELECT src.sharer_id   AS uid, 'sharer'::conversation_role   AS role FROM src
            UNION ALL
           SELECT src.listener_id AS uid, 'listener'::conversation_role AS role FROM src
      ) r
    RETURNING conversation_id
)
SELECT EXISTS (SELECT 1 FROM src)                                 AS authorised,
       COALESCE((SELECT id FROM created), (SELECT id FROM existing)) AS conversation_id,
       EXISTS (SELECT 1 FROM created)                             AS created,
       (SELECT count(*) FROM members)                             AS member_rows
`;

/**
 * The second half of the F10 repair. $1 call id, $2 caller.
 *
 * A separate statement on purpose: see CREATE_CONVERSATION (b). It re-checks
 * membership rather than trusting that the caller who lost the race was
 * authorised, because the only thing the race proves is that somebody won it.
 */
export const FIND_CONVERSATION_BY_CALL = `
SELECT c.id
  FROM conversations c
  JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = $2::uuid
 WHERE c.origin_call_id = $1::uuid
`;

/**
 * SEND. $1 conversation, $2 sender, $3 n, $4 body, $5 media id.
 *
 * Returns EXACTLY ONE ROW, ALWAYS, carrying one of seven distinguishable
 * verdicts: not_a_member, closed, not_kept, already_accepted, out_of_order,
 * bad_media, accepted. One bit of information is not enough to tell a refusal
 * from an idempotent retry, and a client that cannot tell them apart renders
 * either a false SENT or a permanent stuck PENDING.
 *
 * `FOR UPDATE OF m` on the member row is what makes `n = sent_n + 1` a real
 * test rather than a race: two concurrent sends of the same n serialise, and
 * the second reads the bumped counter and answers already_accepted. The PK
 * (conversation_id, sender_id, sender_n) is the backstop — it enforces
 * UNIQUENESS, which is what makes a retried send idempotent. It does NOT
 * enforce contiguity; a raw insert of n=3 with no n=2 succeeds
 * (007_chat_threads.sql:535-539). Contiguity is this statement's job.
 */
export const SEND_MESSAGE = `
WITH guard AS (
    SELECT m.sent_n, c.closed_at, c.kept_at
      FROM conversation_members m
      JOIN conversations c ON c.id = m.conversation_id
     WHERE m.conversation_id = $1::uuid
       AND m.user_id         = $2::uuid
       FOR UPDATE OF m
),
verdict AS (
    SELECT g.sent_n,
           CASE
             WHEN g.closed_at IS NOT NULL    THEN 'closed'
             WHEN g.kept_at   IS NULL        THEN 'not_kept'
             WHEN $3::bigint <= g.sent_n     THEN 'already_accepted'
             WHEN $3::bigint <> g.sent_n + 1 THEN 'out_of_order'
             -- md.purge_at > NOW() IS THE FOURTH TERM AND IT WAS MISSING.
             --
             -- deleted_at is only written AFTER the sweep has unlinked the bytes, and
             -- the sweep looks once an hour. So a media row that is PAST its purge_at
             -- but not yet collected still satisfied the three terms above: the send
             -- was 'accepted', the bubble said Sent, and the sweep then unlinked the
             -- bytes within the hour, leaving the recipient a permanent 404 for a
             -- message they were told had arrived. For this product that is the worst
             -- shape a bug can take — the person believes the hardest thing they had
             -- to say got there.
             --
             -- It also makes media.constants.ts's mediaRetentionMatchesTheSweep()
             -- claim true for the first time. That function asserts
             -- 721 - 1 == 30 * 24, an arithmetic identity between two constants, and
             -- was presented as guaranteeing that "a media file outlives the message
             -- that points at it". It could not: the 30 days runs from UPLOAD while
             -- the outbox backstop runs from SEND, and this statement had no purge_at
             -- term at all, so an upload left for 30 days and then sent was accepted
             -- against bytes already due for deletion. An adversary pass measured
             -- exactly that (200/accepted, last_has_media true, bytes gone on the next
             -- sweep run, recipient GET 404). With this term the anchors no longer
             -- have to agree: a doomed original cannot be attached to a new message,
             -- whatever clock doomed it.
             --
             -- No legitimate send is affected: purge_at is 30 days out for live
             -- conversation media, and step 1 only pulls it to NOW() for conversations
             -- that are closed or have lost consent, where the verdict above is
             -- already 'closed' or 'not_kept'. The refusal the client sees is
             -- bad_media, which is exactly D8's "Photo could not be sent — pick
             -- another", and not a retry that cannot work.
             WHEN $5::uuid IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM conversation_media md
                               WHERE md.id              = $5::uuid
                                 AND md.conversation_id = $1::uuid
                                 AND md.uploader_id     = $2::uuid
                                 AND md.deleted_at IS NULL
                                 AND md.purge_at > NOW())
                                             THEN 'bad_media'
             ELSE 'accepted'
           END AS v
      FROM guard g
),
ins AS (
    INSERT INTO conversation_outbox
           (conversation_id, sender_id, sender_n, body, media_id)
    SELECT $1::uuid, $2::uuid, $3::bigint, $4::text, $5::uuid
      FROM verdict WHERE v = 'accepted'
    RETURNING created_at
),
bump_member AS (
    UPDATE conversation_members m
       SET sent_n = $3::bigint
     WHERE m.conversation_id = $1::uuid AND m.user_id = $2::uuid
       AND EXISTS (SELECT 1 FROM ins)
    RETURNING m.sent_n
),
bump_conv AS (
    UPDATE conversations c
       SET last_activity_at = (SELECT created_at FROM ins),
           last_sender_id   = $2::uuid,
           last_has_media   = ($5::uuid IS NOT NULL)
     WHERE c.id = $1::uuid
       AND EXISTS (SELECT 1 FROM ins)
    RETURNING c.last_activity_at
)
SELECT COALESCE((SELECT v FROM verdict), 'not_a_member') AS verdict,
       COALESCE((SELECT sent_n FROM bump_member),
                (SELECT sent_n FROM verdict))            AS server_sent_n,
       (SELECT created_at FROM ins)                      AS accepted_at
`;

/**
 * ACK (device receipt). $1 conversation, $2 member, $3 highest n stored.
 *
 * This is the ONLY writer of acked_n, and acked_n is the watermark at which
 * bodies are destroyed. `LEAST($3, peer.sent_n)` refuses to believe a device
 * that claims to hold more than the peer ever sent; `GREATEST(m.acked_n, ...)`
 * refuses to move the watermark backwards, which would resurrect a release
 * decision already taken.
 *
 * The delete is in the same statement as the bump, so a crash cannot leave the
 * counter advanced over bodies that are still there, nor bodies gone under a
 * counter that never moved.
 */
export const ACK_MESSAGES = `
WITH bumped AS (
    UPDATE conversation_members m
       SET acked_n = GREATEST(m.acked_n, LEAST($3::bigint, peer.sent_n))
      FROM conversation_members peer
     WHERE m.conversation_id      = $1::uuid
       AND m.user_id              = $2::uuid
       AND peer.conversation_id   = m.conversation_id
       AND peer.user_id          <> m.user_id
    RETURNING m.conversation_id, m.acked_n, peer.user_id AS peer_id
),
released AS (
    DELETE FROM conversation_outbox o
     USING bumped
     WHERE o.conversation_id = bumped.conversation_id
       AND o.sender_id       = bumped.peer_id
       AND o.sender_n       <= bumped.acked_n
    RETURNING o.sender_n
)
SELECT (SELECT acked_n FROM bumped)    AS acked_n,
       (SELECT count(*) FROM released) AS bodies_released
`;

/**
 * MARK READ — the thread-open call. $1 conversation, $2 member, $3 highest n
 * on screen.
 *
 * ============================= F2 =============================
 * THIS STATEMENT MUST NOT ADVANCE acked_n. The draft
 * (chat-design/chat-statements.sql:87) had
 *
 *     acked_n = GREATEST(m.acked_n, LEAST($3::bigint, peer.sent_n)),
 *
 * in its SET list, and clamped read_n to peer.sent_n rather than to m.acked_n.
 * REPRODUCED against PostgreSQL 15.20 on a database migrated to 007, with
 * three messages in the outbox and a cold recipient device:
 *
 *   -- thread-open with n = peer_sent_n = 3, the only number the list gives a
 *   -- device that has never fetched:
 *      read_n | acked_n
 *      -------+---------
 *           3 |       3
 *   -- GET /pending for that recipient:
 *      sender_n | body
 *      ---------+------
 *      (0 rows)
 *   -- the device's next ack, honestly reporting that it holds 0:
 *      acked_n | bodies_destroyed_by_this_ack
 *      --------+------------------------------
 *      3       |                            3
 *   -- final:
 *      bodies_surviving | recipient_acked_n | recipient_read_n | sender_shows_sent
 *      -----------------+-------------------+------------------+-------------------
 *                     0 |                 3 |                3 |                 3
 *
 * Three messages the recipient's device never received, destroyed, while the
 * sender's phone holds a SENT bubble for all three.
 *
 * The same sequence against the statement below:
 *
 *      read_n | acked_n          sender_n |   body
 *      -------+---------         ---------+-----------
 *           0 |       0                 1 | message 1
 *                                       2 | message 2
 *                                       3 | message 3
 *      bodies_surviving | recipient_acked_n | recipient_read_n
 *      -----------------+-------------------+------------------
 *                     3 |                 0 |                0
 *
 * read_n is clamped to m.acked_n because you cannot have read what your own
 * device has not stored. conversation_members_read_le_acked
 * (007_chat_threads.sql:234) is the schema-level backstop for the same fact,
 * and it is a backstop, not the mechanism: a statement that relies on a CHECK
 * to stop it raises 23514 at the user instead of behaving.
 *
 * `peer` is still joined even though nothing in the SET list reads it. It is
 * the "there is a peer at all" test: a conversation whose other member has
 * deleted their account returns zero rows from here, and the caller renders
 * that as the tombstone rather than as a successful read.
 */
export const MARK_READ = `
WITH upd AS (
    UPDATE conversation_members m
       SET read_n         = GREATEST(m.read_n, LEAST($3::bigint, m.acked_n)),
           last_active_at = NOW()
      FROM conversation_members peer
     WHERE m.conversation_id    = $1::uuid
       AND m.user_id            = $2::uuid
       AND peer.conversation_id = m.conversation_id
       AND peer.user_id        <> m.user_id
    RETURNING m.read_n, m.acked_n
)
SELECT read_n, acked_n FROM upd
`;

/**
 * FETCH PENDING, account-scoped. $1 viewer, $2 limit.
 *
 * One request returns every pending body in every thread the viewer is in.
 * There is no cursor and no server-side watermark beyond the counters: the
 * range is (me.acked_n, peer.sent_n], and both ends are columns. A lost
 * response therefore costs a redelivery, not a message — nothing is deleted
 * here, only by ACK_MESSAGES.
 *
 * `c.closed_at IS NULL` keeps a closed thread from delivering anything.
 */
export const FETCH_PENDING = `
SELECT o.conversation_id, o.sender_id, o.sender_n, o.body, o.media_id, o.created_at
  FROM conversation_members me
  JOIN conversations c ON c.id = me.conversation_id AND c.closed_at IS NULL
  JOIN conversation_members peer
       ON peer.conversation_id = me.conversation_id AND peer.user_id <> me.user_id
  JOIN conversation_outbox o
       ON o.conversation_id = me.conversation_id
      AND o.sender_id       = peer.user_id
      AND o.sender_n        > me.acked_n
 WHERE me.user_id = $1::uuid
 ORDER BY o.conversation_id, o.sender_n
 LIMIT $2::int
`;

/**
 * LIST. $1 viewer, $2 limit.
 *
 * ============================= F3 =============================
 * unread = GREATEST(COALESCE(peer.sent_n,0) - me.read_n, 0), computed from the
 * two counters and NOT from count(*) over conversation_outbox. The ack is
 * immediate, so the outbox count is zero essentially always: on identical
 * state — peer sent 3, recipient's device acked 3 (bodies released), human has
 * not opened the thread — the counter formula gives 3 and the outbox formula
 * gives 0. A badge that reads 0 for three unread messages is the whole defect.
 *
 * ============================= F5 =============================
 * The ORDER BY LEADS with (c.closed_at IS NOT NULL) DESC. That term is the
 * only reason "leaving removes the thread for both" is true for a heavy user:
 * without it, enough live threads push the one tombstone off the page, the
 * client never sees state='gone', and it never deletes its local transcript.
 * Measured: 60 live kept threads plus one closed one, LIMIT 50 — 0 'gone' rows
 * without the term, 1 with it. No small fixture catches this, which is why the
 * spec seeds more than one page.
 *
 * ============================= D4 =============================
 * peer_last_active_day is gated in BOTH directions and at day granularity. A
 * viewer who has turned their own last-seen off is BLIND (mu.last_seen_enabled),
 * and a peer who has turned theirs off is HIDDEN (pu.last_seen_enabled). The
 * gated answer is NULL, which is also what "never active" looks like, so an
 * observer cannot tell "hidden" from "has not been here yet".
 *
 * There is no body, preview or plaintext column anywhere in this result. The
 * preview is rendered from the receiving phone's own archive.
 */
export const LIST_CONVERSATIONS = `
SELECT c.id,
       CASE WHEN c.closed_at IS NOT NULL THEN 'gone'
            WHEN peer.user_id IS NULL    THEN 'gone'
            WHEN c.kept_at IS NULL       THEN 'pending_keep'
            ELSE 'kept' END                            AS state,
       c.kept_at, c.keep_deadline, c.closed_at, c.last_activity_at,
       c.last_sender_id, c.last_has_media,
       peer.user_id                                    AS peer_id,
       GREATEST(COALESCE(peer.sent_n, 0) - me.read_n, 0) AS unread,
       COALESCE(peer.sent_n, 0)                        AS peer_sent_n,
       me.acked_n                                      AS my_acked_n,
       me.sent_n                                       AS my_sent_n,
       CASE WHEN mu.last_seen_enabled
             AND COALESCE(pu.last_seen_enabled, FALSE)
            THEN date_trunc('day', peer.last_active_at) END AS peer_last_active_day
  FROM conversation_members me
  JOIN conversations c ON c.id = me.conversation_id
  LEFT JOIN conversation_members peer
         ON peer.conversation_id = c.id AND peer.user_id <> me.user_id
  JOIN users mu ON mu.id = me.user_id
  LEFT JOIN users pu ON pu.id = peer.user_id
 WHERE me.user_id = $1::uuid
 ORDER BY (c.closed_at IS NOT NULL) DESC,
          (c.kept_at IS NULL) DESC,
          c.last_activity_at DESC
 LIMIT $2::int
`;

/**
 * The F3 formula's loser, kept here so the spec can run BOTH on identical state
 * in one go and show they differ. It is not used by the service and must never
 * be: it is evidence, and it is named so that nobody mistakes it for an option.
 */
export const LIST_UNREAD_FROM_OUTBOX_WRONG = `
SELECT c.id,
       (SELECT count(*) FROM conversation_outbox o
         WHERE o.conversation_id = c.id
           AND o.sender_id       = peer.user_id
           AND o.sender_n        > me.read_n) AS unread
  FROM conversation_members me
  JOIN conversations c ON c.id = me.conversation_id
  LEFT JOIN conversation_members peer
         ON peer.conversation_id = c.id AND peer.user_id <> me.user_id
 WHERE me.user_id = $1::uuid
`;

/**
 * D5 ARMING — the client reports that the session has ended.
 * $1 conversation, $2 caller, $3 the hold, as an interval.
 *
 * keep_deadline is NULL until this runs. That is the whole of D5: the clock is
 * anchored to session END as the client reports it, not to the conversation's
 * birth, because a DEFAULT NOW() + 24h would anchor it to the start of a
 * session the product requires to be untimed.
 *
 * COALESCE(c.keep_deadline, ...) makes the FIRST report win. Both phones report
 * the same session ending; a second report must not extend the hold, or either
 * party could keep an unkept conversation alive indefinitely by reporting
 * session end on a loop.
 *
 * The consequence the owner accepted under D1/D5: a phone that is force-quit,
 * killed or out of signal never reports, so keep_deadline stays NULL forever
 * and the conversation is collected only by the _unarmed backstop
 * (007_chat_threads.sql:170-172). That index is load-bearing, not
 * belt-and-braces. The statement that uses it belongs to the sweep service and
 * is not in this module.
 */
export const ARM_KEEP_DEADLINE = `
WITH upd AS (
    UPDATE conversations c
       SET keep_deadline = COALESCE(c.keep_deadline, NOW() + $3::interval)
     WHERE c.id = $1::uuid
       AND c.kept_at   IS NULL
       AND c.closed_at IS NULL
       AND EXISTS (SELECT 1 FROM conversation_members m
                    WHERE m.conversation_id = c.id AND m.user_id = $2::uuid)
    RETURNING c.keep_deadline
)
SELECT keep_deadline FROM upd
`;

/**
 * KEEP, step 1 of 3. Takes the row lock that makes mutual consent work.
 *
 * Two people answering the keep sheet at the same moment is the normal case,
 * not the edge case: the sheet appears on both phones when the session ends.
 * Without this lock both member rows get keep_at and conversations.kept_at
 * stays NULL — mutual consent producing no thread — because each transaction's
 * snapshot predates the other's write.
 *
 * It cannot be folded into one CTE with the other two. Every sub-statement of a
 * single statement sees ONE snapshot, so a CTE that reads the peer's keep_at
 * reads it as it was before the other transaction committed, even after the
 * FOR UPDATE wait completes. Three statements in one transaction at READ
 * COMMITTED is what gives steps 2 and 3 a snapshot that includes the winner.
 */
export const KEEP_LOCK = `
SELECT c.id, c.kept_at
  FROM conversations c
 WHERE c.id = $1::uuid AND c.closed_at IS NULL
   FOR UPDATE
`;

/** KEEP, step 2 of 3: record THIS person's consent. First answer wins. */
export const KEEP_MINE = `
WITH upd AS (
    UPDATE conversation_members m
       SET keep_at = COALESCE(m.keep_at, NOW())
     WHERE m.conversation_id = $1::uuid AND m.user_id = $2::uuid
    RETURNING m.keep_at
)
SELECT keep_at FROM upd
`;

/**
 * KEEP, step 3 of 3: promote to kept only when NO member is still undecided.
 *
 * Phrased as "no member lacks keep_at" rather than "both members have it" so
 * that it stays correct if a membership ever has a different cardinality, and
 * so that it reads its own transaction's step 2.
 */
export const KEEP_PROMOTE = `
WITH upd AS (
    UPDATE conversations c
       SET kept_at = COALESCE(c.kept_at, NOW())
     WHERE c.id = $1::uuid
       AND c.closed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM conversation_members m
                        WHERE m.conversation_id = c.id AND m.keep_at IS NULL)
    RETURNING c.kept_at
)
SELECT kept_at FROM upd
`;

/**
 * LEAVE. $1 conversation, $2 caller.
 *
 * Sets closed_at and nothing else. The row STAYS, which is the point: the list
 * serves an explicit state='gone' tombstone to both phones so that "they left"
 * is a thing the client is told, not a thing it infers from an absence. A
 * client that deletes a transcript on absence destroys both archives the first
 * time one query returns an empty page.
 *
 * COALESCE keeps the first leaver's instant, so the 30-day tombstone hold is
 * measured from when the conversation actually closed.
 */
export const LEAVE_CONVERSATION = `
WITH upd AS (
    UPDATE conversations c
       SET closed_at = COALESCE(c.closed_at, NOW())
     WHERE c.id = $1::uuid
       AND EXISTS (SELECT 1 FROM conversation_members m
                    WHERE m.conversation_id = c.id AND m.user_id = $2::uuid)
    RETURNING c.closed_at
)
SELECT closed_at FROM upd
`;

/**
 * How long an unkept conversation is held once a session end has been reported.
 *
 * 24 hours, to match D6: the owner chose to let a pending-keep transcript sit
 * in the phone's filesDir as plaintext for at most 24 hours, so a server-side
 * hold longer than that would leave the question alive after the local copy
 * the answer applies to is gone.
 *
 * NOT the 30-day interval. That one is the CLOSED-and-kept tombstone hold, it
 * lives in the sweep's predicate, and OWNER-DECISIONS.md records it as still
 * unanswered with 30 days as the default to use and flag. Nothing in this
 * module names it.
 */
export const KEEP_WINDOW = '24 hours';
