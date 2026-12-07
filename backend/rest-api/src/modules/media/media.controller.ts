import {
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { MAX_UPLOAD_BYTES } from './media.constants';
import { MediaRefusal } from './media.sanitise';
import { MediaService, refusalToHttp } from './media.service';

/**
 * Chat media: the upload that creates a conversation_media row, and the fetch
 * that serves its bytes to a member of that conversation and to nobody else.
 *
 * Paths are declared relative to 'conversations/:conversationId/media' and
 * main.ts adds the 'api/v1' global prefix inside bootstrap(), so the shipped
 * paths are /api/v1/conversations/<uuid>/media — see media.routes.spec.ts,
 * which sets that prefix itself because createTestingModule never calls
 * bootstrap() (F9).
 *
 * THE CONVERSATION ID IS IN THE PATH ON PURPOSE, on both routes. It is the
 * subject of the authorisation: the statements check that the caller is a
 * member of THIS conversation and that the media row belongs to it, so a
 * mediaId learned from somewhere else cannot be fetched by pairing it with a
 * conversation the caller is in. Both ids go through ParseUUIDPipe, so a path
 * segment that is not a uuid is a 400 before any handler runs and no segment
 * the client sends can ever be part of a filesystem path.
 *
 * THERE IS NO STATIC FILE MIDDLEWARE ANYWHERE IN THIS APPLICATION. main.ts
 * installs the global prefix, CORS, a ValidationPipe and Swagger; it calls
 * neither useStaticAssets nor express.static, and no module does either. So
 * these two handlers are the only way bytes under media.root leave the process,
 * and media.upload.spec.ts asserts that a request for a raw object_path 404s
 * rather than trusting that sentence.
 */
@ApiTags('conversations')
@Controller('conversations/:conversationId/media')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class MediaController {
  constructor(private readonly media: MediaService) {}

  /**
   * Upload bytes. The body is the file and nothing else — no multipart, no
   * filename, no JSON envelope.
   *
   * 201 with { mediaId, contentType, byteSize, purgeAt }. contentType is what
   * the BYTES were, not what the request claimed, and byteSize is the size
   * AFTER metadata was stripped, so a client that wants to show the size shows
   * the size of what we stored.
   *
   * Every refusal is a 4xx whose body carries verdict:'bad_media' — see
   * refusalToHttp() for why a status AND a verdict.
   */
  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Upload chat media; returns a mediaId for /messages' })
  @ApiResponse({ status: 201, description: 'Stored; mediaId in the body' })
  @ApiResponse({ status: 400, description: 'bad_media: empty or malformed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a member of that conversation' })
  @ApiResponse({ status: 413, description: 'bad_media: over the size ceiling' })
  @ApiResponse({ status: 415, description: 'bad_media: not a JPEG or a PNG' })
  async upload(
    @Req() req: any,
    @Param('conversationId', ParseUUIDPipe) conversationId: string,
  ) {
    try {
      return await this.media.store(req.user.id, conversationId, req);
    } catch (error) {
      // A MediaRefusal is the ONLY thing turned into a 4xx here. Anything else
      // — a database error, an unwritable root — stays what it is, because
      // telling a client "bad_media" for a server fault would make it drop the
      // photo and tell the person to take another one.
      if (error instanceof MediaRefusal) {
        throw refusalToHttp(error);
      }
      throw error;
    }
  }

  /**
   * Fetch the bytes. A member of this conversation only.
   *
   * @Res() is used, which switches off Nest's own response handling — that is
   * required here, because the body is a file stream and not a serialisable
   * object. For the same reason the headers are set on `res` directly and NOT
   * with @Header(): one mechanism, visible at the point it takes effect. They
   * are not decoration:
   *
   *   Content-Type         the SNIFFED type from the row, never the client's.
   *   X-Content-Type-Options: nosniff
   *                        stops a browser second-guessing that type and
   *                        executing the file as something else.
   *   Content-Disposition: attachment
   *                        the bytes are user-supplied and this host also
   *                        serves the API; nothing here should ever render
   *                        in-origin.
   *   Cache-Control: no-store, private
   *                        this file is deleted at purge_at, and a cached copy
   *                        in a proxy outlives that deletion. The retention
   *                        promise is about copies, not about rows.
   */
  @Get(':mediaId')
  @ApiOperation({ summary: 'Fetch chat media (members of the conversation only)' })
  @ApiResponse({ status: 200, description: 'The bytes' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a member of that conversation' })
  @ApiResponse({ status: 404, description: 'No such media in that conversation' })
  async fetch(
    @Req() req: any,
    @Param('conversationId', ParseUUIDPipe) conversationId: string,
    @Param('mediaId', ParseUUIDPipe) mediaId: string,
    @Res() res: Response,
  ): Promise<void> {
    const found = await this.media.serve(req.user.id, conversationId, mediaId);
    res.setHeader('Content-Type', found.contentType);
    res.setHeader('Content-Length', String(found.byteSize));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Cache-Control', 'no-store, private');
    found.stream.on('error', () => {
      // Headers are already out, so there is no status left to send. Cutting
      // the response is the only honest signal, and it is better than a
      // truncated body that looks complete.
      res.destroy();
    });
    found.stream.pipe(res);
  }
}

/** Exported so the spec asserts the number the client is told, not a literal. */
export const UPLOAD_CEILING_BYTES = MAX_UPLOAD_BYTES;
