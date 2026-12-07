-- 007_chat_threads.sql — the conversation schema.
--
-- WHY 007 AND NOT 005 OR 006.
--
-- RULING-F1 names this file "005_chat_threads.sql". That number went to
-- 005_delete_account_fks.sql, and 006 went to 006_delete_account_share_cascade.sql.
-- Both are on disk and settled. deploy/migrate.sh:238-242 refuses two migrations that
-- share a number, so the only safe name is the next free one. MEASURED, 2026-12-07:
-- `ls backend/migrations/` shows 001..006, and 006 was observed being rewritten in
-- place during this session, so it is live work and not a free slot.
--
-- Applied exactly once by deploy/migrate.sh, inside one transaction, with its sha256
-- recorded in schema_migrations. So: no IF NOT EXISTS discipline, no DROP-before-ADD,
-- and CREATE TYPE is free. It also means this file can never be edited after it ships
-- (deploy/migrate.sh:260-267) — a correction is a new numbered file.
--
-- It is NOT declared no-transaction: it adds no enum VALUE to an existing type, only
-- whole new types, which PostgreSQL 15 is happy to create and use in one transaction.
--
-- ---------------------------------------------------------------------------------
-- WHERE THIS DEPARTS FROM THE DRAFT, AND WHAT MEASUREMENT DECIDED IT
--
-- (1) keep_deadline is NULLABLE WITH NO DEFAULT. The draft declares it NOT NULL.
--     MEASURED on PostgreSQL 15.20, against a database built from 001+..+006 plus the
--     draft's own DDL, running POST /conversations as the design specifies it (insert
--     the conversation and both member rows in one statement, supplying no deadline
--     because D5 arms it at client-reported SESSION END, which has not happened yet):
--
--       ERROR:  23502: null value in column "keep_deadline" of relation
--               "conversations" violates not-null constraint
--       SELECT count(*) FROM conversations  ->  0
--
--     So NOT NULL does not protect the clock; it means no conversation is ever created
--     and the feature is dead on arrival. Nullable is correct under every anchor the
--     owner might still pick, which is why the column is decidable even though the
--     anchor is not. NULL means "not armed yet", and the _unarmed sweep index below is
--     what collects those rows.
--
-- (2) TWO partial sweep indexes, not the draft's one. See the indexes themselves.
--
-- (3) report_evidence is the rich table, not the draft's path-only one.
--
-- (4) No last_read_n, no last_body or preview column of any kind, and no
--     conversation_touch trigger. One writer, one statement.

-- ============================================================= types

CREATE TYPE conversation_role AS ENUM ('sharer', 'listener');

-- Evidence is EITHER a copied message body OR a copied file. Two enums rather than
-- free text, because D3's cost is that every retained category has to be enumerable:
-- a privacy page cannot publish an open set.
CREATE TYPE evidence_kind AS ENUM ('text', 'file');

-- 'server_held'       — we copied it from our own conversation_outbox/conversation_media,
--                       so its provenance is ours.
-- 'reporter_supplied' — the reporter pasted it. Worthless on its own; verifiable ONLY
--                       when the envelope carries a signature and the public key that
--                       signed it (D2). That is what the signing key below is for.
CREATE TYPE evidence_source AS ENUM ('server_held', 'reporter_supplied');

