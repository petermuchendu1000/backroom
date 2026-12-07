import { worstCaseBound } from '../conversations/conversations.sweep';

/**
 * THE SERVER-SIDE UPLOAD CEILING, IN BYTES.
 *
 * 5 MiB. Three reasons, in the order they matter:
 *
 *  1. DISK. byte_size is `CHECK (byte_size > 0)` and nothing else
 *     (007_chat_threads.sql:250), so the table itself imposes no ceiling. An
 *     unbounded upload fills the volume, and a full volume does not merely stop
 *     uploads — it stops the retention sweep, which has to WRITE deleted_at
 *     after it unlinks (conversations.sweep.ts step 2). A disk-full outage is
 *     therefore a retention breach, not a capacity incident.
 *  2. THE USER. This is a Kenyan mobile product. A 20 MB photo upload over a
 *     metered connection costs the person money and usually fails anyway.
 *  3. IT IS ENFORCED WHILE READING, NOT AFTER. See readCapped() in
 *     media.service.ts: the request body is counted chunk by chunk and refused
 *     the moment it crosses, so a client that lies in Content-Length — or sends
 *     no Content-Length at all under chunked transfer-encoding — is still
 *     bounded. media.upload.spec.ts proves BOTH shapes, because a limit that
 *     only reads Content-Length is a limit the client imposes on itself.
 */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/**
 * HOW LONG UPLOADED BYTES LIVE: 30 days, written into purge_at at INSERT time.
 *
 * purge_at is TIMESTAMPTZ NOT NULL WITH NO DEFAULT (007_chat_threads.sql:254),
 * so this writer has to choose the number. It is not free, and it is not 30
 * days because 30 is a round number:
 *
 * THE FLOOR is conversation_outbox's own backstop. A message body sits in the
 * outbox until the recipient's device acks it, and the sweep destroys an
 * unfetched body after 30 days (conversations.sweep.ts, OUTBOX_BACKSTOP). A
 * media file must outlive the message that points at it, or the sweep unlinks
 * the bytes for a photo whose message is still pending and the recipient
 * fetches a 404 — "Photo could not be sent" after a successful send. So media
 * retention may not be SHORTER than the outbox backstop.
 *
 * THE CEILING is the published promise. D1 chose to state the sweeper's real
 * worst case rather than tighten it, and the figure already published for
 * media is 30 days. Longer than that and the page is false again.
 *
 * Floor and ceiling meet at exactly 30 days, so this is the only value that is
 * both safe and honest. mediaRetentionMatchesTheSweep() below asserts the
 * identity against the sweep's own exported bounds rather than against this
 * comment, and media.upload.spec.ts calls it — so changing either constant
 * alone turns a test red instead of quietly making a promise false.
 *
 * WORST CASE, STATED: 30 days until purge_at passes, plus one sweep period
 * (one hour) before step 2 looks. 721 hours. A REPORT may RAISE purge_at past
 * this (007_chat_threads.sql:252-254); nothing here lowers it.
 */
export const MEDIA_RETENTION_DAYS = 30;

/** The interval literal handed to Postgres, so NOW() is the database's clock. */
export const MEDIA_RETENTION_INTERVAL = `${MEDIA_RETENTION_DAYS} days`;

/**
 * How long the upload read will wait with NO BODY PROGRESS before refusing.
 *
 * NOT a limit on how long an upload may take — the timer is reset by every
 * chunk that arrives (media.service.ts readCapped), so it bounds SILENCE. That
 * distinction is the whole design: this product's users are on mobile data in
 * Kenya, and a slow upload must not be killed for being slow. What must be
 * killed is a client that declares a length and then stops sending.
 *
 * WHY IT EXISTS AT ALL, MEASURED: before it, declaring `Content-Length:
 * 5242880` and writing 846 bytes without ending the body held the socket for
 * 312 seconds, bounded only by Node's server.requestTimeout. One small write
 * bought five minutes of a socket on an endpoint with no rate limit.
 *
 * 30 seconds, not 5: a phone that has stalled for half a minute on a single
 * chunk has lost the connection, and a 3G hiccup is shorter than that.
 */
