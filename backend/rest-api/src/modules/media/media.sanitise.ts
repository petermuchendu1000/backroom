import * as zlib from 'zlib';

import { MAX_UPLOAD_BYTES, StorableContentType } from './media.constants';

/**
 * SNIFFING AND METADATA REMOVAL. No I/O, no database, no Nest — so every claim
 * below is testable on bytes alone (media.sanitise.spec.ts).
 *
 * WHY THE FILE IS REBUILT RATHER THAN EDITED.
 *
 * A JPEG straight off a phone camera carries an APP1 segment holding a TIFF
 * structure with a GPS IFD: latitude, longitude, altitude, plus Make, Model
 * and a wall-clock timestamp. For an anonymous mental health service, storing
 * that and then handing the file to the other person — or showing it to a
 * moderator, or attaching it to a report that outlives both accounts under D7
 * — DEANONYMISES the user by coordinate. That is the worst thing this product
 * can do to someone.
 *
 * So the decision is to STRIP, and the implementation is a rebuild from a
 * WHITELIST of structural parts rather than a search-and-delete of the parts we
 * happen to know about. The difference is the whole point: a blocklist of
 * "APP1, and XMP, and IPTC, and ..." is only as good as today's list of
 * metadata containers, and an unknown APP14 or a private PNG chunk sails
 * through it. A whitelist drops everything that is not needed to decode the
 * pixels, so a container nobody here has heard of is dropped by default.
 *
 * TRAILING BYTES ARE TRUNCATED TOO. Both parsers stop at the end-of-image
 * marker (JPEG EOI, PNG IEND) and copy nothing after it, so a polyglot that
 * appends an archive or a second document to a valid image loses the appendix.
 *
 * WHAT THIS IS NOT. It is not a decoder and it does not re-encode: the
 * entropy-coded scan of a JPEG and the IDAT chunks of a PNG are copied byte for
 * byte, so the pixels are exactly the pixels that arrived. It therefore cannot
 * promise the file is renderable, only that it is structurally well-formed and
 * carries no metadata container. That is the right trade: re-encoding would
 * need an image library, would change every byte, and would make the
 * "the pixels are unaltered" assertion untestable.
 */

/** Why a file was refused. These names reach the client verbatim — see D8. */
export type MediaRefusalReason =
  | 'empty'
  | 'too_large'
  | 'unsupported_type'
  | 'malformed_image'
  | 'aborted';

/**
 * WHERE the refusal happened. Reported to the client alongside the reason, and
 * it exists because of a MEASURED HOLE IN THIS MODULE'S OWN TESTS.
 *
 *   'declared' — refused from the Content-Length header, before a byte of body
 *                was read.
 *   'stream'   — refused while counting the body as it arrived. This is the one
 *                that bounds a client sending chunked transfer-encoding with no
 *                Content-Length at all.
 *   'content'  — refused after the whole body was read, by sanitiseUpload.
 *
 * WHY IT IS NOT MERELY A DIAGNOSTIC. `too_large` is checked TWICE, once in
 * readCapped() while reading and once in sanitiseUpload() as defence in depth.
 * Mutation-tested: with readCapped's running total disabled entirely, all 85
 * tests in this module still passed, because the second check caught the
 * oversize body after buffering the whole thing and answered the same 413. The
 * test could not tell a streaming limit from a buffer-it-all-then-complain
 * limit — which is the difference between bounded and unbounded memory under
 * attack. Naming the stage makes the two observable, and
 * media.upload.spec.ts now asserts 'stream' for the chunked case.
 */
export type MediaRefusalStage = 'declared' | 'stream' | 'content';

/**
 * A refusal, carrying the reason as data.
 *
 * NOT an HttpException: the service maps these onto statuses, because the
 * service is the only place that knows the mapping has to stay in step with
 * D8's client contract. Throwing a Nest exception from a pure byte function
 * would put the HTTP status in the one file that has no business knowing it.
 */
