-- ============================================================================
-- 009_retention_comments.sql
--
-- WHY THIS FILE EXISTS
--
-- Owner decision D3 moved this product deliberately away from data
-- minimisation. The cost the owner accepted, in their own words, was that
-- EVERY RETAINED FIELD IS NAMED -- "an open category cannot be published".
--
-- That promise was being kept for the chat feature and broken for the product.
-- MEASURED on a database built from 001-008 on PostgreSQL 15.20:
--
--     195 columns across 19 tables.
--     130 carried no column comment at all.
--     5 more carried a comment with no RETAINED:/EPHEMERAL: prefix.
--     docs/14_DATA_RETENTION.md therefore covered 65 of 195.
--
-- The owner was asked whether to extend the enumeration to all 19 tables and
-- answered YES. This file is that extension.
--
-- WHAT IS IN HERE: COMMENT ON COLUMN statements and nothing else. No ALTER, no
-- CREATE, no INSERT, no UPDATE. Not one byte of data or structure changes. That
-- is deliberate: this is the migration that makes a published promise checkable,
-- and it should be the one migration in the repo that cannot break anything.
--
-- HOW THE TEXT IS USED. deploy/retention-table.py reads these comments out of
-- the catalog and generates docs/14_DATA_RETENTION.md from them;
-- deploy/test-migrations.sh case 11 fails if any covered column lacks a
-- RETAINED:/EPHEMERAL: prefix or if the checked-in document has drifted. So
-- these are PUBLISHED CLAIMS, read by a person in distress and possibly by a
-- regulator -- not code comments. Every one below was checked against the
-- writer in the backend or the Android app, not inferred from the column name.
--
-- TWO WORDS DO THE WORK:
--   RETAINED   the row outlives the message bodies it describes; deleting the
--              account removes or anonymises the link, not the row.
--   EPHEMERAL  destroyed when the recipient's device confirms it has the body.
--
-- Every column named here is RETAINED. Nothing in these 19 tables is destroyed
-- on delivery -- the EPHEMERAL columns all live in the chat tables that 007 and
-- 008 already documented.
--
-- A NOTE ON "NOTHING WRITES THIS", WHICH APPEARS OFTEN BELOW. A column nothing
-- writes is a DIFFERENT DISCLOSURE from one that is written, and saying so is a
-- fact worth publishing rather than an embarrassment to hide. This schema has
-- many: three entire tables (profiles, boundaries, blocks) have no writer, no
-- reader, no entity and no endpoint, because the data they were drawn up for
-- actually lives on the handset and in Redis. Those statements are about the
-- code at this commit. They cannot rule out rows written by hand, by a seed
-- script outside this repo, or by an earlier deployment; where that matters the
-- comment says "in this build" rather than "never".
--
-- ----------------------------------------------------------------------------
-- ONE EXCEPTION, FLAGGED RATHER THAN MADE SILENTLY
--
-- Five columns already carried a comment, written by 002, 003 and 006:
--     calls.share_id
--     payments.checkout_request_id
--     payments.mpesa_receipt_number
--     payments.provider
--     payments.reference
-- None of them had a RETAINED:/EPHEMERAL: prefix, so retention-table.py's
-- parser cannot see them and they would render as UNDOCUMENTED the moment their
-- tables are covered -- which would make the document unpublishable and case 11
-- red. Leaving them alone and covering their tables are not both possible.
--
-- So they are re-commented here, and the earlier text is PRESERVED inside the
-- new comment rather than replaced: each one keeps the sentence 002/003/006
-- wrote and gains the classification it was missing plus what happens to it on
-- account deletion. Nothing that was said about these columns has been
-- withdrawn. They are listed above so a reviewer can diff them against the
-- migrations that own them.
--
-- NO BEGIN/COMMIT IN THIS FILE, DELIBERATELY. deploy/migrate.sh already wraps
-- each migration in a transaction, so a BEGIN here is redundant and the matching
-- COMMIT closes the wrapper early -- which makes migrate.sh warn "there is
-- already a transaction in progress" and then "there is no transaction in
-- progress" as it tries to commit its own bookkeeping. 006 does it that way and
-- produces exactly those two warnings; this file does not copy that. Applied
-- directly with psql, each COMMENT below stands alone, which is safe because
-- every statement here is idempotent and independent of the others.
--
-- IT ALSO DOES NOT COMMENT schema_migrations, migrate.sh's own ledger of applied
-- files: that table does not exist when these files are applied directly with
-- psql, so naming it would make this migration fail. deploy/retention-table.py
-- excludes it, and says why.
-- ============================================================================

