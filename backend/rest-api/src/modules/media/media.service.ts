import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { createReadStream, promises as fs } from 'fs';
import type { IncomingMessage } from 'http';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { Readable } from 'stream';
import { DataSource } from 'typeorm';

import { resolveUnderRoot } from '../conversations/conversations.sweep';
import {
  MAX_UPLOAD_BYTES,
  MEDIA_RETENTION_INTERVAL,
  StorableContentType,
  UPLOAD_STALL_MS,
} from './media.constants';
import {
  CALLER_IS_MEMBER,
  FIND_MEDIA_FOR_MEMBER,
  INSERT_MEDIA,
} from './media.sql';
import { MediaRefusal, sanitiseUpload } from './media.sanitise';

/** A uuid, for building the one path component that is not generated here. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The stored path for one upload: users/<uploader_id>/<media_id>.
 *
 * EXPORTED SO THE LAYOUT IS A TESTED CONTRACT RATHER THAN A COMMENT. The shape
 * is constrained by two pieces of shipped code — the sweep's resolveUnderRoot()
 * and Delete Account's <root>/users/<uuid> subtree removal — and
 * media.sanitise.spec.ts asserts both against this function's output instead of
 * against prose. See the class header for the full reasoning.
 *
 * MUTATION NOTE, RECORDED RATHER THAN HIDDEN: the resolveUnderRoot() call in
 * store() is defence in depth with NO observable behaviour, because both
 * components of this path are server-generated and always safe. Replacing that
 * call with a plain path.join() left all 85 tests in this module green, and no
 * test can distinguish them without first breaking uuid generation. It is kept
 * because an unlink and a write are both poor places to discover a path is
 * wrong (users.service.ts:11-17), and the property that IS testable — that this
 * layout is one the sweep accepts — is tested directly below.
 */
/**
 * The declared Content-Types that a body parser registered in this application
 * will CONSUME before a controller sees the request.
 *
 * Kept in step with @nestjs/platform-express's registerParserMiddleware, which
 * installs exactly `json` and `urlencoded`. media.routes.spec.ts asserts the
 * live middleware stack against this list, so a parser added by anyone — here,
 * in main.ts, or by a Nest upgrade — turns that test red instead of silently
 * reopening the hang this list exists to prevent.
 */
export const PARSER_CLAIMED_CONTENT_TYPES = [
  'application/json',
  'application/x-www-form-urlencoded',
];

export function objectPathFor(uploaderId: string, mediaId: string): string {
  return `users/${uploaderId}/${mediaId}`;
}

export interface StoredMedia {
  mediaId: string;
  contentType: StorableContentType;
  byteSize: number;
  purgeAt: Date;
}

export interface ServableMedia {
  contentType: string;
  byteSize: number;
  stream: Readable;
}

