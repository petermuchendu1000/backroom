/**
 * REAL FILES AND A REAL EXIF READER FOR THE MEDIA SPECS.
 *
 * THE FIXTURES ARE NOT HAND-ROLLED BYTES. Both were produced by Pillow 13.0.0
 * (`PIL.Image.save(..., exif=...)`) and read back by Pillow, which reported the
 * Make, the Model, the DateTime and a six-tag GPS IFD. The commands and their
 * output are in the build report. They are stored base64 here, as source,
 * because a binary fixture file that jest has to find is one more thing that
 * can be absent in CI and turn a security test into a skip.
 *
 * THE READER BELOW IS A SECOND, INDEPENDENT IMPLEMENTATION. It walks the TIFF
 * header, IFD0 and the GPS IFD itself rather than looking for the ASCII string
 * 'GPS' or trusting the sanitiser's own idea of what it removed. That is the
 * whole point: a test that asked the stripper "did you strip it?" proves
 * nothing. This asks the bytes.
 *
 * EVERY SPEC THAT USES THESE ASSERTS THE TAG IS PRESENT BEFORE THE UPLOAD. A
 * stripping test over a fixture that never carried the tag is the vacuous green
 * this project keeps getting bitten by.
 */

/** 908 bytes. 8x8 JPEG, quality 90, with IFD0 Make/Model/DateTime and a GPS IFD. */
export const JPEG_WITH_GPS_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/4QD2RXhpZgAATU0AKgAAAAgABAEPAAIAAAALAAAAPgEQAAIA' +
  'AAAJAAAASgEyAAIAAAAUAAAAVIglAAQAAAABAAAAaAAAAABPbmdlcm9UZXN0AABQaXhlbCA3YQAA' +
  'MjAyNjowMzoxNCAxNTowOToyNgAABgAAAAEAAAAEAgIAAAABAAIAAAACUwAAAAACAAUAAAADAAAA' +
  'tgADAAIAAAACRQAAAAAEAAUAAAADAAAAzgAGAAUAAAABAAAA5gAAAAAAAAABAAAAAQAAABEAAAAB' +
  'AAACxAAAABkAAAAkAAAAAQAAADEAAAABAAAB8gAAABkAAAcDAAAAAf/bAEMAAwICAwICAwMDAwQD' +
  'AwQFCAUFBAQFCgcHBggMCgwMCwoLCw0OEhANDhEOCwsQFhARExQVFRUMDxcYFhQYEhQVFP/bAEMB' +
  'AwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU' +
  'FBQUFBQUFP/AABEIAAgACAMBIgACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJ' +
  'Cgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQz' +
  'YnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoOE' +
  'hYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm' +
  '5+jp6vHy8/T19vf4+fr/xAAfAQADAQEBAQEBAQEBAAAAAAAAAQIDBAUGBwgJCgv/xAC1EQACAQIE' +
  'BAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZ' +
  'GiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SV' +
  'lpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4' +
  '+fr/2gAMAwEAAhEDEQA/AOC+D37J/wDqP9D9P4aKKKeFxNT2a1OngbjLOf7Gp/vf6+8//9k=';

/** 368 bytes. 8x8 PNG with two tEXt chunks and an eXIf chunk carrying GPS. */
export const PNG_WITH_GPS_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAIXRFWHRDb21tZW50AHNlbnQgZnJv' +
  'bSBLaWFtYnUgYXQgMTU6MDlwUwWLAAAAEnRFWHRBdXRob3IAYSByZWFsIG5hbWWI4wt6AAAArmVY' +
  'SWZNTQAqAAAACAADAQ8AAgAAAAsAAAAyARAAAgAAAAkAAAA+iCUABAAAAAEAAABIAAAAAE9uZ2Vy' +
  'b1Rlc3QAAFBpeGVsIDdhAAAABAABAAIAAAACUwAAAAACAAUAAAADAAAAfgADAAIAAAACRQAAAAAE' +
  'AAUAAAADAAAAlgAAAAAAAAABAAAAAQAAABEAAAABAAACxAAAABkAAAAkAAAAAQAAADEAAAABAAAB' +
  '8gAAABlyDwKqAAAAMklEQVR4nGNkYGCQx4ZYGAQZGBgYMRFcggkNIUswIyM0CRY4wpRghSCsEmwM' +
  'DGy4JNgB/FUB+j/KxpoAAAAASUVORK5CYII=';