export const UPLOAD_STALL_MS = 30_000;

/**
 * The two content types this endpoint will store, which is NARROWER than the
 * four 007's CHECK admits (007_chat_threads.sql:248-249).
 *
 * audio/mp4 and video/mp4 ARE REFUSED, DELIBERATELY, and that refusal is a
 * security decision rather than an unfinished feature.
 *
 * MEASURED, not remembered. A 1,884-byte MP4 produced by ffmpeg with a
 * location tag carries, in its raw bytes, a `udta` box holding
 * `meta`/`keys`/`ilst` with the key `location` and the literal ISO-6709 string
 * `+01.2917-036.8219/`, plus `com.apple.quicktime.model` = `Pixel 7a`. Removing
 * them means rewriting the box tree and every enclosing box length, in a
 * container that nests them several levels deep.
 *
 * This module strips metadata by REBUILDING the file from a whitelist of
 * structural parts (media.sanitise.ts), and there is no such rebuild for MP4
 * here. Storing an MP4 as received would put a GPS fix in a file the other
 * person receives, which is the single worst outcome this product has.
 *
 * Narrowing is safe in the direction it narrows: every value this module ever
 * writes satisfies the CHECK. Widening it later means writing the MP4 rebuild
 * first, not relaxing this list.
 */
export const STORABLE_CONTENT_TYPES = ['image/jpeg', 'image/png'] as const;
export type StorableContentType = (typeof STORABLE_CONTENT_TYPES)[number];

/**
 * Tie MEDIA_RETENTION_DAYS to the sweep's published bounds in code.
 *
 * worstCaseBound() derives its hours from the sweep's own constants
 * (conversations.sweep.ts). unfetchedBodyHours is OUTBOX_BACKSTOP + one sweep
 * period; mediaExpiryToUnlinkHours IS that one period. Their difference is
 * therefore the outbox backstop in hours, and media retention must equal it —
 * see the floor-and-ceiling reasoning above.
 *
 * Returned as data rather than asserted here, because a module that throws at
 * import time takes the whole application down on a constant edit; the spec
 * asserts it.
 *
 * WHAT THIS DOES AND DOES NOT PROVE — stated because the function was presented
 * as guaranteeing more than arithmetic can.
 *
 * It computes 721 - 1 = 720 and 30 * 24 = 720 and reports whether they are
 * equal. That is an identity between two constants. It CANNOT see that the two
 * intervals are measured from different anchors — media purge_at from the
 * UPLOAD, the outbox backstop from the SEND — so it was never able to establish
 * the property it was described as establishing, that "a media file outlives
 * the message that points at it". An adversary pass measured that property
 * FALSE with this check green throughout: a send was accepted against a media
 * row whose purge_at had already passed (200/accepted, last_has_media true),
 * the next sweep run unlinked the bytes, and the recipient got a 404.
 *
 * The anchors are no longer required to agree, and that is why the property now
 * holds: SEND_MESSAGE carries `AND md.purge_at > NOW()`
 * (conversations.sql.ts), so a doomed or expired original cannot be attached to
 * a new message whatever clock doomed it, and the refusal is bad_media rather
 * than a Sent bubble over deleted bytes. conversations.statements.spec.ts
 * asserts it against a row in exactly that window (past purge_at, deleted_at
 * still NULL) and the assertion goes red when the term is removed.
 *
 * So read this function as what it is: a guard that the two PUBLISHED NUMBERS
 * stay in step, which is worth having. The guarantee about any individual file
 * is the statement's, not this function's.
 */
export function mediaRetentionMatchesTheSweep(): {
  mediaRetentionHours: number;
  outboxBackstopHours: number;
  matches: boolean;
} {
  const bound = worstCaseBound();
  const outboxBackstopHours =
    bound.unfetchedBodyHours - bound.mediaExpiryToUnlinkHours;
  const mediaRetentionHours = MEDIA_RETENTION_DAYS * 24;
  return {
    mediaRetentionHours,
    outboxBackstopHours,
    matches: mediaRetentionHours === outboxBackstopHours,
  };
}