-- ============================================================================
-- users -- one row per install. This is the table the privacy page is about.
-- ============================================================================

COMMENT ON COLUMN users.id IS
'RETAINED: the account''s permanent identifier, made the first time the app runs and kept for the life of the account. The other person in a conversation is handed this value, so it is a lasting handle for you that somebody else holds, on their phone, where deleting your account cannot reach it. The row goes when you delete your account, but call and feedback rows keep a placeholder where it was.';

COMMENT ON COLUMN users.created_at IS
'RETAINED: when this account was made, which is the first time the app was opened on this phone. On a service people come to in distress, that dates your first approach. Deleted with the account.';

COMMENT ON COLUMN users.updated_at IS
'RETAINED: when this row last changed. Signing in changes the row, so in practice this is the last time the app was used. Deleted with the account.';

COMMENT ON COLUMN users.anonymous IS
'RETAINED: whether this is an account with no name attached. Always true -- this build has no way to make any other kind -- so nothing ever sets it to false. Deleted with the account.';

COMMENT ON COLUMN users.device_id IS
'RETAINED: a random code the app makes the first time it runs and then keeps. It is how we recognise your phone, and it is the only thing needed to open your account -- whoever holds the code is you, with no second check. It does not change when you restart or update the app, your phone''s backup can carry it through a reinstall or onto a new handset, and every visit it is used for lands on this one row. Deleted with the account, and the app erases its copy at the same moment.';

COMMENT ON COLUMN users.email IS
'RETAINED: an email address column that nothing in this build ever fills in. No screen asks for an email and no code path writes one, so it is empty for every account; it is here because the table was first drawn up for accounts with names.';

COMMENT ON COLUMN users.locale IS
'RETAINED: the language the app asked for when the account was made. The Android app always sends "en" and never sends a change, so this says nothing about you. Deleted with the account.';

COMMENT ON COLUMN users.role IS
'RETAINED: whether the account is for sharing, for listening, or for both. Nothing in this build reads or writes it, so every account sits at the default "both". Deleted with the account.';

COMMENT ON COLUMN users.push_token IS
'RETAINED: a column for the token that would carry a notification to your phone, which nothing in this build fills in. The token actually used to reach you is held in a cache for thirty days instead, not here, so this column is empty for every account.';

COMMENT ON COLUMN users.push_enabled IS
'RETAINED: a notifications on-or-off switch that nothing in this build reads or writes, so every account sits at the default "on". Deleted with the account.';

COMMENT ON COLUMN users.subscription_tier IS
'RETAINED: whether this account has a paid plan. A copy of what the subscriptions table already says, set when a payment is confirmed and set back when a plan runs out. Deleted with the account.';

COMMENT ON COLUMN users.last_seen_at IS
'RETAINED: the last time this account signed in, rewritten every time the app fetches a new token, so roughly every quarter of an hour it is in use. Another person can be shown it, but only while you both have last-seen turned on. Deleted with the account.';

COMMENT ON COLUMN users.is_suspended IS
'RETAINED: whether this account is barred from signing in. It is checked on every request, but nothing in this build ever sets it for a real person -- the only row that carries it is the placeholder that deleted accounts are pointed at.';

COMMENT ON COLUMN users.suspended_at IS
'RETAINED: when an account was barred. Nothing in this build sets it for a real person and nothing reads it; the only row with a value is the placeholder that deleted accounts are pointed at.';

COMMENT ON COLUMN users.suspension_reason IS
'RETAINED: free text saying why an account was barred. Nothing in this build writes it for a real person and nothing reads it; the only row with a value is the placeholder, whose text explains what that row is. Were it ever used, it would hold one person''s written judgement of another, with nothing setting an end date.';

-- ============================================================================
-- profiles -- drawn up for accounts with names. No writer, no reader, no row.
-- ============================================================================

COMMENT ON COLUMN profiles.user_id IS
'RETAINED: whose profile this would be. Nothing in this build creates a profile, so the table is empty; a row that did exist would be deleted when the account was deleted.';

COMMENT ON COLUMN profiles.created_at IS
'RETAINED: when the profile row was made. Nothing in this build creates one, so no row and no value exists.';