/**
 * THE WRITER conversation_media.purge_at HAS NEVER HAD.
 *
 * Before this module there was no `INSERT INTO conversation_media` anywhere
 * outside a spec, so the sweep could delete media and nothing could create it,
 * and the published 30-day media promise was about an empty table. This class
 * is the only thing that writes that table.
 *
 * ---------------------------------------------------------------------------
 * THE STORAGE LAYOUT, AND THE TWO OTHER THINGS THAT DEPEND ON IT
 *
 *   object_path = users/<uploader_id>/<media_id>
 *
 * It is NOT a free choice. Two pieces of shipped code already have opinions:
 *
 *  1. THE SWEEP must be able to unlink it. conversations.sweep.ts resolves
 *     object_path with resolveUnderRoot(), which splits on '/' and requires
 *     every segment to match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ and the result to
 *     resolve inside the root. 'users' and two uuids all pass. A layout with a
 *     leading slash, a dotted directory, or a date like 2026/03/14 built with
 *     any other separator would be refused by the sweep — which does not fail
 *     loudly, it ALARMS and leaves the bytes on disk past their deadline. This
 *     module imports that exact function rather than reimplementing the rule,
 *     so a path this module can write is a path the sweep can delete, by
 *     construction and not by agreement.
 *
 *  2. DELETE ACCOUNT already unlinks <root>/users/<uuid> recursively
 *     (users.service.ts purgeMedia, and configuration.ts:102 documents it as
 *     the shipped layout). Keying the subtree on the UPLOADER is what makes
 *     Delete Account actually reach the bytes. A conversation-keyed layout
 *     would leave every file a deleting user ever uploaded on disk until the
 *     sweep got to it, which is up to 30 days of a departed user's photos.
 *     uploader_id is ON DELETE SET NULL (007_chat_threads.sql:245), so the ROW
 *     survives that deletion with a NULL uploader and the sweep still collects
 *     it; its unlink then meets ENOENT, which the sweep treats as success.
 *     The two mechanisms converge instead of fighting.
 *
 * NOTHING THE CLIENT SENDS REACHES A PATH. Both components are server-side:
 * the uploader id comes from the verified JWT (req.user.id), and the media id
 * is crypto.randomUUID(). No filename is accepted, no extension is derived, and
 * the request's Content-Type is never read. The UUID_RE check below is the same
 * discipline as users.service.ts:11-17 for the same reason it gives: the value
 * is about to be concatenated into a filesystem path, and '..' segments would
 * walk out of the media root.
 *
 * ---------------------------------------------------------------------------
 * ROW FIRST, THEN BYTES. THE CHOICE, AND WHICH FAILURE IT BUYS.
 *
 * A crash can land between the two, and the two orders fail differently:
 *
 *   BYTES WITH NO ROW is a RETENTION LEAK, and a permanent one. The sweep only
 *   ever learns a file exists by reading its row (idx_conv_media_sweep is on
 *   conversation_media, 007_chat_threads.sql:261-262). A file with no row is
 *   invisible to every deletion path this product has — the sweep, Delete
 *   Account's subtree removal would catch it only if it happened to be under
 *   that user, and nothing else looks — so it sits on disk for ever. For a file
 *   that may carry a person's face, that is the failure that matters.
 *
 *   A ROW WITH NO BYTES is a 404 and it SELF-HEALS. Serving stats the file and
 *   answers 404; the sweep's unlink meets ENOENT, which it treats as success
 *   (conversations.sweep.ts unlink()), writes deleted_at and the row is gone at
 *   purge_at. 007_chat_threads.sql:256-258 records exactly this preference for
 *   the delete direction — "a crash between the two leaves a row with no file
 *   (the read path 404s, which is correct) and never a file with no row" — and
 *   this is the same preference in the create direction.
 *
 * So: mkdir the directory, INSERT the row, then write the bytes. The mkdir is
 * first so that a misconfigured or unwritable media.root is caught with NOTHING
 * written at all, which is the common case and the one worth making clean. The
 * remaining window is the file write itself, and it falls on the 404 side.
 * media.upload.spec.ts proves both: a dead root leaves 0 rows and 0 bytes, and
 * a row whose bytes are absent 404s and is then collected by the real sweep.
 */
