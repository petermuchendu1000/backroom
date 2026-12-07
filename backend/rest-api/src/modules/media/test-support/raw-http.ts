import * as http from 'http';
import type { AddressInfo } from 'net';
import type { INestApplication } from '@nestjs/common';

/**
 * A REAL HTTP CLIENT FOR THE MEDIA SPECS, AND WHY SUPERTEST IS NOT USED HERE.
 *
 * The upload is raw bytes in the request body, and two of its security
 * properties are about the FRAMING of that body rather than its content:
 *
 *   - the size ceiling must hold when Content-Length is absent (chunked
 *     transfer-encoding), because otherwise the limit is one the client chooses
 *     to impose on itself;
 *   - and it must hold when Content-Length LIES, for the same reason.
 *
 * superagent (supertest's engine) serialises a Buffer and sets Content-Length
 * itself, so neither shape is expressible through it. node:http is, exactly, so
 * the specs that prove the ceiling use this.
 *
 * It also returns the response body as a Buffer rather than a string, which the
 * fetch tests need: a JPEG round-tripped through a utf-8 decode is not the JPEG
 * that was stored, and an assertion on it would be meaningless.
 */

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The body as JSON, or null when it does not parse. */
  json(): any | null;
}

export interface RawOptions {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: Buffer;
  /**
   * Send the body without a Content-Length, in chunks, so the server has to
   * count what arrives. Node adds Transfer-Encoding: chunked for us.
   */
  chunked?: boolean;
  /**
   * Send this Content-Length instead of the body's real length. Used to prove
   * the ceiling is not resting on the header.
   */
  lieAboutLength?: number;
}

/**
 * Start a chunked upload, write some of it, then DESTROY the socket.
 *
 * There is no response to wait for — that is the point of an abort — so this
 * resolves once the socket is gone and the caller asserts on the database and
 * the filesystem instead. A short settle is included because the server's
 * 'aborted' handler runs on its own tick.
 */
export function abortMidUpload(
  origin: string,
  opts: { path: string; headers?: Record<string, string>; writeBytes: number },
): Promise<void> {
  const url = new URL(opts.path, origin);
  return new Promise<void>((resolve) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      // No Content-Length: chunked, so the server cannot know the body ended.
      headers: { ...(opts.headers ?? {}) },
    });
    req.on('error', () => undefined);
    const chunk = Buffer.alloc(opts.writeBytes, 0x41);
    chunk[0] = 0xff;
    chunk[1] = 0xd8;
    chunk[2] = 0xff;
    req.write(chunk, () => {
      req.destroy();
      setTimeout(resolve, 150);
    });
  });
}

/** Start the app on an ephemeral port and return its origin. */
export async function listen(app: INestApplication): Promise<string> {
  await app.listen(0, '127.0.0.1');
  const server: http.Server = app.getHttpServer();
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

export function raw(origin: string, opts: RawOptions): Promise<RawResponse> {
  const url = new URL(opts.path, origin);
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const body = opts.body;

  if (body && !opts.chunked) {
    headers['Content-Length'] = String(opts.lieAboutLength ?? body.length);
  }

  return new Promise<RawResponse>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: opts.method,
        headers,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(parts);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: buf,
            json: () => {
              try {
                return JSON.parse(buf.toString('utf8'));
              } catch {
                return null;
              }
            },
          });
        });
        res.on('error', reject);
      },
    );
    // A refused upload makes the server answer while the client may still be
    // writing. Node surfaces that as EPIPE/ECONNRESET on the request; it is not
    // a test failure, so it is swallowed and the RESPONSE decides the result.
    // If no response ever arrives the promise never settles and jest times out,
    // which is the correct failure rather than a false pass.
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' || error.code === 'ECONNRESET') {
        return;
      }
      reject(error);
    });

    if (!body) {
      req.end();
      return;
    }
    if (!opts.chunked) {
      req.end(body);
      return;
    }
    // 64 KiB at a time, so the server's per-chunk counter is genuinely
    // exercised rather than handed the whole body in one event.
    const step = 64 * 1024;
    let at = 0;
    const pump = (): void => {
      while (at < body.length) {
        const slice = body.subarray(at, at + step);
        at += slice.length;
        if (!req.write(slice)) {
          req.once('drain', pump);
          return;
        }
      }
      req.end();
    };
    pump();
  });
}