export const jpegWithGps = (): Buffer => Buffer.from(JPEG_WITH_GPS_B64, 'base64');
export const pngWithGps = (): Buffer => Buffer.from(PNG_WITH_GPS_B64, 'base64');

/** EXIF tag ids this reader names, so an assertion reads as English. */
export const TAG = {
  make: 0x010f,
  model: 0x0110,
  dateTime: 0x0132,
  gpsIfdPointer: 0x8825,
  gpsLatitudeRef: 0x0001,
  gpsLatitude: 0x0002,
  gpsLongitudeRef: 0x0003,
  gpsLongitude: 0x0004,
};

export interface ExifFindings {
  /** IFD0 tag ids that were present. */
  ifd0Tags: number[];
  make: string | null;
  model: string | null;
  dateTime: string | null;
  /** GPS IFD tag ids. Empty means there was no GPS IFD. */
  gpsTags: number[];
  /** Degrees/minutes/seconds as stored, if tag 0x0002 and 0x0004 were there. */
  latitude: number[] | null;
  longitude: number[] | null;
}

const EMPTY: ExifFindings = {
  ifd0Tags: [],
  make: null,
  model: null,
  dateTime: null,
  gpsTags: [],
  latitude: null,
  longitude: null,
};

interface Tiff {
  buf: Buffer;
  big: boolean;
}

function u16(t: Tiff, at: number): number {
  return t.big ? t.buf.readUInt16BE(at) : t.buf.readUInt16LE(at);
}
function u32(t: Tiff, at: number): number {
  return t.big ? t.buf.readUInt32BE(at) : t.buf.readUInt32LE(at);
}

/** One IFD as a map of tag -> {type, count, valueOffsetOrValue}. */
function readIfd(
  t: Tiff,
  at: number,
): Map<number, { type: number; count: number; raw: number; inlineAt: number }> {
  const out = new Map<
    number,
    { type: number; count: number; raw: number; inlineAt: number }
  >();
  if (at + 2 > t.buf.length) {
    return out;
  }
  const count = u16(t, at);
  for (let i = 0; i < count; i++) {
    const entry = at + 2 + i * 12;
    if (entry + 12 > t.buf.length) {
      break;
    }
    out.set(u16(t, entry), {
      type: u16(t, entry + 2),
      count: u32(t, entry + 4),
      raw: u32(t, entry + 8),
      inlineAt: entry + 8,
    });
  }
  return out;
}

const TYPE_SIZE: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  7: 1,
  9: 4,
  10: 8,
};

function valueBytes(
  t: Tiff,
  e: { type: number; count: number; raw: number; inlineAt: number },
): Buffer | null {
  const unit = TYPE_SIZE[e.type];
  if (!unit) {
    return null;
  }
  const total = unit * e.count;
  if (total <= 4) {
    return t.buf.subarray(e.inlineAt, e.inlineAt + total);
  }
  if (e.raw + total > t.buf.length) {
    return null;
  }
  return t.buf.subarray(e.raw, e.raw + total);
}

function asciiOf(t: Tiff, e: Parameters<typeof valueBytes>[1]): string | null {
  const b = valueBytes(t, e);
  if (!b) {
    return null;
  }
  return b.toString('latin1').replace(/\0+$/, '');
}

function rationalsOf(
  t: Tiff,
  e: Parameters<typeof valueBytes>[1],
): number[] | null {
  if (e.type !== 5) {
    return null;
  }
  const b = valueBytes(t, e);
  if (!b || b.length < e.count * 8) {
    return null;
  }
  const out: number[] = [];
  for (let i = 0; i < e.count; i++) {
    const num = t.big ? b.readUInt32BE(i * 8) : b.readUInt32LE(i * 8);
    const den = t.big ? b.readUInt32BE(i * 8 + 4) : b.readUInt32LE(i * 8 + 4);
    out.push(den === 0 ? 0 : num / den);
  }
  return out;
}

