/**
 * Every statement the report path runs, as a named constant.
 *
 * SAME DISCIPLINE AS conversations.sql.ts, AND FOR THE SAME REASON: the schema is owned
 * by backend/migrations/007_chat_threads.sql and 008_media_provenance_and_pairing.sql,
 * synchronize is off (src/config/database.config.ts), there is no entity for any of
 * these tables, and a second description of them is a second thing to keep in step. The
 * specs execute these exact bytes.
 *
 * THE THREE COMPLETENESS CHECKS ARE SATISFIED BY CONSTRUCTION, NOT BY RETRY.
 * 007_chat_threads.sql:374-394 declares:
 *
 *   report_evidence_file_complete  — kind 'file' needs evidence_path, a 64-hex sha256
 *                                    and byte_size > 0.
 *   report_evidence_text_complete  — kind 'text' needs a non-empty body.
 *   report_evidence_one_artefact   — body IS NULL OR evidence_path IS NULL.
 *
 * So each INSERT below is written for exactly one kind: the text inserts name `body` and
 * never name `evidence_path`, and the file insert names `evidence_path`, `sha256` and
 * `byte_size` and never names `body`. Nothing here catches a 23514 and tries again; a
 * 23514 from any of these would be a defect in the statement, not a condition to handle.
 *
 * 008 adds report_evidence_source_media_is_file (source_media_id IS NULL OR
 * evidence_kind = 'file'), which the same split satisfies: only the file insert supplies
 * source_media_id.
 */

/**
 * D7's hold. Ninety days, as one literal, used by every insert below and by nothing
 * else — so the published number and the stored number cannot drift.
 *
 * It is written as `NOW() + $n::interval` rather than as an expression computed in
 * TypeScript. The row's created_at defaults to NOW() in the same statement and NOW() is
 * the transaction timestamp, so `purge_at - created_at` is EXACTLY this interval on
 * every row, which is what the spec asserts. A Date computed in the API process would
 * instead be "90 days minus however long the round trip took", which is not an
 * assertion anything can make exactly.
 */
export const EVIDENCE_HOLD = '90 days';

/**
 * Is the caller a member of this conversation, and who is the other side?
 *
 * THE GO SIDE'S RULE, NOT A NEW ONE. hub.go's handleReport resolves the reported user as
 * the OTHER side of the call and refuses a reporter who is neither side with
 * "notInCall" (backend/ws-signaling/internal/hub/hub.go:1133-1147). The comment there
 * says why in detail: a callId is not a secret, so a third party holding one could
 * manufacture a report naming that call's sharer, and under D7 that report outlives both
 * accounts — a misattribution nobody can ever get removed. This statement enforces the
 * same rule against the conversation: zero rows means the caller is not a member, and
 * the service turns that into a 403.
 *
 * reported_user_id IS DERIVED, NEVER SUPPLIED. There is no reportedUserId field in the
 * DTO. The peer comes from conversation_members, so there is nothing to forge.
 *
 * LEFT JOIN, not JOIN, on the peer. A one-member conversation is legal — 008's own
 * comment says the one-per-role unique constraint "does not forbid a conversation with
 * ONE member" — and a report about such a conversation must still be filable, with a
 * NULL reported_user_id. reports.reported_user_id is nullable since
 * 004_conversation_controls.sql dropped its NOT NULL. An inner join would answer zero
 * rows and the caller would read "not a member" about a conversation they are in.
 *
 * At most one peer row comes back: 008's conversation_members_one_per_role caps the
 * table at one row per (conversation_id, role) and conversation_role has two values
 * (007_chat_threads.sql:48).
 */
export const FIND_REPORTABLE_CONVERSATION = `
SELECT c.id              AS conversation_id,
       c.origin_call_id  AS origin_call_id,
       peer.user_id      AS reported_user_id
  FROM conversations c
  JOIN conversation_members me
    ON me.conversation_id = c.id
   AND me.user_id         = $2::uuid
  LEFT JOIN conversation_members peer
    ON peer.conversation_id = c.id
   AND peer.user_id        <> me.user_id
 WHERE c.id = $1::uuid
`;