export class MediaRefusal extends Error {
  constructor(
    readonly reason: MediaRefusalReason,
    message: string,
    readonly stage: MediaRefusalStage = 'content',
  ) {
    super(message);
    this.name = 'MediaRefusal';
  }
}

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * What the bytes ACTUALLY are, which is not the client's to declare.
 *
 * The request's Content-Type header and any filename are never consulted —
 * nothing in this module reads them. A client that sends `Content-Type:
 * image/png` and a JPEG body gets 'image/jpeg' here and a JPEG row; a client
 * that sends `image/png` and an ELF binary gets null and a refusal. There is no
 * code path in which a declared type decides what is stored or what is served
 * back, which matters because the served Content-Type is what makes a browser
 * decide whether to execute something.
 */
export function sniffContentType(bytes: Buffer): StorableContentType | null {
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(JPEG_MAGIC)) {
    return 'image/jpeg';
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    return 'image/png';
  }
  return null;
}

export interface SanitisedMedia {
  contentType: StorableContentType;
  bytes: Buffer;
}

/**
 * Sniff, then rebuild. The single entry point the service calls.
 *
 * Order is load-bearing: the type is decided from the magic bytes BEFORE any
 * parsing, so the parser that runs is the one the bytes chose and not the one
 * the client asked for.
 */
export function sanitiseUpload(bytes: Buffer): SanitisedMedia {
  if (bytes.length === 0) {
    throw new MediaRefusal('empty', 'no bytes were sent');
  }
  if (bytes.length > MAX_UPLOAD_BYTES) {
    // Defence in depth. readCapped() refuses before this is reached; this is
    // here so sanitiseUpload() is safe to call from anywhere.
    throw new MediaRefusal('too_large', 'upload exceeds the ceiling');
  }
  const contentType = sniffContentType(bytes);
  if (contentType === null) {
    throw new MediaRefusal(
      'unsupported_type',
      'the bytes are not a JPEG or a PNG',
    );
  }
  const stripped =
    contentType === 'image/jpeg' ? stripJpeg(bytes) : stripPng(bytes);
  if (stripped.length === 0) {
    // byte_size is CHECK (byte_size > 0): a zero-length result must never
    // reach the INSERT, where it would be a 23514 and therefore a 500.
    throw new MediaRefusal('malformed_image', 'nothing survived sanitising');
  }
  return { contentType, bytes: stripped };
}

// ------------------------------------------------------------------- JPEG

/**
 * THE JPEG WHITELIST. A segment survives only if its marker is named here.
 *
 * THIS WAS A BLOCKLIST AND IT WAS WRONG. Until this commit the rule was
 * `(marker >= 0xe0 && marker <= 0xef) || marker === 0xfe` — drop every APPn and
 * COM, keep everything else — while the module header above claimed a whitelist
 * and promised that "a container nobody here has heard of is dropped by
 * default". It was not. MEASURED at the commit before this one, through a real
 * upload over a real socket: a JPEG with three segments spliced in after SOI
 * (0xF1 carrying `SECRET-CANARY-F1-GPS--1.2917,36.8219`, COM, and 0xDC) was
 * stored with the 0xF1 and 0xDC payloads INTACT ON DISK and served back to the
 * other member byte-for-byte; only the COM segment died. Markers 0xF0-0xFD
 * (JPGn, "reserved for JPEG extensions") and 0xDC/0xDE/0xDF carry arbitrary
 * length-prefixed payloads, so they were a covert channel for exactly the thing
 * this module exists to remove — and a channel whose contents reports.service.ts
 * then copies into a report_evidence row held 90 days and surviving Delete
 * Account on both accounts under D7.
 *
 * So the rule is now the one the header always described: name what a decoder
 * needs and drop the rest, including markers that do not exist yet.
 *
 *   0xC0-0xCF except 0xC8  SOF0..SOF15 (the frame headers), DHT (0xC4),
 *                          DAC (0xCC). 0xC8 is "JPG", reserved and unused, so
 *                          it is dropped like any other unknown.
 *   0xDB                   DQT, the quantisation tables.
 *   0xDD                   DRI, the restart interval.
 *   0xDA                   SOS, and the entropy-coded scan after it.
 *
 * SOI (0xD8) and EOI (0xD9) are handled by the walker itself, and the
 * standalone markers TEM/RSTn carry no segment to copy.
 *
 * COST, STATED, AND IT IS WIDER THAN THE OLD RULE'S. On top of the ICC and
 * Adobe losses the header already records, this now also drops DNL (0xDC) and
 * the hierarchical-mode DHP/EXP (0xDE/0xDF). DNL supplies the line count for a
 * frame whose SOF declared height 0, and hierarchical JPEG is a mode no phone
 * camera emits; a file that genuinely depended on either will be refused as
 * malformed rather than silently mangled, because the SOF/SOS requirement below
 * is checked after the rebuild. That is the correct direction for this product:
 * a refusal the person can see beats a coordinate they cannot.
 */