COMMENT ON COLUMN profiles.updated_at IS
'RETAINED: when the profile row last changed. Nothing in this build creates or changes one, so no row and no value exists.';

COMMENT ON COLUMN profiles.display_name IS
'RETAINED: a name to show other people. Nothing in this build writes it -- no screen asks for a name and no request carries one -- so it is empty. It is the one column in this database where a name could ever be kept, it has no length limit, and a future version could start filling it without any change to the schema.';

COMMENT ON COLUMN profiles.anonymization_settings IS
'RETAINED: how much your voice is altered. Nothing in this build writes it; the setting the app actually uses is kept on your own phone and never sent to us, so this column is empty.';

COMMENT ON COLUMN profiles.preferences IS
'RETAINED: a free-form store for app settings. Nothing in this build writes it, so it is empty, and nothing in the schema limits what a later version could put in it.';

-- ============================================================================
-- blocks -- the real blocking happens on the handset and in Redis, not here.
-- ============================================================================

COMMENT ON COLUMN blocks.id IS
'RETAINED: the identifier of a block record. Nothing in this build creates one, so the table is empty.';

COMMENT ON COLUMN blocks.created_at IS
'RETAINED: when a block was made. Nothing in this build creates a block record here, so no value exists.';

COMMENT ON COLUMN blocks.blocker_user_id IS
'RETAINED: who did the blocking. Nothing in this build writes it -- blocks are kept outside this table, on your phone and in our cache -- so this column is empty; a row that did exist would be deleted with the blocker''s account.';

COMMENT ON COLUMN blocks.blocked_user_id IS
'RETAINED: who was blocked. Nothing in this build writes it, so this column is empty; a row that did exist would be deleted if EITHER person deleted their account, which would take the blocker''s protection away with it.';

-- ============================================================================
-- boundaries -- a listener's limits. Live on the handset; this table is empty.
-- ============================================================================

COMMENT ON COLUMN boundaries.id IS
'RETAINED: the identifier of a boundaries record. Nothing in this build creates one, so the table is empty.';

COMMENT ON COLUMN boundaries.user_id IS
'RETAINED: which listener the limits belong to. Nothing in this build creates a boundaries record, so the table is empty; a row that did exist would be deleted with the account.';

COMMENT ON COLUMN boundaries.created_at IS
'RETAINED: when the limits were first set. Nothing in this build creates a boundaries record, so no value exists.';

COMMENT ON COLUMN boundaries.updated_at IS
'RETAINED: when the limits last changed. Nothing in this build creates or changes a boundaries record, so no value exists.';

COMMENT ON COLUMN boundaries.topics IS
'RETAINED: the subjects a listener is willing to hear about. Nothing in this build writes it; the list the app actually uses is kept on the listener''s own phone and never sent to us, so this column is empty.';

COMMENT ON COLUMN boundaries.max_intensity IS
'RETAINED: how heavy a conversation a listener is willing to take. Nothing in this build writes it; the setting the app actually uses stays on the listener''s phone, so this column is empty.';

COMMENT ON COLUMN boundaries.max_duration_minutes IS
'RETAINED: the longest call a listener is willing to take. Nothing in this build writes it; the setting the app actually uses stays on the listener''s phone, so this column is empty.';

COMMENT ON COLUMN boundaries.is_active IS
'RETAINED: whether a listener''s limits are switched on. Nothing in this build reads or writes it, so no value exists.';

-- ============================================================================
-- calls -- one row per pairing. MEASURED: these rows survive BOTH people
-- deleting their accounts. Only the names on them are replaced.
-- ============================================================================

COMMENT ON COLUMN calls.id IS
'RETAINED: the identifier for one conversation between two people, and the key that ties a report and a saved chat thread back to the same pair. No code creates a row in this table at this commit.';

COMMENT ON COLUMN calls.created_at IS
'RETAINED: when this call record was created, which is when the two people were paired. It stays readable after either of them deletes their account.';

COMMENT ON COLUMN calls.updated_at IS
'RETAINED: when this row was last changed, set by the database when the row is created and by a trigger on any later change. Nothing changes rows in this table at this commit, so it equals the creation time.';

COMMENT ON COLUMN calls.share_id IS
'RETAINED: the share this call came from, or empty once that share is gone -- which is what happens when the person who asked to be listened to deletes their account. Emptied rather than blocking that deletion: see 006_delete_account_share_cascade.sql. No code writes it at this commit.';