/**
 * The report row itself.
 *
 * reports.conversation_id is 007's addition and is ON DELETE SET NULL
 * (007_chat_threads.sql:308-309): a report about a conversation survives the
 * conversation being swept, or the abuser destroys the case by leaving. call_id is
 * copied from conversations.origin_call_id, which is NOT NULL (007_chat_threads.sql:122),
 * so the report keeps a handle on the call even after conversation_id is nulled.
 */
export const INSERT_REPORT = `
WITH ins AS (
  INSERT INTO reports (call_id, reporter_user_id, reported_user_id, reason, details,
                       block_requested, conversation_id)
  VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::boolean, $7::uuid)
  RETURNING id, created_at
)
SELECT id, created_at FROM ins
`;

/**
 * COPY a message body we still hold out of conversation_outbox into report_evidence.
 *
 * A MESSAGE BODY IS DESTROYED ON DELIVERY. The ack deletes it (conversations.sql.ts's
 * ACK_MESSAGES) and the 30-day backstop deletes whatever the ack never reached
 * (conversations.sweep.ts step 5). So by the time anyone files a report the row is
 * usually gone, and this statement is written so that that case inserts NOTHING and
 * returns NO ROWS: the INSERT ... SELECT FROM src is over an empty set. The service
 * reports that back as `body_already_destroyed`. It does NOT fall back to the reporter's
 * copy, because then a pasted claim would be stored as if we had witnessed it, which is
 * the one thing evidence_source exists to prevent.
 *
 * It is a COPY and not a move: nothing here deletes the outbox row. The conversation
 * keeps working, the recipient can still fetch, and the evidence has its own purge_at.
 *
 * `char_length(coalesce(body,'')) > 0` is in the source predicate, not left to the
 * CHECK. A media-only outbox row has a NULL body (007's
 * conversation_outbox_has_content admits body NULL with a media_id), and selecting it
 * would build a text row with no text — a 23514 from report_evidence_text_complete. The
 * predicate turns that into "nothing to copy" instead of an exception.
 *
 * THE ENVELOPE RECORDS WHAT WE ACTUALLY HAVE, INCLUDING WHAT WE DO NOT HAVE.
 * signature_present is read from the column, so it is a measurement and not a claim: at
 * this commit conversation_outbox.sender_key_id and .signature are never written by
 * anything, so it is false on every row, and the note says so in words that do not
 * promise a scheme that does not exist. D2 is unimplemented; this statement does not
 * pretend otherwise and does not invent a signing scheme.
 */
export const COPY_SERVER_HELD_TEXT = `
WITH src AS (
  SELECT o.conversation_id, o.sender_id, o.sender_n, o.body, o.created_at,
         o.sender_key_id, o.signature
    FROM conversation_outbox o
   WHERE o.conversation_id = $1::uuid
     AND o.sender_id       = $2::uuid
     AND o.sender_n        = $3::bigint
     AND char_length(coalesce(o.body, '')) > 0
),
ins AS (
  INSERT INTO report_evidence
         (id, report_id, conversation_id, purge_at, evidence_kind, evidence_source,
          body, content_type, envelope)
  SELECT $4::uuid, $5::uuid, src.conversation_id, NOW() + $6::interval,
         'text'::evidence_kind, 'server_held'::evidence_source,
         src.body, 'text/plain',
         jsonb_build_object(
           'provenance',          'conversation_outbox',
           'witnessed_by_server', true,
           'sender_id',           src.sender_id,
           'sender_n',            src.sender_n,
           'sent_at',             src.created_at,
           'copied_at',           NOW(),
           'signature_present',   (src.signature IS NOT NULL),
           'signature_verified',  false,
           'signature_note',
           'Not verified. The server copied this body out of its own ' ||
           'conversation_outbox, so its provenance is the server''s own write path. ' ||
           'Per-message sender signatures (D2) are declared in the schema and are ' ||
           'populated by nothing at this commit, and there is no key-registration ' ||
           'endpoint, so no cryptographic attestation of the sender exists for any row.'
         )
    FROM src
  RETURNING id, created_at, purge_at
)
SELECT id, created_at, purge_at FROM ins
`;