function isStructuralMarker(marker: number): boolean {
  if (marker >= 0xc0 && marker <= 0xcf) {
    return marker !== 0xc8;
  }
  return marker === 0xdb || marker === 0xdd || marker === 0xda;
}

/**
 * Rebuild a JPEG from its structural segments.
 *
 * DROPPED: APP0 (JFIF), APP1 (EXIF and XMP — this is the GPS one), APP2 (ICC),
 * APP13 (IPTC/Photoshop), APP14 (Adobe), every other APPn, and COM. KEPT: SOI,
 * DQT, DHT, DAC, SOF0..SOF15, DRI, SOS and the entropy-coded data after each
 * SOS, EOI.
 *
 * COST, STATED: dropping APP2 drops an embedded ICC profile, so a
 * wide-gamut photo may render with slightly different colour. Dropping APP14
 * drops Adobe's colour-transform hint, which can change how a CMYK or YCCK
 * JPEG is interpreted by a decoder that relied on it. Both are accepted: a
 * colour shift is not a coordinate.
 *
 * MULTI-SCAN (progressive) JPEGs are handled, because the scan walker finds the
 * next real marker rather than assuming the first SOS runs to the end of the
 * file. Everything after EOI is discarded.
 */
export function stripJpeg(bytes: Buffer): Buffer {
  const out: Buffer[] = [];
  const n = bytes.length;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new MediaRefusal('malformed_image', 'no JPEG start-of-image');
  }
  out.push(Buffer.from([0xff, 0xd8]));

  // A frame header and a scan must both survive the rebuild, or there are no
  // pixels in what we would store. See the EOI branch below.
  let sawFrame = false;
  let sawScan = false;
  let i = 2;
  for (;;) {
    if (i >= n) {
      throw new MediaRefusal('malformed_image', 'JPEG ended without EOI');
    }
    if (bytes[i] !== 0xff) {
      throw new MediaRefusal('malformed_image', 'expected a JPEG marker');
    }
    // 0xFF fill bytes are legal before a marker.
    while (i < n && bytes[i] === 0xff) {
      i++;
    }
    if (i >= n) {
      throw new MediaRefusal('malformed_image', 'JPEG ended inside a marker');
    }
    const marker = bytes[i];
    i++;

    if (marker === 0xd9) {
      // A JPEG WITH NO PIXELS IS NOT AN IMAGE, and before this commit it was
      // storable: MEASURED, `SOI + one 0xF1 segment of 1160 bytes + EOI`
      // returned 201 with contentType image/jpeg and byteSize 1168, so the
      // endpoint was arbitrary file hosting for anyone holding a token. stripPng
      // has required IHDR and IDAT since it was written (see sawIdat below);
      // this is the same requirement on the same grounds.
      if (!sawFrame || !sawScan) {
        throw new MediaRefusal(
          'malformed_image',
          'JPEG carries no frame or no scan',
        );
      }
      out.push(Buffer.from([0xff, 0xd9]));
      return Buffer.concat(out);
    }
    // Standalone markers carry no length. TEM and the restart markers should
    // not appear here, but skipping them is better than misreading the next
    // two bytes as a length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (i + 2 > n) {
      throw new MediaRefusal('malformed_image', 'JPEG segment has no length');
    }
    const length = bytes.readUInt16BE(i);
    if (length < 2 || i + length > n) {
      throw new MediaRefusal('malformed_image', 'JPEG segment length is wrong');
    }
    if (isStructuralMarker(marker)) {
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc) {
        sawFrame = true;
      }
      if (marker === 0xda) {
        sawScan = true;
      }
      out.push(Buffer.from([0xff, marker]));
      out.push(bytes.subarray(i, i + length));
    }
    i += length;

    if (marker === 0xda) {
      // Entropy-coded data runs to the next real marker. Inside it a 0xFF is
      // either stuffing (0xFF 0x00), a restart marker (0xFF 0xD0..0xD7), or a
      // fill byte — anything else is the marker that ends this scan.
      let j = i;
      for (;;) {
        if (j >= n) {
          throw new MediaRefusal('malformed_image', 'JPEG scan is truncated');
        }
        if (bytes[j] !== 0xff) {
          j++;
          continue;
        }
        if (j + 1 >= n) {
          throw new MediaRefusal('malformed_image', 'JPEG scan is truncated');
        }
        const next = bytes[j + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          j += 2;
          continue;
        }
        if (next === 0xff) {
          j += 1;
          continue;
        }
        break;
      }
      out.push(bytes.subarray(i, j));
      i = j;
    }
  }
}