COMMENT ON COLUMN calls.sharer_id IS
'RETAINED: which account asked to be listened to. If that person deletes their account this is replaced by one shared placeholder used for everyone who has left, so the row still shows that someone spoke to the other party but no longer says who -- and two different people who have left cannot be told apart here. The other party''s real account identifier stays in plain view in the same row.';

COMMENT ON COLUMN calls.listener_id IS
'RETAINED: which account agreed to listen. If that person deletes their account this is replaced by the same shared placeholder, so the row still records that the other party spoke to someone while no longer saying who.';

COMMENT ON COLUMN calls.start_time IS
'RETAINED: when the call was answered. No code writes this at this commit, so it is empty on every row.';

COMMENT ON COLUMN calls.end_time IS
'RETAINED: when the call finished. No code writes this at this commit, so it is empty on every row.';

COMMENT ON COLUMN calls.duration_seconds IS
'RETAINED: how long the two people talked, in seconds. No code writes this at this commit, so it is empty on every row. A value that was written would outlive both accounts.';

COMMENT ON COLUMN calls.status IS
'RETAINED: whether the call was waiting, ongoing, finished or failed. No code ever changes it at this commit, so every row would read waiting-to-start however the call actually went.';

COMMENT ON COLUMN calls.ended_by IS
'RETAINED: which of the two people hung up, or whether the system ended it. No code writes this at this commit, so it is empty on every row.';

COMMENT ON COLUMN calls.reason_code IS
'RETAINED: a short note on why the call ended. No code writes this at this commit, and the column accepts any text of any length, so there is no fixed list of what it could say.';

COMMENT ON COLUMN calls.webrtc_metadata IS
'RETAINED: an open-ended store for technical details of the connection, with no fixed list of what may be put in it. No code writes it at this commit, so it is empty on every row. Because it is open-ended, nothing in the schema limits what a future version could place here, and the ordinary contents of connection diagnostics would include things that identify a person.';

-- ============================================================================
-- shares -- a request to be listened to. MEASURED: the whole row, including
-- everything the person wrote, is DELETED when they delete their account.
-- ============================================================================

COMMENT ON COLUMN shares.id IS
'RETAINED: the identifier for one request to be listened to. The whole row, this included, is deleted when the person who made it deletes their account. No code creates a row in this table at this commit.';

COMMENT ON COLUMN shares.created_at IS
'RETAINED: when the person asked to be listened to. Deleted with the rest of the row when they delete their account.';

COMMENT ON COLUMN shares.updated_at IS
'RETAINED: when this row was last changed, set by the database when the row is created and by a trigger on any later change. Deleted with the rest of the row when the person deletes their account.';

COMMENT ON COLUMN shares.sharer_id IS
'RETAINED: which account asked to be listened to. Deleting that account deletes this whole row, including everything the person wrote in it.';

COMMENT ON COLUMN shares.topic IS
'RETAINED: the subject the person chose for the conversation -- the app offers Confession, Letting out, Advice, Grief, Just talking and Hard to say -- and some of those say something about what the person is going through. The server stores whatever word arrives without checking it against a list. No code writes this column at this commit.';

COMMENT ON COLUMN shares.tone IS
'RETAINED: how heavy the person said the thing is -- the app offers Light, Heavy and A lot -- which is a statement about how bad they are feeling. The server stores whatever word arrives without checking it against a list. No code writes this column at this commit.';

COMMENT ON COLUMN shares.preview_text IS
'RETAINED: up to 240 characters the person wrote in their own words about what they are going through, which a stranger reads before deciding whether to listen. It is deleted along with the rest of the row when they delete their account. No code writes this column at this commit.';

COMMENT ON COLUMN shares.duration_minutes IS
'RETAINED: how many minutes the person asked for -- 5, 10, 15 or 30, where 30 is only offered on the paid plan, so this also records whether they were a paying subscriber at the time. No code writes this column at this commit.';

COMMENT ON COLUMN shares.allow_local_matches IS
'RETAINED: a switch nothing uses. Its name suggests matching people by where they are, but no code reads or writes it, the app asks for no location permission, and it has no screen that would collect a location -- so no location is involved.';

COMMENT ON COLUMN shares.priority_matching IS
'RETAINED: a switch nothing uses, apparently meant to put a request nearer the front of the queue. No code reads or writes it.';