/**
 * Store what the REPORTER PASTED, marked as exactly that.
 *
 * This is not evidence of anything on its own and the row says so three times over: the
 * evidence_source enum value is 'reporter_supplied' (007_chat_threads.sql:56-60 spells
 * out that it is "worthless on its own"), the envelope's witnessed_by_server is false,
 * and the envelope's signature_note states in plain words why it cannot currently be
 * verified. It is stored because a destroyed body leaves the reporter's copy as the only
 * account of what was said, and refusing it would mean a report about a text message can
 * carry no text at all.
 *
 * It takes no sender_n and no sender_id: there is nothing to key it to, because nothing
 * about it was observed by us. Attributing it would be the lie.
 */
export const INSERT_REPORTER_SUPPLIED_TEXT = `
WITH ins AS (
  INSERT INTO report_evidence
         (id, report_id, conversation_id, purge_at, evidence_kind, evidence_source,
          body, content_type, envelope)
  VALUES ($1::uuid, $2::uuid, $3::uuid, NOW() + $4::interval,
          'text'::evidence_kind, 'reporter_supplied'::evidence_source,
          $5, 'text/plain',
          jsonb_build_object(
            'provenance',          'reporter_supplied',
            'witnessed_by_server', false,
            'pasted_by',           $6::uuid,
            'copied_at',           NOW(),
            'signature_present',   false,
            'signature_verified',  false,
            'signature_note',
            'UNVERIFIED AND CURRENTLY UNVERIFIABLE. This text was pasted by the ' ||
            'reporter and the server never held it. D2 says per-message sender ' ||
            'signatures are what would make a pasted transcript provable; ' ||
            'conversation_outbox.sender_key_id and .signature are populated by nothing ' ||
            'at this commit and there is no key-registration endpoint, so there is no ' ||
            'key and no signature to check this against. Treat it as the reporter''s ' ||
            'assertion, not as a record of what was sent.'
          ))
  RETURNING id, created_at, purge_at
)
SELECT id, created_at, purge_at FROM ins
`;

/**
 * The media row a report cites, if it is in THIS conversation and still has bytes.
 *
 * The conversation_id in the predicate is what stops a reporter citing a file from
 * somebody else's conversation into their own report. deleted_at IS NULL is what stops
 * citing a row whose bytes the sweep has already unlinked — a path with no file would
 * copy zero bytes and byte_size > 0 would refuse it anyway (007_chat_threads.sql:377).
 */
export const FIND_CITED_MEDIA = `
SELECT md.id, md.object_path, md.content_type, md.byte_size::text AS byte_size,
       md.purge_at
  FROM conversation_media md
 WHERE md.id              = $1::uuid
   AND md.conversation_id = $2::uuid
   AND md.deleted_at IS NULL
`;

/**
 * A copied FILE, with its own path, its own sha256 and its own byte_size.
 *
 * ITS OWN EVERYTHING IS THE POINT. D7's evidence outlives the conversation and both
 * accounts, and conversation_media purges on a 30-day clock while this purges on a
 * 90-day one, so for the last 60 days of this row's life the original is gone. A row
 * that pointed at the original's object_path would be evidence that evaporates when the
 * thing it describes is swept. evidence_path is UNIQUE (007_chat_threads.sql:364), so
 * two reports citing the same original get two copies under two paths and the purge's
 * unlink stays one-to-one with a row.
 *
 * source_media_id is 008's bare uuid. It records which original these bytes came from
 * and it is NOT a foreign key, deliberately: 008's own comment measured both
 * alternatives, and SET NULL erases the provenance at day 30 of a 90-day hold while
 * CASCADE deletes the evidence D7 says survives. Populating it is what lets the sweep's
 * step 1 ask "is this original cited by a live report" — see this module's
 * README-by-comment in reports.service.ts for the predicate that is still missing there.
 *
 * sha256 and byte_size describe THE BYTES WE HASHED, passed in by the service, not the
 * values recorded on the original row. The original's recorded byte_size goes in the
 * envelope next to a boolean saying whether the two agreed, so a disagreement is a fact
 * on the row rather than a silent overwrite.
 */
