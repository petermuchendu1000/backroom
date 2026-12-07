import * as path from 'path';

import { resolveUnderRoot } from '../conversations/conversations.sweep';
import { MAX_UPLOAD_BYTES, mediaRetentionMatchesTheSweep } from './media.constants';
import { objectPathFor } from './media.service';
import {
  MediaRefusal,
  sanitiseUpload,
  sniffContentType,
  stripJpeg,
  stripPng,
} from './media.sanitise';
import {
  TAG,
  describeJpeg,
  describePng,
  jpegWithGps,
  pngWithGps,
} from './test-support/fixtures';

/**
 * THE BYTES, WITH NO DATABASE, NO FILESYSTEM AND NO HTTP.
 *
 * Every assertion here is about what is in a Buffer. media.upload.spec.ts
 * proves the same properties survive the real endpoint against real
 * PostgreSQL and a real tmpdir; this file is where a failure is legible.
 *
 * THE FIXTURE ASSERTS ITSELF FIRST, IN EVERY STRIPPING TEST. A test that
 * uploads a JPEG and finds no GPS afterwards proves nothing unless the GPS was
 * there to begin with, and the reader that reports it (test-support/fixtures.ts)
 * shares no code with the stripper.
 */
describe('the upload fixtures genuinely carry what the stripper must remove', () => {
  it('the JPEG fixture has an APP1 EXIF segment with a GPS IFD, a device and a timestamp', () => {
    const shape = describeJpeg(jpegWithGps());

    // Channel 1: the segment is there.
    expect(shape.markers).toContain(0xe1);
    // Channel 2: the ASCII header is in the file.
    expect(shape.exifHeaderAnywhere).toBe(true);
    // Channel 3: an independent IFD walk finds the actual values.
    expect(shape.exif.make).toBe('OngeroTest');
    expect(shape.exif.model).toBe('Pixel 7a');
    expect(shape.exif.dateTime).toBe('2026:03:14 15:09:26');
    expect(shape.exif.gpsTags).toContain(TAG.gpsLatitude);
    expect(shape.exif.gpsTags).toContain(TAG.gpsLongitude);
    // THE COORDINATES THEMSELVES. 1 deg 17' 28.32" S, 36 deg 49' 19.92" E.
    expect(shape.exif.latitude).toEqual([1, 17, 28.32]);
    expect(shape.exif.longitude).toEqual([36, 49, 19.92]);
    // And it is a decodable 8x8 image with real scan data.
    expect(shape.size).toEqual({ width: 8, height: 8 });
    expect(shape.scan.length).toBeGreaterThan(0);
  });

  it('the PNG fixture has an eXIf chunk with GPS and two tEXt chunks', () => {
    const shape = describePng(pngWithGps());
    expect(shape.chunks).toEqual(['IHDR', 'tEXt', 'tEXt', 'eXIf', 'IDAT', 'IEND']);
    expect(shape.exif.make).toBe('OngeroTest');
    expect(shape.exif.latitude).toEqual([1, 17, 28.32]);
    expect(shape.exif.longitude).toEqual([36, 49, 19.92]);
    expect(shape.text.join('|')).toContain('sent from Kiambu');
    expect(shape.text.join('|')).toContain('a real name');
    expect(shape.idat.length).toBeGreaterThan(0);
  });
});

describe('sniffing the bytes, never the declaration', () => {
  it('names a JPEG and a PNG from their magic bytes', () => {
    expect(sniffContentType(jpegWithGps())).toBe('image/jpeg');
    expect(sniffContentType(pngWithGps())).toBe('image/png');
  });

  it('refuses the four things a client might send instead', () => {
    // An ELF binary, a shell script, a PDF, and an MP4 — the last of which
    // 007's CHECK would accept and this module will not.
    expect(sniffContentType(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]))).toBeNull();
    expect(sniffContentType(Buffer.from('#!/bin/sh\nrm -rf /\n'))).toBeNull();
    expect(sniffContentType(Buffer.from('%PDF-1.7\n'))).toBeNull();
    const mp4 = Buffer.concat([
      Buffer.from([0, 0, 0, 0x18]),
      Buffer.from('ftypmp42'),
      Buffer.alloc(16),
    ]);
    expect(sniffContentType(mp4)).toBeNull();
  });

  it('a PNG body declared as a JPEG is stored as a PNG, and vice versa', () => {
    // There is no declaration to pass in: sniffContentType takes bytes only,
    // and no caller anywhere reads the request Content-Type. That absence IS
    // the control, so the test asserts the two results disagree with any
    // plausible lie.
    expect(sniffContentType(pngWithGps())).not.toBe('image/jpeg');
    expect(sniffContentType(jpegWithGps())).not.toBe('image/png');
  });

  it('a JPEG magic prefix on non-JPEG bytes is sniffed then refused by the parser', () => {
    // Sniffing is cheap and structural; it is the rebuild that decides.
    const liar = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('not a jpeg')]);
    expect(sniffContentType(liar)).toBe('image/jpeg');
    expect(() => sanitiseUpload(liar)).toThrow(MediaRefusal);
  });
});

