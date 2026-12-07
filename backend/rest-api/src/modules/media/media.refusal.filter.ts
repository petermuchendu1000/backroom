import {
  ArgumentsHost,
  Catch,
  HttpException,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';

import { MAX_UPLOAD_BYTES } from './media.constants';

/**
 * Make EVERY 4xx on the media upload route carry `verdict: 'bad_media'`, even
 * the ones this application never sees.
 *
 * WHY A GLOBAL FILTER AND NOT `@UseFilters` ON THE CONTROLLER.
 *
 * Nest's express adapter registers body-parser GLOBALLY, ahead of routing
 * (express-adapter.js registerParserMiddleware). A request whose declared type
 * one of those parsers claims is parsed BEFORE MediaController exists for this
 * request, so a parse failure never reaches a controller-scoped filter — there
 * is no controller in scope yet. MEASURED, at the commit before this one, over
 * real sockets against the real app:
 *
 *   Content-Type: application/json + JPEG bytes
 *     -> 400 {"message":"Unexpected token ... is not valid JSON",
 *             "error":"Bad Request","statusCode":400}
 *   Content-Type: application/json + a 200,000-byte body
 *     -> 413 {"statusCode":413,"message":"request entity too large"}
 *
 * Both PARSE AS JSON and neither carries `verdict`, which is precisely the
 * shape the client contract tells Android to treat as a transport fault and
 * retry. Retrying is futile: the same bytes with the same headers fail
 * identically for ever. The 413 is worse than useless to an operator — it
 * reports body-parser's 100 KB default while media.constants.ts, the 201
 * response and the published contract all say 5,242,880 — so a capacity
 * investigation starts from a number nothing in this module uses.
 *
 * WHAT THIS DOES NOT DO. It does not widen anything. It rewrites a response
 * only when ALL of these hold: the status is 4xx, the request is a POST to this
 * module's own upload path, and the body does not already carry a verdict.
 * Every other exception in the application — including a 5xx on this very route,
 * which MUST stay a 5xx so the client renders "Not sent" and not "Photo could
 * not be sent" — is handed to BaseExceptionFilter unchanged.
 */
const UPLOAD_PATH =
  /^\/api\/v1\/conversations\/[0-9a-fA-F-]{36}\/media\/?(\?.*)?$/;

/** A 4xx an Express middleware raised as a plain Error, or 0 if there is none. */
function numericStatus(exception: unknown): number {
  const candidate = exception as { status?: unknown; statusCode?: unknown };
  for (const value of [candidate?.status, candidate?.statusCode]) {
    if (typeof value === 'number' && Number.isInteger(value)) {
      return value;
    }
  }
  return 0;
}

@Catch()
export class MediaRefusalFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(MediaRefusalFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    // THE STATUS IS NOT ALWAYS ON AN HttpException, AND THAT IS MEASURED.
    // The two refusals this filter exists for arrive in two different shapes:
    //
    //   ctor=BadRequestException  isHttpEx=true   status=400   (bad JSON body)
    //   ctor=PayloadTooLargeError isHttpEx=false  status=413   (over 100 KB)
    //
    // The first is Nest's own conversion of body-parser's SyntaxError; the
    // second is body-parser's raw error object, which carries `status` and
    // `statusCode` and never becomes an HttpException at all. A first version of
    // this filter read the status only from HttpException and therefore left
    // the 413 exactly as it found it — verdict-less — which is the half of the
    // finding that misreports the size ceiling. Read both.
    const status = exception instanceof HttpException
      ? exception.getStatus()
      : numericStatus(exception);

    if (
      status >= 400 &&
      status <= 499 &&
      req?.method === 'POST' &&
      typeof req.originalUrl === 'string' &&
      UPLOAD_PATH.test(req.originalUrl)
    ) {
      const existing = exception instanceof HttpException
        ? exception.getResponse()
        : null;
      const alreadyTagged =
        typeof existing === 'object' &&
        existing !== null &&
        (existing as { verdict?: unknown }).verdict === 'bad_media';

      if (!alreadyTagged) {
        // Shape only, never the body: the body is somebody's photo and the
        // parser's message quotes its leading bytes back at us.
        this.logger.warn(
          `upload refused by middleware before the handler ran: status ` +
            `${status}; answered as bad_media`,
        );
        res.status(status).json({
          verdict: 'bad_media',
          // The request never reached readCapped, so the framing or the
          // declared type was wrong rather than the image.
          reason: status === 413 ? 'too_large' : 'unsupported_type',
          stage: 'declared',
          limitBytes: MAX_UPLOAD_BYTES,
        });
        return;
      }
    }

    super.catch(exception, host);
  }
}