@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService,
  ) {}

  /**
   * Read the request body with a hard ceiling, sniff it, strip its metadata,
   * record it and write it.
   *
   * Every refusal is an HttpException with a 4xx status and a body carrying
   * `verdict: 'bad_media'`, never a 500 — see the controller and D8. A 500
   * makes an Android client render "Not sent" and retry the same bytes for
   * ever; a 4xx with a reason makes it render "Photo could not be sent".
   */
  async store(
    callerId: string,
    conversationId: string,
    req: IncomingMessage,
  ): Promise<StoredMedia> {
    if (!UUID_RE.test(callerId)) {
      // Unreachable through the JWT strategy, which is the point: the value is
      // about to become a directory name.
      throw new InternalServerErrorException('caller id is not a uuid');
    }

    // MEMBERSHIP FIRST, SO A REFUSAL COSTS NOTHING. See CALLER_IS_MEMBER for
    // what this is and, more importantly, what it is not: INSERT_MEDIA's
    // `FROM member` below is still the gate, and this probe cannot be the only
    // check because between the two a membership could change. What it does is
    // stop a non-member buying a 5 MiB buffer, a full structural rebuild and a
    // directory under the media root for the price of one request.
    const [probe] = await this.db.query(CALLER_IS_MEMBER, [
      conversationId,
      callerId,
    ]);
    if (!probe?.is_member) {
      throw new ForbiddenException('Not a member of that conversation');
    }

    const bytes = await this.readCapped(req);
    const clean = sanitiseUpload(bytes);

    const root = this.mediaRoot();
    const mediaId = randomUUID();
    const objectPath = objectPathFor(callerId, mediaId);
    // The sweep's own guard, on the value we are about to store, BEFORE it is
    // stored. A path the sweep could not delete must never reach the table.
    const absolute = resolveUnderRoot(root, objectPath);

    try {
      await fs.mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
    } catch (error) {
      // Nothing is written and no row exists. Loud, because an instance that
      // cannot write media also cannot be trusted to delete it.
      this.logger.error(
        `ALARM: media.root is not usable; nothing was stored: ` +
          `${(error as Error).message}`,
      );
      throw new InternalServerErrorException('media storage is unavailable');
    }

    const [row] = await this.db.query(INSERT_MEDIA, [
      conversationId,
      callerId,
      mediaId,
      objectPath,
      clean.contentType,
      clean.bytes.length,
      MEDIA_RETENTION_INTERVAL,
    ]);
    if (!row?.is_member) {
      throw new ForbiddenException('Not a member of that conversation');
    }

    try {
      // 'wx' fails if the path already exists, so a uuid collision or a
      // replayed write can never overwrite someone else's bytes. 0o600 because
      // nothing but this process reads the file.
      //
      // MUTATION NOTE, RECORDED RATHER THAN HIDDEN — this flag is UNTESTED
      // defence in depth, exactly like the resolveUnderRoot() call above it.
      // Changing it to 'w' leaves the whole media suite green (measured by an
      // adversary pass: 91 passed, 2 skipped, identical to baseline), and no
      // test can distinguish the two while both path components are
      // server-generated uuids: the collision this guards is unreachable
      // without a seam that lets a test choose the media id, and adding one
      // would be production shape bought for a test. So the honest statement
      // is that "two uploads can never overwrite each other" rests on
      // crypto.randomUUID() uniqueness and NOT on this flag; the flag is what
      // makes the claim true if that assumption ever fails.
      await fs.writeFile(absolute, clean.bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // The row stays. See the header: a row with no bytes is a 404 that the
      // sweep collects, and deleting the row here would turn a partial write
      // into bytes nothing can ever find.
      this.logger.error(
        `ALARM: ${mediaId} has a row and no bytes; it will 404 until the ` +
          `sweep collects it: ${(error as Error).message}`,
      );
      throw new InternalServerErrorException('media storage failed');
    }

    return {
      mediaId: row.media_id,
      contentType: clean.contentType,
      byteSize: clean.bytes.length,
      purgeAt: row.purge_at,
    };
  }

  /**
   * Resolve a media id to bytes, for a member of the conversation and nobody
   * else.
   *
   * The authorisation is FIND_MEDIA_FOR_MEMBER's WHERE clause. This method adds
   * no check of its own and can add none, because it never sees an object_path
   * for a caller the statement refused.
   */
  async serve(
    callerId: string,
    conversationId: string,
    mediaId: string,
  ): Promise<ServableMedia> {
    const [row] = await this.db.query(FIND_MEDIA_FOR_MEMBER, [
      conversationId,
      callerId,
      mediaId,
    ]);
    if (!row?.is_member) {
      throw new ForbiddenException('Not a member of that conversation');
    }
    if (!row.object_path) {
      throw new NotFoundException('No such media in that conversation');
    }

    const root = this.mediaRoot();
    let absolute: string;
    try {
      // The stored path is ours and should already be safe. It is checked anyway
      // for the reason users.service.ts:11-17 gives, and with the sweep's own
      // function: a read is not a place to find out a path is wrong either, and
      // a stored '../../etc/passwd' must be a 404 and an alarm rather than a
      // file.
      absolute = resolveUnderRoot(root, row.object_path);
    } catch (error) {
      // Shape only, never the path: it is attacker-influenced by hypothesis.
      this.logger.error(
        `ALARM: refusing to serve ${mediaId}: ${(error as Error).message}`,
      );
      throw new NotFoundException('No such media in that conversation');
    }

    let size: number;
    try {
      const stat = await fs.stat(absolute);
      if (!stat.isFile()) {
        throw new Error('not a regular file');
      }
      size = stat.size;
    } catch {
      // The row-with-no-bytes case. A 404, deliberately, and not a 500: the
      // bytes are genuinely not there and the sweep will tidy the row.
      throw new NotFoundException('No such media in that conversation');
    }

    return {
      contentType: row.content_type,
      byteSize: size,
      stream: createReadStream(absolute),
    };
  }

  /**
   * Count the body as it arrives and refuse the moment it crosses the ceiling.
   *
   * THE CONTENT-LENGTH CHECK IS A FAST PATH, NOT THE LIMIT. A client can lie in
   * that header or omit it entirely under chunked transfer-encoding, so the
   * running total is what actually bounds the read. Both shapes are tested.
   *
   * ON CROSSING, THE STREAM IS PAUSED AND NOT DESTROYED. Destroying the request
   * tears down the socket, and with it the 413 the person needs in order to see
   * "Photo could not be sent" — the refusal would arrive as a transport failure
   * and D8's distinction would be lost. This is body-parser's own behaviour
   * (unpipe, pause, raise) for the same reason.
   */
  private readCapped(req: IncomingMessage): Promise<Buffer> {
    // A DECLARED CONTENT-TYPE THAT A BODY PARSER WOULD EAT IS REFUSED HERE.
    //
    // Nest's express adapter registers body-parser GLOBALLY ahead of every
    // route (express-adapter.js registerParserMiddleware, which installs
    // exactly jsonParser and urlencodedParser; the live stack is `query,
    // expressInit, jsonParser, urlencodedParser, bound dispatch`). Those
    // parsers CONSUME the request stream when the declared type matches, so by
    // the time this method ran, 'end' had already fired — and readCapped's
    // listeners were attached to a stream that was over. The promise never
    // settled, no response was ever written, and server.requestTimeout could
    // not save it because the request was COMPLETE and that timer was already
    // cleared.
    //
    // MEASURED before this fix, against the real app over real sockets:
    // `application/json` with body `{}`, and `application/x-www-form-urlencoded`
    // with `a=1` or with JPEG bytes, each returned NO RESPONSE WITHIN DEADLINE
    // at 12s; an adversary pass watched one such request for 400 seconds with
    // the socket still open. ~70 bytes bought a socket, an Express req/res pair
    // and a pending promise for ever, on an endpoint with no rate limit. The
    // accidental path mattered more than the malicious one: `curl -X POST
    // --data-binary @photo.jpg` sends urlencoded BY DEFAULT, so the single most
    // likely operator command was an unkillable request.
    //
    // WHY THIS IS A NAMED LIST AND NOT A WHITELIST OF octet-stream.
    //
    // The first version of this fix refused everything except
    // application/octet-stream, and it broke a security property this module is
    // built on: "a JPEG declared as image/png is stored as image/jpeg" went
    // from 201 to 415. That test is not incidental — the whole point of
    // sniffContentType() is that the stored and SERVED type comes from the
    // bytes and never from the header, and a client that lies about the type
    // must still get the truth stored. `image/png` is claimed by no registered
    // parser, so the stream arrives intact and there is nothing to defend
    // against. Refusing it bought no safety and gave up a tested guarantee.
    //
    // So the list names the types a parser in THIS application actually
    // consumes. That is a closed, inspectable set rather than F2's open-ended
    // one — and media.routes.spec.ts asserts the live express stack holds
    // exactly those two parsers, so adding a third turns that test red and
    // forces this list to be revisited. The readableEnded guard below is the
    // structural backstop that makes a parser nobody updated this list for a
    // REFUSAL rather than a hang.
    const declaredType = req.headers['content-type'];
    if (declaredType !== undefined) {
      const bare = declaredType.split(';')[0].trim().toLowerCase();
      if (PARSER_CLAIMED_CONTENT_TYPES.includes(bare)) {
        return Promise.reject(
          new MediaRefusal(
            'unsupported_type',
            `Content-Type ${bare} is consumed by a body parser; send the raw ` +
              `bytes as application/octet-stream or with no Content-Type`,
            'declared',
          ),
        );
      }
    }

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      return Promise.reject(
        new MediaRefusal(
          'too_large',
          `declared ${declared} bytes, ceiling is ${MAX_UPLOAD_BYTES}`,
          'declared',
        ),
      );
    }

    // BELT AND BRACES FOR THE SAME CLASS OF BUG. The check above closes every
    // declared type that a parser claims TODAY. This closes the shape itself:
    // if the stream has already been READ TO ITS END when we get here, waiting
    // for 'end' waits for an event that has fired, so never wait. main.ts
    // passes `rawBody: true`, which makes the adapter keep the original bytes,
    // so when they are there they are used and when they are not this is a
    // refusal the client can render — never a hang.
    //
    // THE TEST IS `readableEnded` AND IT MUST NOT BE `complete`. This was
    // written as `req.complete || req.readableEnded` first and it broke every
    // legitimate upload — MEASURED: a correct octet-stream upload logged
    // `complete=true readableEnded=false rawBodyIsBuffer=false` and was refused
    // 400 'aborted'. `req.complete` means the whole HTTP message has been
    // RECEIVED AND PARSED off the socket, which for a small body is true long
    // before anybody reads it (the async JWT guard's database round trip is
    // more than enough time); the bytes are then sitting unread in a paused
    // stream and reading them works perfectly. `readableEnded` is the one that
    // means 'end' has actually been emitted, i.e. someone else drained it.
    if (req.readableEnded) {
      const raw = (req as unknown as { rawBody?: unknown }).rawBody;
      if (Buffer.isBuffer(raw)) {
        if (raw.length > MAX_UPLOAD_BYTES) {
          return Promise.reject(
            new MediaRefusal(
              'too_large',
              `sent more than ${MAX_UPLOAD_BYTES} bytes`,
              'stream',
            ),
          );
        }
        return Promise.resolve(raw);
      }
      return Promise.reject(
        new MediaRefusal(
          'aborted',
          'the request body was consumed before it reached this handler',
          'stream',
        ),
      );
    }

    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      // A STALLED UPLOAD IS BOUNDED HERE, NOT BY server.requestTimeout.
      //
      // MEASURED before this commit: declaring `Content-Length: 5242880` and
      // writing 846 bytes without ever ending the body held the socket for
      // 312 SECONDS — one small write bought five minutes of a socket plus
      // whatever had been buffered, on an endpoint with no rate limit. The
      // ceiling was enforced while reading, as the constants file claims, but
      // only against bytes that ARRIVE; a client that lies UPWARD and then
      // stops sending was bounded by nothing in this module.
      //
      // The timer is reset by every chunk, so it bounds SILENCE and not the
      // transfer: a genuinely slow phone on a bad Kenyan mobile link keeps its
      // upload alive as long as it is making progress, which is the condition
      // this product actually has to tolerate. A stall becomes a 4xx carrying a
      // verdict, in bounded time, instead of a socket held open for minutes.
      let timer: NodeJS.Timeout;
      const settle = (fn: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const armStallTimer = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          req.removeListener('data', onData);
          req.pause();
          settle(() =>
            reject(
              new MediaRefusal(
                'aborted',
                `no body progress for ${UPLOAD_STALL_MS}ms`,
                'stream',
              ),
            ),
          );
        }, UPLOAD_STALL_MS);
        // The read is the only thing this timer guards, so it must never be
        // the reason the process stays alive.
        timer.unref?.();
      };

      const onData = (chunk: Buffer): void => {
        armStallTimer();
        total += chunk.length;
        if (total > MAX_UPLOAD_BYTES) {
          req.removeListener('data', onData);
          req.unpipe?.(undefined as never);
          req.pause();
          settle(() =>
            reject(
              new MediaRefusal(
                'too_large',
                `sent more than ${MAX_UPLOAD_BYTES} bytes`,
                'stream',
              ),
            ),
          );
          return;
        }
        chunks.push(chunk);
      };

      armStallTimer();
      req.on('data', onData);
      req.on('end', () =>
        settle(() => resolve(Buffer.concat(chunks, total))),
      );
      req.on('aborted', () =>
        settle(() =>
          reject(
            new MediaRefusal('aborted', 'the upload was abandoned', 'stream'),
          ),
        ),
      );
      req.on('error', (error) => settle(() => reject(error)));
    });
  }

  private mediaRoot(): string {
    const root = this.config.get<string>('media.root');
    if (!root) {
      this.logger.error('ALARM: media.root is not configured');
      throw new InternalServerErrorException('media storage is unavailable');
    }
    return root;
  }
}