describe('stripping a JPEG', () => {
  it('removes the GPS, the device and the timestamp, and keeps the pixels', () => {
    const before = jpegWithGps();
    const beforeShape = describeJpeg(before);
    // The fixture asserts itself. Without this the test below is vacuous.
    expect(beforeShape.exif.latitude).toEqual([1, 17, 28.32]);

    const after = stripJpeg(before);
    const afterShape = describeJpeg(after);

    // Four independent channels on the same claim.
    expect(afterShape.markers).not.toContain(0xe1);
    expect(afterShape.exifHeaderAnywhere).toBe(false);
    expect(after.includes(Buffer.from('OngeroTest'))).toBe(false);
    expect(after.includes(Buffer.from('Pixel 7a'))).toBe(false);
    expect(afterShape.exif.latitude).toBeNull();
    expect(afterShape.exif.longitude).toBeNull();
    expect(afterShape.exif.gpsTags).toEqual([]);
    expect(afterShape.exif.make).toBeNull();
    expect(afterShape.exif.dateTime).toBeNull();

    // THE IMAGE SURVIVED. Same dimensions, and the entropy-coded scan is byte
    // for byte what arrived — this module does not re-encode, so a change here
    // means it corrupted somebody's photo.
    expect(afterShape.size).toEqual({ width: 8, height: 8 });
    expect(afterShape.scan.equals(beforeShape.scan)).toBe(true);
    expect(after.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(after.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    expect(after.length).toBeLessThan(before.length);
  });

  it('drops every APPn and COM segment, AND every marker outside the whitelist', () => {
    const base = stripJpeg(jpegWithGps());
    // Rebuild with an APP2 (ICC), an APP13 (IPTC) and a COM spliced in after
    // SOI. A blocklist tuned to EXIF would let all three through.
    //
    // AND THEN THE TWO THAT MATTER MORE. For as long as this test existed it
    // spliced 0xE2, 0xED and 0xFE only — every one of them inside the old
    // `(marker >= 0xe0 && marker <= 0xef) || marker === 0xfe` blocklist — so it
    // could not fail for the property the module header claims, that "a
    // container nobody here has heard of is dropped by default". It was not:
    // 0xF1 (JPGn, reserved for extensions) and 0xDC (DNL) carried arbitrary
    // length-prefixed payloads straight through, measured end to end as
    // surviving on disk and being served back to the other member. They are
    // spliced here so a return to a blocklist turns this red.
    const seg = (marker: number, payload: Buffer): Buffer =>
      Buffer.concat([
        Buffer.from([0xff, marker]),
        (() => {
          const b = Buffer.alloc(2);
          b.writeUInt16BE(payload.length + 2);
          return b;
        })(),
        payload,
      ]);
    const hostile = Buffer.concat([
      base.subarray(0, 2),
      seg(0xe2, Buffer.from('ICC_PROFILE\0secret-colour')),
      seg(0xed, Buffer.from('Photoshop 3.0\0an author name')),
      seg(0xfe, Buffer.from('taken at -1.29,36.82 on a Pixel')),
      seg(0xf1, Buffer.from('JPGn-SMUGGLED-GPS--1.2917,36.8219')),
      seg(0xdc, Buffer.from('DNL-SMUGGLED-DEVICE-ID-Pixel-7a')),
      base.subarray(2),
    ]);
    // The fixture must really carry all five, or the assertions below prove
    // nothing about what was dropped.
    for (const canary of [
      'ICC_PROFILE',
      'an author name',
      '-1.29,36.82',
      'JPGn-SMUGGLED-GPS',
      'DNL-SMUGGLED-DEVICE-ID',
    ]) {
      expect(hostile.includes(Buffer.from(canary))).toBe(true);
    }
    const after = stripJpeg(hostile);
    expect(after.includes(Buffer.from('ICC_PROFILE'))).toBe(false);
    expect(after.includes(Buffer.from('an author name'))).toBe(false);
    expect(after.includes(Buffer.from('-1.29,36.82'))).toBe(false);
    expect(after.includes(Buffer.from('JPGn-SMUGGLED-GPS'))).toBe(false);
    expect(after.includes(Buffer.from('DNL-SMUGGLED-DEVICE-ID'))).toBe(false);
    expect(after.equals(base)).toBe(true);
  });

  it('truncates anything appended after EOI', () => {
    const polyglot = Buffer.concat([
      jpegWithGps(),
      Buffer.from('PK\x03\x04a-whole-zip-archive-hidden-here'),
    ]);
    const after = stripJpeg(polyglot);
    expect(after.includes(Buffer.from('a-whole-zip-archive'))).toBe(false);
    expect(after.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
  });

  it('refuses a truncated JPEG rather than storing it', () => {
    const half = jpegWithGps().subarray(0, 400);
    expect(() => stripJpeg(half)).toThrow(/EOI|truncated|length/i);
  });
});

describe('stripping a PNG', () => {
  it('removes eXIf and tEXt and keeps IHDR and IDAT', () => {
    const before = pngWithGps();
    const beforeShape = describePng(before);
    expect(beforeShape.exif.latitude).toEqual([1, 17, 28.32]);
    expect(beforeShape.chunks).toContain('eXIf');

    const after = stripPng(before);
    const afterShape = describePng(after);

    expect(afterShape.chunks).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(afterShape.exif.latitude).toBeNull();
    expect(afterShape.exif.gpsTags).toEqual([]);
    expect(afterShape.text).toEqual([]);
    expect(after.includes(Buffer.from('OngeroTest'))).toBe(false);
    expect(after.includes(Buffer.from('sent from Kiambu'))).toBe(false);
    expect(after.includes(Buffer.from('a real name'))).toBe(false);
    // The pixels are untouched.
    expect(afterShape.idat.equals(beforeShape.idat)).toBe(true);
  });

  it('refuses a PNG whose chunk CRC does not match', () => {
    const corrupt = Buffer.from(pngWithGps());
    // The IHDR CRC sits at offset 8 + 4 + 4 + 13 = 29.
    corrupt[29] = corrupt[29] ^ 0xff;
    expect(() => stripPng(corrupt)).toThrow(/CRC/i);
  });

  it('refuses a PNG with no IDAT', () => {
    const before = pngWithGps();
    const shape = describePng(before);
    expect(shape.chunks).toContain('IDAT');
    // Rebuild IHDR + IEND only, copying both chunks whole so their CRCs stay
    // valid — the refusal must come from the missing image data and not from a
    // CRC failure, or this test proves the wrong thing.
    const chunkAt = (name: string): Buffer => {
      let i = 8;
      while (i + 12 <= before.length) {
        const len = before.readUInt32BE(i);
        const type = before.subarray(i + 4, i + 8).toString('latin1');
        if (type === name) {
          return before.subarray(i, i + 12 + len);
        }
        i += 12 + len;
      }
      throw new Error(`no ${name} chunk in the fixture`);
    };
    const noPixels = Buffer.concat([
      before.subarray(0, 8),
      chunkAt('IHDR'),
      chunkAt('IEND'),
    ]);
    expect(() => stripPng(noPixels)).toThrow(/no image data/i);
  });

  it('truncates anything appended after IEND', () => {
    const polyglot = Buffer.concat([pngWithGps(), Buffer.from('trailing-secret')]);
    const after = stripPng(polyglot);
    expect(after.includes(Buffer.from('trailing-secret'))).toBe(false);
  });
});

describe('sanitiseUpload, the one entry point', () => {
  it('refuses zero bytes', () => {
    expect(() => sanitiseUpload(Buffer.alloc(0))).toThrow(
      expect.objectContaining({ reason: 'empty' }),
    );
  });

  it('refuses something over the ceiling even when called directly', () => {
    const huge = Buffer.alloc(MAX_UPLOAD_BYTES + 1);
    huge[0] = 0xff;
    huge[1] = 0xd8;
    huge[2] = 0xff;
    expect(() => sanitiseUpload(huge)).toThrow(
      expect.objectContaining({ reason: 'too_large' }),
    );
  });

  it('refuses a type it will not store, naming the reason the client reads', () => {
    expect(() => sanitiseUpload(Buffer.from('%PDF-1.7\n%%EOF\n'))).toThrow(
      expect.objectContaining({ reason: 'unsupported_type' }),
    );
  });

  it('returns the sniffed type and the stripped bytes for both images', () => {
    const jpeg = sanitiseUpload(jpegWithGps());
    expect(jpeg.contentType).toBe('image/jpeg');
    expect(describeJpeg(jpeg.bytes).exif.latitude).toBeNull();

    const png = sanitiseUpload(pngWithGps());
    expect(png.contentType).toBe('image/png');
    expect(describePng(png.bytes).exif.latitude).toBeNull();
  });
});

describe('the retention interval is tied to the sweep, not to a comment', () => {
  it('media retention equals the outbox backstop the sweep publishes', () => {
    const tie = mediaRetentionMatchesTheSweep();
    // 30 days. If either constant moves alone this fails, which is the point:
    // media shorter than the outbox backstop unlinks the bytes of a message
    // still waiting to be fetched, and media longer than it makes the
    // published 30-day sentence false.
    expect(tie.outboxBackstopHours).toBe(720);
    expect(tie.mediaRetentionHours).toBe(720);
    expect(tie.matches).toBe(true);
  });
});

/**
 * THE STORAGE LAYOUT IS A CONTRACT WITH TWO PIECES OF SHIPPED CODE, and this
 * is where it is asserted against them rather than against a comment.
 *
 * The sweep resolves conversation_media.object_path with resolveUnderRoot()
 * (conversations.sweep.ts) and ALARMS rather than failing loudly when it
 * refuses — so a layout that function rejects does not break the upload, it
 * silently leaves bytes on disk past their retention deadline. That is the
 * failure these assertions exist to prevent, and the function imported here is
 * the sweep's own, not a copy of it.
 */
describe('the object_path layout is one the sweep can delete', () => {
  const ROOT = '/srv/ongero/media';
  const UPLOADER = 'aaaaaaaa-0000-0000-0000-00000000000a';
  const MEDIA = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';

  it('resolves under the root, to exactly the path the writer wrote', () => {
    const relative = objectPathFor(UPLOADER, MEDIA);
    expect(relative).toBe(`users/${UPLOADER}/${MEDIA}`);
    expect(resolveUnderRoot(ROOT, relative)).toBe(
      path.join(ROOT, 'users', UPLOADER, MEDIA),
    );
  });

  it('keys the subtree on the UPLOADER, which is what Delete Account removes', () => {
    // users.service.ts purgeMedia removes <root>/users/<uuid> recursively, and
    // configuration.ts:102 documents that as the shipped layout. A
    // conversation-keyed path would leave a departed user's photos on disk
    // until the sweep got to them — up to 30 days.
    expect(objectPathFor(UPLOADER, MEDIA).startsWith(`users/${UPLOADER}/`)).toBe(
      true,
    );
    const absolute = resolveUnderRoot(ROOT, objectPathFor(UPLOADER, MEDIA));
    expect(absolute.startsWith(path.join(ROOT, 'users', UPLOADER) + path.sep)).toBe(
      true,
    );
  });

  it.each([
    ['a leading dot segment', './users/a/b'],
    ['a dot-dot segment', 'users/../../b'],
    ['an absolute path', '/users/a/b'],
    ['a hidden directory', '.media/users/a/b'],
    ['an empty path', ''],
  ])(
    'the sweep would REFUSE %s, which is why the layout above is not a free choice',
    (_name, bad) => {
      // The control for the two assertions above: resolveUnderRoot is a real
      // gate with real rejections, so "it accepts our layout" says something.
      expect(() => resolveUnderRoot(ROOT, bad)).toThrow();
    },
  );
});