COMMENT ON COLUMN shares.status IS
'RETAINED: whether the request was still waiting, had been matched, was cancelled, or ran out of time. No code changes it at this commit, so every row would read still-waiting whatever actually happened.';

COMMENT ON COLUMN shares.expires_at IS
'RETAINED: when the request was meant to stop being offered to listeners. No code writes or reads it; the five-minute limit the running system actually applies is held elsewhere and never reaches this column.';

COMMENT ON COLUMN shares.matched_at IS
'RETAINED: when a listener took the request. No code writes this at this commit, so it is empty on every row.';

COMMENT ON COLUMN shares.matched_listener_id IS
'RETAINED: which account agreed to listen. If that listener deletes their account this is emptied, and the whole row goes if the person who made the request deletes theirs. No code writes it at this commit.';

COMMENT ON COLUMN shares.metadata IS
'RETAINED: an open-ended store the schema labels as being for analytics and debugging, with no fixed list of what may be put in it. No code writes it at this commit, so it is empty on every row; because it is open-ended, nothing in the schema limits what a future version could place here.';

-- ============================================================================
-- feedbacks -- MEASURED: the rating and the free text survive BOTH accounts.
-- Only the link saying whose words they were is removed.
-- ============================================================================

COMMENT ON COLUMN feedbacks.id IS
'RETAINED: the identifier for one piece of feedback about a call. The row outlives the accounts of both people who were on that call. No code creates a row in this table at this commit.';

COMMENT ON COLUMN feedbacks.created_at IS
'RETAINED: when the feedback was given. It stays readable after the person who gave it deletes their account.';

COMMENT ON COLUMN feedbacks.call_id IS
'RETAINED: which call the feedback is about. Because call records are never deleted -- deleting an account only replaces the names on them -- this link, and the feedback attached to it, survive both people deleting their accounts.';

COMMENT ON COLUMN feedbacks.by_user_id IS
'RETAINED: which of the two people gave the feedback. This is emptied when that person deletes their account, while the rating they gave and anything they typed stay in the database.';

COMMENT ON COLUMN feedbacks.rating IS
'RETAINED: whether the person said the call helped them, left them neutral, or made them uncomfortable -- a judgement about how a conversation about their distress went, and about the other person in it, which outlives both accounts. No code writes it at this commit; the post-call screen keeps the answer on the phone and there is no endpoint to receive it.';

COMMENT ON COLUMN feedbacks.feedback_text IS
'RETAINED: up to 500 characters the person typed in their own words about the call. It stays in the database after they delete their account -- only the link saying it was theirs is removed -- and nothing ever deletes it after that. No code writes it at this commit.';

-- ============================================================================
-- listener_availability -- one row per listener. Nothing in this build touches
-- this table; the live on/off switch is a list of account identifiers in Redis.
-- ============================================================================

COMMENT ON COLUMN listener_availability.user_id IS
'RETAINED: which account this row is about -- there is one row per person, so the row itself records that this account offered to listen. The row is deleted when that account is deleted. No code writes this table at this commit.';

COMMENT ON COLUMN listener_availability.updated_at IS
'RETAINED: when this row was last changed, set by the database when the row is created and by a trigger on any later change. Deleted with the row when the account is deleted.';

COMMENT ON COLUMN listener_availability.is_available IS
'RETAINED: whether this listener is offering to take calls right now. Nothing in this build reads or writes it -- the switch the running system actually uses is a list of account identifiers held in our cache, not this column -- so no value exists.';

COMMENT ON COLUMN listener_availability.capacity IS
'RETAINED: how many conversations at once this listener would accept. Nothing in this build reads or writes it, so no value exists.';

COMMENT ON COLUMN listener_availability.current_load IS
'RETAINED: how many conversations this listener is in at the moment. Nothing in this build reads or writes it, so no value exists.';

COMMENT ON COLUMN listener_availability.boundaries_hash IS
'RETAINED: meant to be a short code standing for a listener''s declared limits, so that matching can compare them quickly. WHAT IT WOULD BE A CODE OF IS UNVERIFIED: nothing in this build computes or reads it, and the schema does not say which limits go into it or how, so no value exists and we cannot state what one would mean. If anything ever starts writing it, this needs looking at again before it is published, because a stable code derived from a person''s declared limits can be compared across accounts.';

COMMENT ON COLUMN listener_availability.last_toggled_at IS
'RETAINED: when this listener last turned their availability on or off. Nothing in this build reads or writes it, so no value exists.';