// -------------------------------------------------------------------- PNG

/**
 * The only PNG chunks that survive.
 *
 * IHDR, PLTE, tRNS and IDAT are what a decoder needs for the pixels; IEND ends
 * the file. Everything else goes, which is the point: eXIf (the GPS one), tEXt,
 * zTXt and iTXt are metadata containers, and gAMA, cHRM, sRGB, iCCP, pHYs,
 * bKGD, sBIT, hIST, sPLT, tIME and any private chunk are dropped by default
 * rather than by being listed. tIME in particular is a wall-clock timestamp.
 *
 * COST, STATED: dropping iCCP/sRGB/gAMA can shift rendered colour, and dropping
 * pHYs loses the physical-size hint. Same trade as the JPEG ICC profile.
 */
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Rebuild a PNG from the whitelisted chunks, verifying each chunk's CRC first.
 *
 * THE CRC CHECK IS NOT DECORATION. Chunks are copied verbatim, so a corrupt or
 * hand-crafted chunk would be copied with its bad CRC intact and stored as a
 * valid-looking PNG that no decoder will open. Checking it here is what lets
 * the refusal be a 400 the client can render as "Photo could not be sent"
 * instead of a file that 404s in spirit three weeks later.
 */
export function stripPng(bytes: Buffer): Buffer {
  const n = bytes.length;
  if (n < 8 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new MediaRefusal('malformed_image', 'no PNG signature');
  }
  const out: Buffer[] = [bytes.subarray(0, 8)];
  let i = 8;
  let sawIhdr = false;
  let sawIdat = false;
  const idat: Buffer[] = [];

  for (;;) {
    if (i + 12 > n) {
      throw new MediaRefusal('malformed_image', 'PNG ended without IEND');
    }
    const length = bytes.readUInt32BE(i);
    if (length > MAX_UPLOAD_BYTES) {
      throw new MediaRefusal('malformed_image', 'PNG chunk length is absurd');
    }
    const end = i + 12 + length;
    if (end > n) {
      throw new MediaRefusal('malformed_image', 'PNG chunk runs off the end');
    }
    const type = bytes.subarray(i + 4, i + 8).toString('latin1');
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new MediaRefusal('malformed_image', 'PNG chunk type is not a name');
    }
    const declared = bytes.readUInt32BE(i + 8 + length);
    if (crc32(bytes.subarray(i + 4, i + 8 + length)) !== declared) {
      throw new MediaRefusal('malformed_image', 'PNG chunk CRC does not match');
    }
    if (!sawIhdr && type !== 'IHDR') {
      throw new MediaRefusal('malformed_image', 'PNG does not start with IHDR');
    }
    if (type === 'IHDR') {
      sawIhdr = true;
    }
    if (type === 'IDAT') {
      sawIdat = true;
    }
    if (type === 'IDAT') {
      // Held back rather than copied: the whole zlib stream is rebuilt below.
      idat.push(bytes.subarray(i + 8, i + 8 + length));
    } else if (PNG_KEEP.has(type)) {
      out.push(bytes.subarray(i, end));
    }
    i = end;
    if (type === 'IEND') {
      if (!sawIdat) {
        throw new MediaRefusal('malformed_image', 'PNG carries no image data');
      }
      // The rebuilt IDAT goes in front of IEND, which is the last thing out.
      const iend = out.pop()!;
      out.push(chunk('IDAT', deflateStreamOnly(Buffer.concat(idat))), iend);
      return Buffer.concat(out);
    }
  }
}