-- ===================================================== device signing keys
--
-- D2: per-message sender signatures, ONE STABLE KEY PER DEVICE.
--
-- READ THIS BEFORE CHANGING ANYTHING HERE.
--
-- A STABLE PER-DEVICE KEY MAKES AN ANONYMOUS USER LINKABLE ACROSS CONVERSATIONS BY
-- THE SERVICE. public_key is UNIQUE, so it is a durable identifier for a device; every
-- conversation that device ever signs a message in can be tied back to the same row,
-- and through user_id to the same account. This is a deanonymisation capability over
-- special-category health data. THE PRODUCT OWNER WAS TOLD THIS IN THOSE TERMS AND
-- ACCEPTED IT (D2, and ADR-001's note that D2 + D3 together are exactly that). It is
-- not an oversight, it is not softened, and it must be stated on the privacy page.
--
-- THE MINIMUM SHAPE THAT MAKES A PASTED TRANSCRIPT VERIFIABLE is this table plus the
-- two signature columns on conversation_outbox: a verifier needs the bytes, the
-- signature over them, and the key that produced it. Nothing less closes the loop, and
-- anything more (key history, attestation, rotation chains) is not needed to verify one
-- pasted message and would retain more.
--
-- A key is RETIRED by setting revoked_at, never by deleting the row: deleting it would
-- make every message it ever signed unverifiable, which is the opposite of the point.
CREATE TABLE device_signing_keys (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- One algorithm, checked, so a verifier never has to guess. Widening this is a new
    -- migration and a deliberate decision, not a config change.
    algorithm   TEXT NOT NULL CHECK (algorithm = 'ed25519'),

    -- Raw 32-byte Ed25519 public key. UNIQUE is the linkability mechanism named above;
    -- it is also what stops two accounts claiming the same device key.
    public_key  BYTEA NOT NULL UNIQUE CHECK (octet_length(public_key) = 32),

    revoked_at  TIMESTAMPTZ
);
CREATE INDEX idx_device_signing_keys_user ON device_signing_keys (user_id);

-- ============================================================ conversations

CREATE TABLE conversations (
    id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- The call this conversation came out of. UNIQUE is what makes POST /conversations
    -- idempotent under ON CONFLICT (origin_call_id); the FK is what stops a
    -- conversation existing for a call that does not.
    --
    -- CAN A VOICE MATCH CREATE A CONVERSATIONS ROW WITH THIS SCHEMA AS WRITTEN?
    -- YES. MEASURED: `calls` carries no mode, is_text or similar column (001_init.sql
    -- creates id, created_at, updated_at, share_id, sharer_id, listener_id, start_time,
    -- end_time, duration_seconds, status, ended_by, reason_code, webrtc_metadata, and
    -- 002/003 add none), so nothing here can tell a voice call from a text one and
    -- nothing here refuses one. The ADR's "BUILD 2's create gate is text-only"
    -- foreclosure is entirely in the CREATE GATE — the pairing assertion and the
    -- endpoint that checks it — and not in this table. If the owner later decides a
    -- voice match may be kept, NO DDL CHANGE IS REQUIRED; the change is to whatever
    -- refuses to call POST /conversations for a voice match. Flagged, not decided:
    -- this file takes no position on whether it should.
    origin_call_id   UUID NOT NULL UNIQUE REFERENCES calls(id) ON DELETE CASCADE,

    topic            TEXT,

    -- NULLABLE, NO DEFAULT. See (1) in the header for the measurement.
    --
    -- NULL        = not armed. No session end has been reported for this conversation.
    --               Collected by idx_conversations_sweep_unarmed, on created_at.
    -- NOT NULL    = armed. The instant after which an unkept conversation is swept.
    --               Collected by idx_conversations_sweep_due, on keep_deadline.
    --
    -- D5: armed by SESSION END AS THE CLIENT REPORTS IT. A phone that is force-quit,
    -- killed or out of signal NEVER REPORTS, so for those conversations this column
    -- stays NULL for ever and the _unarmed index is the only thing that ever collects
    -- them. That is why there are two indexes and not one.
    keep_deadline    TIMESTAMPTZ,

    kept_at          TIMESTAMPTZ,
    closed_at        TIMESTAMPTZ,

    -- THE CONVERSATION LIST'S ENTIRE PAYLOAD, other than the counters on the member
    -- rows. Written by the send statement itself, in the same statement that accepts
    -- the body, and NEVER undone when the body is released. There is NO TRIGGER: one
    -- writer, one statement.
    --
    -- There is NO last_body and NO preview column of any kind. The list carries no
    -- plaintext at all; the preview is rendered from the receiving phone's own archive.
    last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_sender_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    last_has_media   BOOLEAN NOT NULL DEFAULT FALSE
);

-- THE TWO SWEEP INDEXES. The draft carries one, on (keep_deadline) WHERE kept_at IS
-- NULL, and that one index cannot see an unarmed row: with keep_deadline NULL the row
-- is in the index with a NULL key and no `keep_deadline < NOW()` predicate will ever
-- match it. So an unarmed conversation would be retained for ever — the exact opposite
-- of default-no-persistence.
--
-- _due: armed and unkept. The ordinary path. Scanned by `keep_deadline < NOW()`.
CREATE INDEX idx_conversations_sweep_due
    ON conversations (keep_deadline)
    WHERE kept_at IS NULL AND keep_deadline IS NOT NULL;

-- _unarmed: never armed and unkept. LOAD-BEARING, per D5 — not belt-and-braces. This
-- is the ONLY thing that ever collects a conversation whose client died without
-- reporting a session end, and the sweep that uses it (`created_at < NOW() - <backstop>`)
-- is what D1's ~9-day worst case is a statement about. Deleting this index does not
-- make the sweep slow, it makes a population of conversations immortal.
CREATE INDEX idx_conversations_sweep_unarmed
    ON conversations (created_at)
    WHERE kept_at IS NULL AND keep_deadline IS NULL;

-- Serving the tombstone: a closed conversation has to be findable to be reported as
-- 'gone', and to be swept 30 days after closing.
CREATE INDEX idx_conversations_closed
    ON conversations (closed_at) WHERE closed_at IS NOT NULL;

-- ================================================= members and the counters

CREATE TABLE conversation_members (
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,

    -- ON DELETE CASCADE, named explicitly. Migration 005 and 006 turned "DELETE FROM
    -- users works" into a guarantee that deploy/test-migrations.sh case 9b asserts by
    -- walking the delete outwards. Every FK this file adds to users(id) therefore
    -- names an action. Membership is not evidence and not a record about anyone else,
    -- so it goes with the account.
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,

    role            conversation_role NOT NULL,
    keep_at         TIMESTAMPTZ,

    -- (1) ACCEPTED FROM THIS MEMBER. The highest sender_n the server has accepted from
    -- this member in this conversation. Advanced ONLY by the send statement, which
    -- accepts n = sent_n + 1 and refuses anything else.
    --
    -- THIS COLUMN, NOT THE OUTBOX PRIMARY KEY, IS WHAT MAKES CONTIGUITY STRICT.
    -- MEASURED: a raw `INSERT INTO conversation_outbox` of n=3 with no n=2 present
    -- succeeds — the PK (conversation_id, sender_id, sender_n) constrains UNIQUENESS,
    -- which is the idempotency of a retry, and says nothing about gaps. The gap is
    -- refused by the send statement's `$3 = sent_n + 1` test against this counter,
    -- which answers 'out_of_order' and inserts nothing. Anyone reading "the PK enforces
    -- strict contiguity" should read this comment instead.
    --
    -- That refusal is what makes a scalar sufficient: the accepted set is exactly
    -- 1..sent_n, a gap is not representable through the write path, and no row can ever
    -- appear below a value the counter has already passed. This is the idempotency
    -- record, and it OUTLIVES THE BODY.
    sent_n          BIGINT NOT NULL DEFAULT 0 CHECK (sent_n >= 0),

    -- (2) RECEIVED BY THIS MEMBER'S DEVICE. Highest peer sender_n this member's phone
    -- has durably written. The server releases bodies at or below it. Written by the
    -- ack call, background push handler included.
    acked_n         BIGINT NOT NULL DEFAULT 0 CHECK (acked_n >= 0),

    -- (3) READ BY THIS MEMBER'S HUMAN. unread = peer.sent_n - me.read_n.
    -- Written ONLY by the explicit thread-open call, never by the push handler. That is
    -- the whole reason it is a third counter and not a reuse of (2).
    --
    -- There is NO last_read_n. It was deleted deliberately: a fourth counter that
    -- duplicates (3) is a second opinion about the same fact.
    read_n          BIGINT NOT NULL DEFAULT 0 CHECK (read_n >= 0),

    last_active_at  TIMESTAMPTZ,

    -- A human cannot have read a message their device never received. This is the
    -- schema-level backstop for the defect that destroyed undelivered messages: a
    -- mark-read that advanced acked_n acknowledged bodies the device never got, after
    -- which the fetch returned nothing for ever and the next ack deleted them. The
    -- statement-level fix is to drop acked_n from the read statement's SET list
    -- (RULING-F2); this CHECK is what makes a regression of it raise 23514 instead of
    -- silently destroying three messages.
    CONSTRAINT conversation_members_read_le_acked CHECK (read_n <= acked_n),

    PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX idx_conv_members_user ON conversation_members (user_id);

-- ==================================================================== media

CREATE TABLE conversation_media (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    uploader_id     UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    object_path     TEXT NOT NULL UNIQUE,
    content_type    TEXT NOT NULL
        CHECK (content_type IN ('image/jpeg','image/png','audio/mp4','video/mp4')),
    byte_size       BIGINT NOT NULL CHECK (byte_size > 0),

    -- RAISED, never lowered, when a report cites the file. Set to NOW() by the sweep to
    -- doom media in a consent-lost or closed conversation.
    purge_at        TIMESTAMPTZ NOT NULL,

    -- Set AFTER the bytes are unlinked, never before: a crash between the two leaves a
    -- row with no file (the read path 404s, which is correct) and never a file with no
    -- row, so nothing becomes unfindable-to-delete.
    deleted_at      TIMESTAMPTZ
);
CREATE INDEX idx_conv_media_sweep
    ON conversation_media (purge_at) WHERE deleted_at IS NULL;

-- =================================================================== outbox
--
-- THE BODY, AND NOTHING ELSE. No preview is read from here, no unread count is computed
-- from here, no idempotency decision is made from here. The PK prefix
-- (conversation_id, sender_id) is the fetch's index range and the ack's delete range,
-- so no secondary index is needed and nothing orders by created_at.
--
-- NOTHING IN THIS TABLE OUTLIVES DELIVERY. Every row is deleted when the recipient's
-- device acknowledges it. That is why no column here carries a RETAINED comment: the
-- enumeration D3 requires is the set of RETAINED columns, and this table is not in it.
CREATE TABLE conversation_outbox (
    conversation_id UUID   NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id       UUID   NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sender_n        BIGINT NOT NULL CHECK (sender_n > 0),
    body            TEXT CHECK (body IS NULL OR char_length(body) <= 2000),
    media_id        UUID REFERENCES conversation_media(id) ON DELETE CASCADE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- D2: the signature over this message, and the device key that produced it. These
    -- travel to the recipient with the body, so the recipient's own archive holds the
    -- proof and a transcript pasted into a report months later is still verifiable.
    --
    -- ON DELETE CASCADE rather than SET NULL so that the pairing below can be a CHECK:
    -- a signature with no key to check it against is not a weaker proof, it is not a
    -- proof. A key is retired with revoked_at, not deleted, so this cascade is not a
    -- path anything is expected to take.
    sender_key_id   UUID REFERENCES device_signing_keys(id) ON DELETE CASCADE,
    signature       BYTEA CHECK (signature IS NULL OR octet_length(signature) = 64),

    CONSTRAINT conversation_outbox_signature_paired
        CHECK ((signature IS NULL) = (sender_key_id IS NULL)),

    -- An empty message is not a message. `body IS NOT NULL` alone would admit the empty
    -- string, which renders as a blank bubble nobody can delete, so the test is on
    -- length and not on nullity.
    CONSTRAINT conversation_outbox_has_content
        CHECK (char_length(coalesce(body, '')) > 0 OR media_id IS NOT NULL),

    PRIMARY KEY (conversation_id, sender_id, sender_n)
);

-- ================================================= reports and the evidence

-- SET NULL, not CASCADE: a report about a conversation must survive the conversation
-- being swept, or the abuser destroys the case by leaving.
ALTER TABLE reports ADD COLUMN conversation_id UUID
    REFERENCES conversations(id) ON DELETE SET NULL;

-- D7: report_evidence MAY hold a 90-day record that SURVIVES BOTH ACCOUNTS.
--
-- HOW THE SURVIVAL IS MADE REAL, and what had to be checked to make it real:
--
--   * The only foreign key on this table is report_id -> reports(id). There is
--     deliberately NO foreign key to users and NO foreign key to conversations.
--   * `reports` itself survives a user delete: 004_conversation_controls.sql made
--     reporter_user_id, reported_user_id and reviewed_by all ON DELETE SET NULL, so
--     deleting either party nulls a column and keeps the row. MEASURED: delete BOTH
--     users and the reports row and this evidence row are both still present.
--   * So the cascade that could have reached here does not exist. CASCADE from reports
--     is correct and is not a hole: a report cannot be deleted by either party, only by
--     the 90-day purge, and when the case goes the evidence should go with it.
--   * conversation_id below is a BARE UUID WITH NO FOREIGN KEY, on purpose. The whole
--     point of copying evidence is that it outlives the conversation; a FK with SET
--     NULL would erase which conversation it came from at exactly the moment that
--     becomes the only remaining record of it.
--
-- CONSEQUENCE THE OWNER ACCEPTED AND THE PRIVACY PAGE MUST SAY IN PLAIN WORDS:
-- "Delete Account" no longer deletes everything. One person, acting alone, can create a
-- record about another that NEITHER of them can remove.
--
-- NOTHING PURGES THIS TABLE TODAY. The 90-day hold promised in the app and on the
-- privacy page is, until RULING-F4 step 4 is built, UNBOUNDED. purge_at and deleted_at
-- below are the storage for that sweep, not the sweep.
CREATE TABLE report_evidence (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    report_id       UUID NOT NULL REFERENCES reports(id) ON DELETE CASCADE,

    -- No FK. See above.
    conversation_id UUID,

    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    purge_at        TIMESTAMPTZ NOT NULL,

    evidence_kind   evidence_kind   NOT NULL,
    evidence_source evidence_source NOT NULL,

    -- A copied file. UNIQUE so the same stored object cannot be registered twice and so
    -- the purge's unlink is a one-to-one with a row.
    evidence_path   TEXT UNIQUE,
    sha256          TEXT,
    byte_size       BIGINT,

    -- A copied message body.
    body            TEXT,
    content_type    TEXT,

    -- D2's verifiable pairing record: the signature, the public key that signed it, and
    -- whatever else is needed to re-check a pasted transcript without consulting a
    -- table that may be gone. DECLARING THIS COLUMN IS NOT THE SAME AS WRITING IT —
    -- nothing populates it yet.
    envelope        JSONB,

    deleted_at      TIMESTAMPTZ,

    -- THE THREE COMPLETENESS CHECKS. A row may not lie about what it is.
    --
    -- (i) a row that claims to be a file must actually locate and fix that file. A path
    -- with no sha256 cannot be shown to be the bytes that were reported, and a path with
    -- no byte_size cannot be checked against what is on disk. The hash shape is part of
    -- the claim: 'unknown' is not a sha256.
    CONSTRAINT report_evidence_file_complete CHECK (
        evidence_kind <> 'file'
        OR (evidence_path IS NOT NULL
            AND sha256    IS NOT NULL AND sha256 ~ '^[0-9a-f]{64}$'
            AND byte_size IS NOT NULL AND byte_size > 0)
    ),

    -- (ii) a row that claims to be text must carry the text. An empty string is not a
    -- quoted message, for the same reason an empty outbox body is not a message.
    CONSTRAINT report_evidence_text_complete CHECK (
        evidence_kind <> 'text'
        OR (body IS NOT NULL AND char_length(body) > 0)
    ),

    -- (iii) and it may not be both. One row, one artefact: a row holding a body AND a
    -- path is two pieces of evidence wearing one evidence_kind, one purge_at and one
    -- deleted_at, so the purge would unlink the file and leave the row looking live, or
    -- delete the quoted text while the file was still cited.
    CONSTRAINT report_evidence_one_artefact CHECK (
        body IS NULL OR evidence_path IS NULL
    )
);
CREATE INDEX idx_report_evidence_sweep
    ON report_evidence (purge_at) WHERE deleted_at IS NULL;
CREATE INDEX idx_report_evidence_report ON report_evidence (report_id);

-- =====================================================================
-- D3 — THE RETENTION ENUMERATION
-- =====================================================================
--
-- D3 retains conversation metadata BROADLY, and the cost the owner accepted is that
-- every retained field must be ENUMERABLE, because an open category cannot be
-- published. So the enumeration lives in the catalog, next to the columns, where it
-- cannot drift from them — not in a document that is true on the day it is written.
--
-- EVERY column below that outlives the message bodies has a comment beginning
-- 'RETAINED: '. Every column that does NOT outlive them has one beginning 'EPHEMERAL: '.
-- The marker is the mechanism: a later agent generates the privacy page's retention
-- table with
--
--   SELECT c.relname AS table_name, a.attname AS column_name,
--          col_description(c.oid, a.attnum) AS retention
--     FROM pg_class c
--     JOIN pg_namespace n ON n.oid = c.relnamespace
--     JOIN pg_attribute a ON a.attrelid = c.oid
--    WHERE n.nspname = 'public' AND c.relkind = 'r'
--      AND a.attnum > 0 AND NOT a.attisdropped
--      AND col_description(c.oid, a.attnum) LIKE 'RETAINED:%'
--    ORDER BY c.relname, a.attnum;
--
-- and a column added later with no marker is visibly missing from the output rather
-- than quietly retained. Nothing enforces the marker; what the catalog does give is
-- that the published table is DERIVED and not transcribed.

-- D4 — last seen is RECIPROCAL. users.last_seen_enabled already exists (added by
-- 004_conversation_controls.sql); this file does not re-add it and only records what it
-- means, because the comment is the only place the reciprocity is written down near the
-- column. A COMMENT is not an edit to 004: it changes the catalog, not that file's bytes.
COMMENT ON COLUMN users.last_seen_enabled IS
    'RETAINED: whether this user publishes last-seen. D4: it gates BOTH DIRECTIONS — a '
    'user whose flag is FALSE must not be shown anyone else''s last_seen_at either. '
    'Turning yours off makes you blind too. Enforced query-side, in both directions.';

COMMENT ON TABLE conversations IS
    'One kept-or-pending conversation. Bodies live in conversation_outbox and are '
    'destroyed on delivery; everything here outlives them, which is why it is stored '
    'separately. Retention per D3 — see the RETAINED column comments.';

COMMENT ON COLUMN conversations.id IS
    'RETAINED: the conversation''s identifier. Outlives every body in it.';
COMMENT ON COLUMN conversations.created_at IS
    'RETAINED: when the conversation row was created, i.e. when the two people were '
    'paired. Also the sort key of the _unarmed sweep.';
COMMENT ON COLUMN conversations.origin_call_id IS
    'RETAINED: the call this conversation came from. A durable pairing of two anonymous '
    'accounts, which is exactly the retention D3 widened and the privacy page must name.';
COMMENT ON COLUMN conversations.topic IS
    'RETAINED: the topic chosen at share time, copied here. Free text from the sharer.';
COMMENT ON COLUMN conversations.keep_deadline IS
    'RETAINED: when an unkept conversation becomes sweepable. NULL means not armed — no '
    'session end has been reported (D5). Nullable with no default, deliberately: NOT '
    'NULL makes POST /conversations raise 23502 and no conversation is ever created.';
COMMENT ON COLUMN conversations.kept_at IS
    'RETAINED: when BOTH people had consented to keep this conversation. NULL means '
    'consent is still incomplete and the conversation is unwritable.';
COMMENT ON COLUMN conversations.closed_at IS
    'RETAINED: when either person left. Kept after closing so the list can serve an '
    'explicit "gone" tombstone to both phones rather than express deletion as absence.';
COMMENT ON COLUMN conversations.last_activity_at IS
    'RETAINED: when the last message was accepted. The conversation list''s sort key. '
    'Survives the body it refers to.';
COMMENT ON COLUMN conversations.last_sender_id IS
    'RETAINED: who sent the last message, nulled if that account is deleted. Not the '
    'message, only who. There is deliberately no preview or body column here.';
COMMENT ON COLUMN conversations.last_has_media IS
    'RETAINED: whether the last message carried media. A boolean, not a reference.';

COMMENT ON TABLE conversation_members IS
    'One row per person per conversation, carrying the three counters. Deleted with the '
    'account (ON DELETE CASCADE).';

COMMENT ON COLUMN conversation_members.conversation_id IS
    'RETAINED: which conversation. Half of the pairing record.';
COMMENT ON COLUMN conversation_members.user_id IS
    'RETAINED: which account. With conversation_id this is the durable record that these '
    'two anonymous accounts spoke to each other. Deleted with the account.';
COMMENT ON COLUMN conversation_members.role IS
    'RETAINED: sharer or listener in the originating call.';
COMMENT ON COLUMN conversation_members.keep_at IS
    'RETAINED: when this person consented to keep the conversation. One side alone is '
    'not consent; conversations.kept_at is.';
COMMENT ON COLUMN conversation_members.sent_n IS
    'RETAINED: how many messages this person has had accepted in this conversation. A '
    'count of their messages that OUTLIVES every one of those messages, and the '
    'idempotency record that makes a retry safe.';
COMMENT ON COLUMN conversation_members.acked_n IS
    'RETAINED: how many of the peer''s messages this person''s device has stored. The '
    'watermark the server releases bodies at.';
COMMENT ON COLUMN conversation_members.read_n IS
    'RETAINED: how many of the peer''s messages this person has read. Written only by an '
    'explicit thread-open, which makes it a record of reading and not of delivery.';
COMMENT ON COLUMN conversation_members.last_active_at IS
    'RETAINED: when this person was last active in this conversation. Published only at '
    'day granularity and only when D4''s reciprocal gate allows it.';

COMMENT ON TABLE conversation_media IS
    'Metadata for a server-stored file. The bytes live under MEDIA_ROOT; this row '
    'outlives them, because a deleted file still needs a row saying it was deleted.';

COMMENT ON COLUMN conversation_media.id IS
    'RETAINED: the media identifier, referenced by messages and by evidence.';
COMMENT ON COLUMN conversation_media.conversation_id IS
    'RETAINED: which conversation the file belonged to.';
COMMENT ON COLUMN conversation_media.uploader_id IS
    'RETAINED: who uploaded it, nulled when that account is deleted.';
COMMENT ON COLUMN conversation_media.created_at IS
    'RETAINED: when it was uploaded.';
COMMENT ON COLUMN conversation_media.object_path IS
    'RETAINED: where the bytes are, or were. Kept after the unlink so the deletion is '
    'auditable; the bytes themselves are not retained.';
COMMENT ON COLUMN conversation_media.content_type IS
    'RETAINED: the declared media type, from a closed set.';
COMMENT ON COLUMN conversation_media.byte_size IS
    'RETAINED: the size in bytes.';
COMMENT ON COLUMN conversation_media.purge_at IS
    'RETAINED: when the bytes become deletable. Raised, never lowered, when a report '
    'cites the file; set to NOW() to doom media in a closed conversation.';
COMMENT ON COLUMN conversation_media.deleted_at IS
    'RETAINED: when the bytes were unlinked. Set AFTER the unlink, so a crash can leave '
    'a row with no file but never a file with no row.';

COMMENT ON TABLE conversation_outbox IS
    'Undelivered message bodies, and nothing else. EVERY ROW IS DELETED WHEN THE '
    'RECIPIENT''S DEVICE ACKNOWLEDGES IT, so no column here is retained — which is why '
    'its comments say EPHEMERAL and the retention query does not return them.';

COMMENT ON COLUMN conversation_outbox.conversation_id IS
    'EPHEMERAL: deleted with the body on delivery.';
COMMENT ON COLUMN conversation_outbox.sender_id IS
    'EPHEMERAL: deleted with the body on delivery. The durable count of a person''s '
    'messages is conversation_members.sent_n, not a row here.';
COMMENT ON COLUMN conversation_outbox.sender_n IS
    'EPHEMERAL: the sender''s own sequence number. Unique per (conversation, sender), '
    'which makes a retry idempotent. It does NOT enforce contiguity: a raw insert of '
    'n=3 with no n=2 succeeds. The gap is refused by the send statement testing '
    'n = conversation_members.sent_n + 1.';
COMMENT ON COLUMN conversation_outbox.body IS
    'EPHEMERAL: the message text. Deleted on delivery. Copied into report_evidence only '
    'if someone reports it, and that copy IS retained.';
COMMENT ON COLUMN conversation_outbox.media_id IS
    'EPHEMERAL: the attached file, if any. The conversation_media row it points at is '
    'retained; this reference is not.';
COMMENT ON COLUMN conversation_outbox.created_at IS
    'EPHEMERAL: when the server accepted the body.';
COMMENT ON COLUMN conversation_outbox.sender_key_id IS
    'EPHEMERAL: the device key that signed this message. Travels to the recipient with '
    'the body; the device_signing_keys row it names IS retained.';
COMMENT ON COLUMN conversation_outbox.signature IS
    'EPHEMERAL: the sender''s signature over this message. Deleted with the body; the '
    'recipient keeps their own copy, which is what makes a pasted transcript provable.';

COMMENT ON TABLE device_signing_keys IS
    'One stable signing key per device (D2). A STABLE KEY MAKES AN ANONYMOUS USER '
    'LINKABLE ACROSS CONVERSATIONS BY THIS SERVICE; the owner was told this and '
    'accepted it. Retired with revoked_at, never deleted.';

COMMENT ON COLUMN device_signing_keys.id IS
    'RETAINED: the key identifier, named by every message the device signs.';
COMMENT ON COLUMN device_signing_keys.user_id IS
    'RETAINED: the account the device belongs to. THIS IS THE LINK that makes a stable '
    'per-device key a deanonymisation capability: every conversation the device signed '
    'in resolves through public_key to this row and through this column to one account. '
    'Deleted with the account.';
COMMENT ON COLUMN device_signing_keys.created_at IS
    'RETAINED: when the key was registered.';
COMMENT ON COLUMN device_signing_keys.algorithm IS
    'RETAINED: the signature algorithm. One value, so a verifier never guesses.';
COMMENT ON COLUMN device_signing_keys.public_key IS
    'RETAINED: the raw Ed25519 public key. UNIQUE, so it is a durable device identifier '
    'and therefore the linkability mechanism itself, not merely a key.';
COMMENT ON COLUMN device_signing_keys.revoked_at IS
    'RETAINED: when the key stopped being accepted for new messages. The row stays so '
    'that messages it already signed remain verifiable.';

COMMENT ON TABLE report_evidence IS
    'Copied evidence attached to a report. D7: IT SURVIVES BOTH ACCOUNTS — one person '
    'acting alone can create a record about another that neither can remove. Its only '
    'FK is to reports, which itself survives a user delete. NOTHING PURGES IT YET.';

COMMENT ON COLUMN report_evidence.id IS
    'RETAINED: the evidence identifier.';
COMMENT ON COLUMN report_evidence.report_id IS
    'RETAINED: the report this belongs to. The only foreign key on this table.';
COMMENT ON COLUMN report_evidence.conversation_id IS
    'RETAINED: which conversation it came from. A BARE UUID WITH NO FOREIGN KEY, so it '
    'survives the conversation being swept — otherwise leaving would erase the last '
    'record of where the evidence came from.';
COMMENT ON COLUMN report_evidence.created_at IS
    'RETAINED: when the evidence was copied.';
COMMENT ON COLUMN report_evidence.purge_at IS
    'RETAINED: when it becomes deletable. The storage for the 90-day hold, not the '
    'sweep: until that sweep is built the hold is in fact unbounded.';
COMMENT ON COLUMN report_evidence.evidence_kind IS
    'RETAINED: text or file. A closed set, because an open category cannot be published.';
COMMENT ON COLUMN report_evidence.evidence_source IS
    'RETAINED: whether we copied it ourselves or the reporter pasted it. A closed set. '
    'reporter_supplied is verifiable only via a signature in the envelope.';
COMMENT ON COLUMN report_evidence.evidence_path IS
    'RETAINED: where the copied bytes are. UNIQUE, so one stored object is one row.';
COMMENT ON COLUMN report_evidence.sha256 IS
    'RETAINED: the hash of the copied bytes, which is what fixes the file to the claim.';
COMMENT ON COLUMN report_evidence.byte_size IS
    'RETAINED: the size of the copied bytes.';
COMMENT ON COLUMN report_evidence.body IS
    'RETAINED: a COPY of a message body. THE MESSAGE ITSELF WAS DESTROYED ON DELIVERY; '
    'this copy outlives it, the conversation and both accounts. This is the single field '
    'that makes "we hold no copy once both phones have it" false.';
COMMENT ON COLUMN report_evidence.content_type IS
    'RETAINED: the media type of the copied artefact, where it has one.';
COMMENT ON COLUMN report_evidence.envelope IS
    'RETAINED: the signature, the signing public key and the pairing facts needed to '
    're-verify a pasted transcript without reading a table that may be gone. DECLARED, '
    'NOT WRITTEN: nothing populates it yet.';
COMMENT ON COLUMN report_evidence.deleted_at IS
    'RETAINED: when the copied bytes were unlinked.';

COMMENT ON COLUMN reports.conversation_id IS
    'RETAINED: the conversation a report is about, nulled when that conversation is '
    'swept. SET NULL and not CASCADE, so leaving does not destroy the case.';