/**
 * D8's mapping, in one place: a MediaRefusal becomes a 4xx whose body carries
 * `verdict: 'bad_media'`.
 *
 * WHY A STATUS *AND* A VERDICT. The send endpoint answers 200 with one of six
 * verdicts because a client has to tell a free retry from a renumber from a
 * closed thread, and a 4xx would collapse them (conversations.controller.ts).
 * An upload has no such ambiguity — every refusal here means the same thing to
 * the person, "Photo could not be sent" — so the status is allowed to be a real
 * 4xx, which is what stops a generic HTTP layer retrying it. The body still
 * carries `verdict: 'bad_media'`, the same token POST /messages returns, so an
 * Android client can switch on ONE field for both calls instead of mapping
 * statuses in one place and verdicts in another.
 *
 * `reason` is for logs and for the retry decision, not for the user: nothing in
 * this list should be shown to someone in distress.
 */
export function refusalToHttp(refusal: MediaRefusal): Error {
  const body = {
    verdict: 'bad_media' as const,
    reason: refusal.reason,
    // Which check fired. See MediaRefusalStage: 'stream' is the one that
    // bounds a chunked upload, and a test that cannot see it cannot tell a
    // streaming limit from an unbounded buffer.
    stage: refusal.stage,
    limitBytes: MAX_UPLOAD_BYTES,
  };
  switch (refusal.reason) {
    case 'too_large':
      return new PayloadTooLargeException(body);
    case 'unsupported_type':
      return new UnsupportedMediaTypeException(body);
    case 'empty':
    case 'malformed_image':
    case 'aborted':
      return new BadRequestException(body);
  }
}