/** Serialise one PNG chunk: length, type, payload, CRC32 over type+payload. */
function chunk(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(payload.length, 0);
  head.write(type, 4, 'latin1');
  const body = Buffer.concat([head.subarray(4, 8), payload]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, payload, crc]);
}

/**
 * Return the prefix of a PNG's concatenated IDAT payloads that the zlib stream
 * ACTUALLY OCCUPIES, dropping anything after it.
 *
 * WHY THIS EXISTS. The chunk whitelist above is real — eXIf, tEXt and a
 * post-IEND trailer all die — but until this commit a whitelisted chunk was
 * copied verbatim after only its CRC was checked, and a zlib stream ignores
 * trailing bytes. MEASURED through a real upload: a Pillow-produced PNG whose
 * IDAT payload had `CANARY-INSIDE-IDAT-GPS--1.2917,36.8219` appended and its
 * CRC recomputed was stored with the canary INTACT ON DISK and still decoded
 * cleanly, while the module's own header promised the output "carries no
 * metadata container". A chunk whitelist cannot bound the CONTENTS of a chunk
 * it keeps, so the bound has to come from the format inside it.
 *
 * NOTE WHAT THIS DOES *NOT* DO. It does not decode, re-encode or recompress:
 * `engine.bytesWritten` is the count of INPUT bytes the inflater consumed, so
 * the surviving prefix is the original compressed bytes unchanged and the
 * pixels remain provably the pixels that arrived. Only bytes outside the
 * deflate stream are lost, and by construction no decoder was reading those.
 *
 * COST, STATED: the rebuild emits ONE IDAT chunk where the input may have had
 * many, so a PNG's chunk layout is not preserved (its pixels are). A stream
 * zlib refuses outright is a refusal rather than a stored file, which is the
 * same direction as the CRC check above.
 */
function deflateStreamOnly(idat: Buffer): Buffer {
  if (idat.length === 0) {
    throw new MediaRefusal('malformed_image', 'PNG image data is empty');
  }
  let consumed: number;
  try {
    const result = zlib.inflateSync(idat, { info: true }) as unknown as {
      engine: { bytesWritten: number };
    };
    consumed = result.engine.bytesWritten;
  } catch {
    throw new MediaRefusal('malformed_image', 'PNG image data does not inflate');
  }
  if (!Number.isInteger(consumed) || consumed <= 0 || consumed > idat.length) {
    // Defensive: if the engine ever stops reporting a usable count, refuse
    // rather than fall back to copying the padding we are here to remove.
    throw new MediaRefusal('malformed_image', 'PNG image data is not bounded');
  }
  return idat.subarray(0, consumed);
}