-- ============================================================================
-- payments -- ordinary commercial records, and the one place in this database
-- that holds a real phone number. MEASURED: these rows are DELETED with the
-- account.
-- ============================================================================

COMMENT ON COLUMN payments.id IS
'RETAINED: the identifier for one attempt to pay. Deleted with the account.';

COMMENT ON COLUMN payments.user_id IS
'RETAINED: which account was paying. The whole payment record is deleted when that account is deleted.';

COMMENT ON COLUMN payments.created_at IS
'RETAINED: when the payment was started, which dates your use of the paid plan. Deleted with the account.';

COMMENT ON COLUMN payments.updated_at IS
'RETAINED: when this payment record last changed, which in practice is when the money either landed or failed. Deleted with the account.';

COMMENT ON COLUMN payments.checkout_request_id IS
'RETAINED: the gateway''s id for this attempt, and the key that stops one payment result being applied twice. It is a Daraja CheckoutRequestID or a PalPluss transaction id, depending on which gateway was used. Deleted with the account.';

COMMENT ON COLUMN payments.merchant_request_id IS
'RETAINED: a second reference the payment gateway gives us for the same attempt, kept so a payment can be traced with them if something goes wrong. Deleted with the account.';

COMMENT ON COLUMN payments.plan IS
'RETAINED: whether you were paying for a month or a year. Deleted with the account.';

COMMENT ON COLUMN payments.amount_kes IS
'RETAINED: how many shillings we asked for. Checked against the amount the gateway says was actually paid before anything is granted. Deleted with the account.';

COMMENT ON COLUMN payments.phone_number IS
'RETAINED: THE PHONE NUMBER YOU TYPED IN TO PAY, stored exactly as you typed it. This is a real mobile number and it identifies you -- it is the most identifying thing in this database, and on a service that otherwise asks for nothing it is the one field that could be matched to a person by name through the mobile money provider. It is only ever written when someone chooses to pay. It is deleted when you delete your account, and your payment record goes with it.';

COMMENT ON COLUMN payments.status IS
'RETAINED: whether this attempt was waiting, succeeded or failed. Deleted with the account.';

COMMENT ON COLUMN payments.result_code IS
'RETAINED: the code the payment gateway returned for this attempt, kept as they sent it so a payment can be reconciled with them. Deleted with the account.';

COMMENT ON COLUMN payments.result_desc IS
'RETAINED: the gateway''s own sentence describing what happened to the payment, for example that it worked or that there was not enough money. Stored as they wrote it. Deleted with the account.';

COMMENT ON COLUMN payments.mpesa_receipt_number IS
'RETAINED: the M-Pesa confirmation number, whichever gateway reported it. It is your proof of payment and it appears on your mobile money statement, so it is a value that ties this record to your phone''s transaction history. Deleted with the account.';

COMMENT ON COLUMN payments.completed_at IS
'RETAINED: when the payment finished, successfully or not. Deleted with the account.';

COMMENT ON COLUMN payments.raw_callback IS
'RETAINED: the whole message the payment gateway sent us about your payment, stored word for word. Nothing removes or filters any part of it first, so whatever the gateway chooses to tell us about the payer is kept here as they sent it. WHAT A REAL ONE CONTAINS IS NOT FULLY VERIFIED: the shape documented for this gateway carries the amount, the receipt number, the date and the phone number, and no name -- but nothing in our code would strip a name, or anything else, if one were ever sent. Deleted with the account.';

COMMENT ON COLUMN payments.provider IS
'RETAINED: which payment gateway issued the id for this attempt -- daraja, meaning Safaricom directly, or palpluss. Deleted with the account.';

COMMENT ON COLUMN payments.reference IS
'RETAINED: the short reference we generated and sent to the gateway, which PalPluss echoes back to us; it is capped at 12 characters by their API. Deleted with the account.';

-- ============================================================================
-- subscriptions -- what a payment bought. MEASURED: deleted with the account.
-- ============================================================================

COMMENT ON COLUMN subscriptions.id IS
'RETAINED: the identifier for one paid subscription. Deleted with the account.';

COMMENT ON COLUMN subscriptions.user_id IS
'RETAINED: whose subscription this is. The whole row is deleted when that account is deleted.';

COMMENT ON COLUMN subscriptions.created_at IS
'RETAINED: when this subscription record was made. Deleted with the account.';