export const INSERT_SERVER_HELD_FILE = `
WITH ins AS (
  INSERT INTO report_evidence
         (id, report_id, conversation_id, purge_at, evidence_kind, evidence_source,
          evidence_path, sha256, byte_size, content_type, source_media_id, envelope)
  VALUES ($1::uuid, $2::uuid, $3::uuid, NOW() + $4::interval,
          'file'::evidence_kind, 'server_held'::evidence_source,
          $5, $6, $7::bigint, $8, $9::uuid,
          jsonb_build_object(
            'provenance',             'conversation_media',
            'witnessed_by_server',    true,
            'source_media_id',        $9::uuid,
            'source_byte_size',       $10::bigint,
            'copy_byte_size',         $7::bigint,
            'byte_size_agrees',       ($7::bigint = $10::bigint),
            'copied_at',              NOW(),
            'signature_present',      false,
            'signature_verified',     false,
            'signature_note',
            'Not signed. These bytes were copied by the server from its own ' ||
            'conversation_media object, so the provenance is the server''s own upload ' ||
            'path; the sha256 on this row is of the copy. No per-device signature ' ||
            'scheme (D2) is implemented at this commit.'
          ))
  RETURNING id, created_at, purge_at
)
SELECT id, created_at, purge_at FROM ins
`;

/**
 * Withdraw a file evidence row whose bytes could not be written after all.
 *
 * WHY A ROW IS INSERTED BEFORE ITS BYTES EXIST, AND WHY THIS STATEMENT IS THE REPAIR.
 *
 * 007_chat_threads.sql:256-258 fixes the invariant for stored objects: write the row
 * first, so a crash leaves "a row with no file (the read path 404s, which is correct)
 * and never a file with no row, so nothing becomes unfindable-to-delete". Bytes with no
 * row are a retention leak that nothing can ever find; a row with no bytes is a lie that
 * the sweep collects on schedule. So the row is committed first and the copy is written
 * after.
 *
 * When the write then fails, this statement makes the row stop claiming to be evidence:
 * deleted_at = NOW() means "the bytes are not there" in exactly the sense the sweep
 * already uses (conversations.sweep.ts writes deleted_at only after a successful
 * unlink), and purge_at = NOW() hands it to step 4's `purge_at <= NOW() AND deleted_at
 * IS NOT NULL` delete on the next run. The caller is told the citation was not stored.
 */
export const WITHDRAW_FILE_EVIDENCE = `
WITH upd AS (
  UPDATE report_evidence
     SET deleted_at = NOW(), purge_at = NOW()
   WHERE id = $1::uuid
     AND deleted_at IS NULL
  RETURNING id
)
SELECT id FROM upd
`;

/**
 * THE PREDICATE conversations.sweep.ts STEP 1 DOES NOT YET CARRY.
 *
 * Exported as DATA, not as something this module runs in production. 008's header
 * (backend/migrations/008_media_provenance_and_pairing.sql:62-67) says what step 1 can
 * now ask once source_media_id is populated, and says writing it is not that file's job.
 * It is not this module's job either: conversations.sweep.ts is not owned here, and
 * rewiring somebody else's sweep from a report writer would be a change nobody reviewed.
 *
 * So this is here for two honest uses: the spec runs it against rows this module really
 * wrote, which proves the column is populated with a value that predicate can read, and
 * the structured handover quotes it verbatim as the change the sweep's owner has to make.
 * Until they do, step 1 still dooms a cited original — and the copy is what keeps that
 * from being evidence loss.
 */
export const STEP1_CITED_ORIGINAL_PREDICATE = `
SELECT md.id
  FROM conversation_media md
 WHERE md.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1
                     FROM report_evidence re
                    WHERE re.source_media_id = md.id
                      AND re.deleted_at IS NULL
                      AND re.purge_at > NOW())
`;