/** Parse a TIFF block (what sits after 'Exif\0\0', or a PNG eXIf chunk). */
export function readTiff(buf: Buffer): ExifFindings {
  if (buf.length < 8) {
    return EMPTY;
  }
  const order = buf.subarray(0, 2).toString('latin1');
  if (order !== 'MM' && order !== 'II') {
    return EMPTY;
  }
  const t: Tiff = { buf, big: order === 'MM' };
  if (u16(t, 2) !== 42) {
    return EMPTY;
  }
  const ifd0 = readIfd(t, u32(t, 4));
  const findings: ExifFindings = {
    ifd0Tags: [...ifd0.keys()].sort((a, b) => a - b),
    make: ifd0.has(TAG.make) ? asciiOf(t, ifd0.get(TAG.make)!) : null,
    model: ifd0.has(TAG.model) ? asciiOf(t, ifd0.get(TAG.model)!) : null,
    dateTime: ifd0.has(TAG.dateTime)
      ? asciiOf(t, ifd0.get(TAG.dateTime)!)
      : null,
    gpsTags: [],
    latitude: null,
    longitude: null,
  };
  const pointer = ifd0.get(TAG.gpsIfdPointer);
  if (pointer) {
    const gps = readIfd(t, pointer.raw);
    findings.gpsTags = [...gps.keys()].sort((a, b) => a - b);
    const lat = gps.get(TAG.gpsLatitude);
    const lon = gps.get(TAG.gpsLongitude);
    findings.latitude = lat ? rationalsOf(t, lat) : null;
    findings.longitude = lon ? rationalsOf(t, lon) : null;
  }
  return findings;
}

export interface JpegShape {
  /** Every marker byte seen, in order (0xE1 is APP1, the EXIF one). */
  markers: number[];
  /** True if the ASCII 'Exif\0\0' appears ANYWHERE in the file. */
  exifHeaderAnywhere: boolean;
  /** Width and height read out of the first SOF segment, or null. */
  size: { width: number; height: number } | null;
  /** The entropy-coded bytes of every scan, concatenated. The pixels. */
  scan: Buffer;
  exif: ExifFindings;
}

/**
 * Walk a JPEG's marker structure. An independent walker, written for the test
 * — it shares no code with media.sanitise.ts, so it cannot agree with a bug.
 */
export function describeJpeg(bytes: Buffer): JpegShape {
  const markers: number[] = [];
  const scans: Buffer[] = [];
  let size: { width: number; height: number } | null = null;
  let exif = EMPTY;
  const n = bytes.length;
  let i = 2;
  while (i + 1 < n) {
    if (bytes[i] !== 0xff) {
      break;
    }
    while (i < n && bytes[i] === 0xff) {
      i++;
    }
    const marker = bytes[i];
    i++;
    markers.push(marker);
    if (marker === 0xd9) {
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (i + 2 > n) {
      break;
    }
    const length = bytes.readUInt16BE(i);
    const payload = bytes.subarray(i + 2, i + length);
    if (marker === 0xe1 && payload.subarray(0, 6).toString('latin1') === 'Exif\0\0') {
      exif = readTiff(payload.subarray(6));
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (!size && payload.length >= 5) {
        size = { height: payload.readUInt16BE(1), width: payload.readUInt16BE(3) };
      }
    }
    i += length;
    if (marker === 0xda) {
      let j = i;
      while (j + 1 < n) {
        if (bytes[j] !== 0xff) {
          j++;
          continue;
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
      scans.push(bytes.subarray(i, j));
      i = j;
    }
  }
  return {
    markers,
    exifHeaderAnywhere: bytes.includes(Buffer.from('Exif\0\0', 'latin1')),
    size,
    scan: Buffer.concat(scans),
    exif,
  };
}

export interface PngShape {
  chunks: string[];
  /** Text from every tEXt/zTXt/iTXt chunk, decoded loosely. */
  text: string[];
  /** IDAT payloads concatenated. The pixels. */
  idat: Buffer;
  exif: ExifFindings;
}

/** Walk a PNG's chunk list. Again independent of media.sanitise.ts. */
export function describePng(bytes: Buffer): PngShape {
  const chunks: string[] = [];
  const text: string[] = [];
  const idats: Buffer[] = [];
  let exif = EMPTY;
  let i = 8;
  while (i + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(i);
    const type = bytes.subarray(i + 4, i + 8).toString('latin1');
    const payload = bytes.subarray(i + 8, i + 8 + length);
    chunks.push(type);
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      text.push(payload.toString('latin1'));
    }
    if (type === 'IDAT') {
      idats.push(Buffer.from(payload));
    }
    if (type === 'eXIf') {
      exif = readTiff(payload);
    }
    i += 12 + length;
    if (type === 'IEND') {
      break;
    }
  }
  return { chunks, text, idat: Buffer.concat(idats), exif };
}