COMMENT ON COLUMN subscriptions.updated_at IS
'RETAINED: when this row last changed, set by the database when the row is created and by a trigger on any later change -- in practice when the subscription was closed after running out. Deleted with the account.';

COMMENT ON COLUMN subscriptions.provider IS
'RETAINED: which payment service the money came through. Deleted with the account.';

COMMENT ON COLUMN subscriptions.provider_subscription_id IS
'RETAINED: the payment gateway''s reference for the payment that bought this subscription, kept so the two records can be matched up. Deleted with the account.';

COMMENT ON COLUMN subscriptions.provider_customer_id IS
'RETAINED: a column for a customer number held by the payment service. Nothing in this build writes it and nothing reads it, so it is empty on every row.';

COMMENT ON COLUMN subscriptions.tier IS
'RETAINED: which plan was bought. Deleted with the account.';

COMMENT ON COLUMN subscriptions.started_at IS
'RETAINED: when the paid period began, which is the moment the money landed. Deleted with the account.';

COMMENT ON COLUMN subscriptions.expires_at IS
'RETAINED: when the paid period runs out. This is the value that decides whether you have paid access right now. Deleted with the account.';

COMMENT ON COLUMN subscriptions.cancelled_at IS
'RETAINED: when a subscription was cancelled. It is checked every time we work out whether you have paid access, but nothing in this build ever sets it -- there is no way to cancel in the app -- so it is empty on every row.';

COMMENT ON COLUMN subscriptions.is_active IS
'RETAINED: whether this subscription is still open. Set when the payment lands and set back when the paid period has run out. Deleted with the account.';

COMMENT ON COLUMN subscriptions.provider_data IS
'RETAINED: a small open-ended store kept alongside the subscription. In this build it holds the M-Pesa receipt number, which plan was bought and our own short payment reference. It has no fixed list of what may be put in it, so nothing in the schema limits what a later version could add. Deleted with the account.';

-- ============================================================================
-- reports -- one person's account of another. MEASURED: a report row SURVIVES
-- both people deleting their accounts, with its reason and its free text
-- intact. Only the two links naming who they were are emptied.
-- ============================================================================

COMMENT ON COLUMN reports.id IS
'RETAINED: the identifier for one report about a conversation. The row outlives both people''s accounts.';

COMMENT ON COLUMN reports.created_at IS
'RETAINED: when the report was filed. It stays readable after both people have deleted their accounts.';

COMMENT ON COLUMN reports.updated_at IS
'RETAINED: when this report last changed, set by the database when the row is created and by a trigger on any later change. Nothing changes a report after it is filed in this build, so it equals the time it was filed.';

COMMENT ON COLUMN reports.call_id IS
'RETAINED: which conversation the report is about. Because call records are never deleted, this link survives both people deleting their accounts, so the report can still be tied to the pairing it came from.';

COMMENT ON COLUMN reports.reporter_user_id IS
'RETAINED: who filed the report. Taken from the signed-in account and never from anything the sender can choose, so a report cannot be filed in someone else''s name. It is emptied when that person deletes their account, while the report and everything they wrote in it stay.';

COMMENT ON COLUMN reports.reported_user_id IS
'RETAINED: who the report is about. It is worked out from who else was in the conversation, never taken from the request, so nobody can file a report naming a person they never spoke to. It is emptied when that person deletes their account -- but the report itself, and what was said about them, stay in the database after they have gone, and they cannot remove it.';

COMMENT ON COLUMN reports.reason IS
'RETAINED: why the report was filed, in up to 200 characters chosen by the person filing it. This is one person''s account of another, it is not checked by anyone, and it outlives both accounts.';

COMMENT ON COLUMN reports.details IS
'RETAINED: up to 1000 characters the person filing the report wrote in their own words about what the other person did. It is an untested allegation about someone else, it survives both people deleting their accounts, and the person it is about cannot see it or remove it.';

COMMENT ON COLUMN reports.block_requested IS
'RETAINED: whether the person filing the report also asked not to be contacted by the other person again. Survives both accounts.';

COMMENT ON COLUMN reports.reviewed_at IS
'RETAINED: when somebody looked at this report. Nothing in this build writes it and nothing reads it -- there is no screen or endpoint anywhere in this build for reviewing a report -- so it is empty on every row.';

