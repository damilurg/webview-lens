// PNG as a browser writes a picture of a page: read into pixels and written from them, with the zlib of
// Node.js. Only what is needed for that: no palette, no interlacing, no color profile.
// https://www.w3.org/TR/png-3/

import zlib from 'node:zlib';

import type { Picture } from '../core/picture.ts';
import { errorMessage } from '../shared/utils.ts';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Samples of a pixel by color type: grey, colors, grey with opacity, colors with opacity. */
const SAMPLES: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** Playwright takes no picture with a longer side; this many pixels need 400 MB already. */
const MAX_PIXELS = 100_000_000;

const HEADER_LENGTH = 13;

const chunksOf = (data: Buffer): { type: string; body: Buffer }[] => {
    const chunks: { type: string; body: Buffer }[] = [];
    let at = SIGNATURE.length;

    while (at < data.length) {
        const length = data.readUInt32BE(at);
        const end = at + 8 + length;

        // 4 more: the checksum. The one of zlib inside covers the pixels.
        if (end + 4 > data.length) throw new Error('it ends too early');
        chunks.push({
            type: data.toString('latin1', at + 4, at + 8),
            body: data.subarray(at + 8, end),
        });
        at = end + 4;
    }

    return chunks;
};

/** Which of its neighbors a byte is told from: left, above, or the one between them. */
const paeth = (left: number, above: number, corner: number): number => {
    const estimate = left + above - corner;
    const [toLeft, toAbove, toCorner] = [left, above, corner].map((value) =>
        Math.abs(estimate - value),
    );

    if (toLeft === undefined || toAbove === undefined || toCorner === undefined) return 0;
    if (toLeft <= toAbove && toLeft <= toCorner) return left;

    return toAbove <= toCorner ? above : corner;
};

const PREDICTORS: readonly ((left: number, above: number, corner: number) => number)[] = [
    () => 0,
    (left) => left,
    (_, above) => above,
    (left, above) => (left + above) >> 1,
    paeth,
];

/** Undoes the filter of each row in place, and drops the byte that names it. */
const unfilter = (raw: Buffer, rowLength: number, step: number): Buffer => {
    const rows = raw.length / (rowLength + 1);
    const out = Buffer.alloc(rows * rowLength);

    for (let row = 0; row < rows; row += 1) {
        const from = row * (rowLength + 1);
        const to = row * rowLength;
        const predict = PREDICTORS[raw.readUInt8(from)];

        if (!predict) throw new Error('a row has an unknown filter');
        for (let index = 0; index < rowLength; index += 1) {
            const isFirst = index < step;
            const left = isFirst ? 0 : (out[to + index - step] ?? 0);
            const above = row === 0 ? 0 : (out[to + index - rowLength] ?? 0);
            const corner = isFirst || row === 0 ? 0 : (out[to + index - rowLength - step] ?? 0);

            out[to + index] = (raw[from + 1 + index] ?? 0) + predict(left, above, corner);
        }
    }

    return out;
};

const decode = (data: Buffer): Picture => {
    if (!data.subarray(0, SIGNATURE.length).equals(SIGNATURE)) throw new Error('it is no PNG');

    const chunks = chunksOf(data);
    const header = chunks[0];

    if (header?.type !== 'IHDR' || header.body.length !== HEADER_LENGTH) {
        throw new Error('it has no header');
    }

    const { body } = header;
    const [width, height] = [body.readUInt32BE(0), body.readUInt32BE(4)];
    const [depth, colorType, interlacing] = [
        body.readUInt8(8),
        body.readUInt8(9),
        body.readUInt8(12),
    ];
    const samples = SAMPLES[colorType];

    if (samples === undefined || (depth !== 8 && depth !== 16) || interlacing !== 0) {
        throw new Error(
            'it is of a kind that browsers do not write: palette, few colors or interlaced',
        );
    }
    if (width === 0 || height === 0 || width * height > MAX_PIXELS) {
        throw new Error(`its size is ${width}x${height}`);
    }

    // Of 16 bits the first 8 are kept: a screen of more colors writes them.
    const bytes = depth / 8;
    const rowLength = width * samples * bytes;
    const expected = (rowLength + 1) * height;
    const raw = zlib.inflateSync(
        Buffer.concat(chunks.filter(({ type }) => type === 'IDAT').map((chunk) => chunk.body)),
        { maxOutputLength: expected },
    );

    if (raw.length !== expected) throw new Error('it has too few pixels');

    const rows = unfilter(raw, rowLength, samples * bytes);
    const pixels = new Uint8Array(width * height * 4);
    const isGrey = samples < 3;

    for (let pixel = 0; pixel < width * height; pixel += 1) {
        const sample = (index: number) => rows[(pixel * samples + index) * bytes] ?? 0;
        const hasOpacity = samples === 2 || samples === 4;

        pixels.set(
            [
                sample(0),
                sample(isGrey ? 0 : 1),
                sample(isGrey ? 0 : 2),
                hasOpacity ? sample(samples - 1) : 255,
            ],
            pixel * 4,
        );
    }

    return { width, height, pixels };
};

/** Throws with what is wrong, in one line. */
export const decodePng = (data: Buffer): Picture => {
    try {
        return decode(data);
    } catch (error) {
        throw new Error(`The picture cannot be read: ${errorMessage(error)}`, { cause: error });
    }
};

const chunk = (type: string, body: Buffer): Buffer => {
    const out = Buffer.alloc(body.length + 12);

    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 'latin1');
    body.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, body.length + 8)), body.length + 8);

    return out;
};

export const encodePng = ({ width, height, pixels }: Picture): Buffer => {
    const header = Buffer.alloc(HEADER_LENGTH);
    const rowLength = width * 4;
    const raw = Buffer.alloc((rowLength + 1) * height);

    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.writeUInt8(8, 8);
    header.writeUInt8(6, 9);
    for (let row = 0; row < height; row += 1) {
        raw.set(pixels.subarray(row * rowLength, (row + 1) * rowLength), row * (rowLength + 1) + 1);
    }

    return Buffer.concat([
        SIGNATURE,
        chunk('IHDR', header),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
};