COMMENT ON COLUMN reports.reviewed_by IS
'RETAINED: which account reviewed this report. Nothing in this build writes it and nothing reads it, so it is empty on every row; a value that was written would be emptied if that reviewer''s account were deleted.';

COMMENT ON COLUMN reports.action_taken IS
'RETAINED: free text saying what was done about this report. Nothing in this build writes it and nothing reads it, so it is empty on every row. Were it ever used it would hold a decision made about a person, with no limit on what it could say.';

COMMENT ON COLUMN reports.resolution IS
'RETAINED: free text saying how this report was settled. Nothing in this build writes it and nothing reads it, so it is empty on every row.';

-- ============================================================================
-- audit_logs -- MEASURED: these rows survive account deletion. The account
-- link is emptied; anything else on the row is not.
-- ============================================================================

COMMENT ON COLUMN audit_logs.id IS
'RETAINED: the identifier of one entry in the activity log. Nothing in this build writes to this table, so it is empty.';

COMMENT ON COLUMN audit_logs.created_at IS
'RETAINED: when the logged thing happened. Nothing in this build writes to this table, so no value exists; an entry that was written would stay after the account was deleted.';

COMMENT ON COLUMN audit_logs.event_type IS
'RETAINED: a short name for what happened. Nothing in this build writes to this table, so no value exists, and there is no fixed list of what the names could be.';

COMMENT ON COLUMN audit_logs.user_id IS
'RETAINED: which account the entry is about. Nothing in this build writes to this table. If an entry did exist, deleting the account would empty this one column and leave the rest of the entry, including the time, in place.';

COMMENT ON COLUMN audit_logs.metadata IS
'RETAINED: an open-ended store for whatever detail an entry carries, with no fixed list of what may be put in it. Nothing in this build writes to this table, so it is empty, and nothing in the schema limits what a later version could place here.';

COMMENT ON COLUMN audit_logs.ip_address IS
'RETAINED: a column for the internet address a request came from. AN IP ADDRESS CAN IDENTIFY A PERSON, and roughly where they are, through their internet provider. Nothing in this build writes it, so it is empty today -- but it is worth saying plainly that the column exists, that a single line in a future version would start filling it with no change to the schema, and that it would NOT be removed when an account was deleted: deleting an account empties only the account link on these rows.';

COMMENT ON COLUMN audit_logs.user_agent IS
'RETAINED: a column for what the request said about the app and phone it came from, which narrows down a device. Nothing in this build writes it, so it is empty; as with the address above, it would not be removed when an account was deleted.';

-- ============================================================================
-- crisis_resources -- the only table here that holds no data about anyone. It
-- is the published list of helplines, shipped with the database.
-- ============================================================================

COMMENT ON COLUMN crisis_resources.id IS
'RETAINED: the identifier of one crisis helpline in our published list. This table holds no information about any person -- it is reference material we ship, the same for everybody, and nothing in it changes when you delete your account.';

COMMENT ON COLUMN crisis_resources.created_at IS
'RETAINED: when this helpline was added to our list. Not about a person.';

COMMENT ON COLUMN crisis_resources.updated_at IS
'RETAINED: when this helpline''s details last changed, maintained by the database. Not about a person.';

COMMENT ON COLUMN crisis_resources.locale IS
'RETAINED: the language this helpline entry is written in. Not about a person: it describes the entry, not anyone reading it.';

COMMENT ON COLUMN crisis_resources.country_code IS
'RETAINED: the country this helpline serves. It describes the helpline, NOT where you are -- nothing records which entries you looked at, and the app does not ask for your location.';

COMMENT ON COLUMN crisis_resources.name IS
'RETAINED: the name of the organisation, for example Befrienders Kenya. Not about a person.';

COMMENT ON COLUMN crisis_resources.description IS
'RETAINED: a line describing what the organisation offers. Not about a person.';

COMMENT ON COLUMN crisis_resources.phone IS
'RETAINED: the helpline''s own public telephone number. This is the organisation''s number, not yours, and nothing records whether you called it.';

COMMENT ON COLUMN crisis_resources.url IS
'RETAINED: the organisation''s website. Not about a person, and nothing records whether you opened it.';

COMMENT ON COLUMN crisis_resources.display_order IS
'RETAINED: where this entry sits in the list. Not about a person.';

COMMENT ON COLUMN crisis_resources.is_active IS
'RETAINED: whether this entry should still be shown. Not about a person.';
