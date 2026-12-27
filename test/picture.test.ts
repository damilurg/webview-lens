import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';

import { comparePictures, drawDifference, type Picture, shadeBelow } from '../src/core/picture.ts';
import { decodePng, encodePng } from '../src/node/png.ts';

/** Greys, row by row. */
const grey = (rows: readonly (readonly number[])[]): Picture => ({
    width: rows[0]?.length ?? 0,
    height: rows.length,
    pixels: Uint8Array.from(rows.flat().flatMap((value) => [value, value, value, 255])),
});
const pixel = ({ width, pixels }: Picture, x: number, y: number) => [
    ...pixels.slice((y * width + x) * 4, (y * width + x) * 4 + 4),
];

const chunk = (type: string, body: Buffer) => {
    const named = Buffer.concat([Buffer.from(type), body]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];

    length.writeUInt32BE(body.length);
    sum.writeUInt32BE(zlib.crc32(named));

    return Buffer.concat([length, named, sum]);
};

/** A PNG made by hand: `rows` with the byte of the filter in front. */
const png = (
    [width, height]: readonly [number, number],
    { depth = 8, color = 6, interlace = 0 },
    rows: readonly number[],
) => {
    const header = Buffer.alloc(13);

    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([depth, color, 0, 0, interlace], 8);

    const data = zlib.deflateSync(Buffer.from(rows));

    return Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        chunk('IHDR', header),
        // A color profile, as macOS writes one, and the pixels in two pieces.
        chunk('iCCP', Buffer.from('profile')),
        chunk('IDAT', data.subarray(0, 5)),
        chunk('IDAT', data.subarray(5)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
};

describe('two pictures of a page', () => {
    const before = grey([
        [10, 10, 10, 10],
        [10, 10, 10, 10],
        [10, 10, 10, 10],
    ]);

    it('what nobody sees is no difference; the rest is counted and has a place', () => {
        const after = grey([
            [18, 10, 10, 10],
            [10, 10, 19, 10],
            [10, 99, 10, 10],
        ]);

        assert.deepEqual(comparePictures(before, before), { pixels: 0, share: 0, area: null });
        assert.deepEqual(comparePictures(before, after), {
            pixels: 2,
            share: 2 / 12,
            area: { x: 1, y: 1, width: 2, height: 2 },
        });
    });

    it('one color and the opacity count too', () => {
        for (const index of [0, 1, 2, 3]) {
            const after = { ...before, pixels: Uint8Array.from(before.pixels) };

            after.pixels[4 + index] = 100;
            assert.equal(comparePictures(before, after).pixels, 1, String(index));
        }
    });

    it('two sizes differ everywhere, also with as many pixels', () => {
        const turned = grey([
            [10, 10, 10],
            [10, 10, 10],
            [10, 10, 10],
            [10, 10, 10],
        ]);

        assert.deepEqual(comparePictures(before, turned), { pixels: 12, share: 1, area: null });
        assert.equal(drawDifference(before, turned), undefined);
    });

    it('the drawing: red where it differs, pale elsewhere; the pictures stay as they are', () => {
        const after = grey([
            [10, 10, 10, 10],
            [10, 200, 10, 10],
            [10, 10, 10, 10],
        ]);
        const copy = Uint8Array.from(after.pixels);
        const drawn = drawDifference(before, after);

        assert.ok(drawn);
        assert.deepEqual(pixel(drawn, 1, 1), [255, 0, 0, 255]);
        assert.deepEqual(pixel(drawn, 0, 0), [192, 192, 192, 255]);
        assert.deepEqual(after.pixels, copy);
    });

    it('the shade of a keyboard: nothing above it, a line, then grey that lets the page through', () => {
        const page = grey([[255], [255], [255], [255], [0]]);
        const shaded = shadeBelow(page, 1);

        assert.deepEqual(
            [0, 1, 2, 3, 4].map((y) => pixel(shaded, 0, y)[0]),
            [255, 0, 0, 168, 66],
        );
        assert.deepEqual(shadeBelow(page, 5).pixels, page.pixels);
    });
});

describe('PNG', () => {
    it('what is written is read back', () => {
        const picture: Picture = {
            width: 3,
            height: 2,
            pixels: Uint8Array.from({ length: 24 }, (_, index) => index * 10),
        };

        assert.deepEqual(decodePng(encodePng(picture)), picture);
    });

    it('every filter, and pixels in several pieces', () => {
        // The same two pixels in each row, told from the left, from above, from both and by Paeth.
        const row = [10, 20, 30, 255, 40, 60, 80, 255];
        const picture = decodePng(
            png([2, 5], {}, [
                ...[0, ...row],
                ...[1, 10, 20, 30, 255, 30, 40, 50, 0],
                ...[2, 0, 0, 0, 0, 0, 0, 0, 0],
                ...[3, 5, 10, 15, 128, 15, 20, 25, 0],
                ...[4, 0, 0, 0, 0, 0, 0, 0, 0],
            ]),
        );

        assert.deepEqual([...picture.pixels], [row, row, row, row, row].flat());
    });

    it('colors without opacity, greys, and 16 bits for each', () => {
        const read = (...given: Parameters<typeof png>) => [...decodePng(png(...given)).pixels];

        assert.deepEqual(read([1, 1], { color: 2 }, [0, 1, 2, 3]), [1, 2, 3, 255]);
        assert.deepEqual(read([1, 1], { color: 0 }, [0, 7]), [7, 7, 7, 255]);
        assert.deepEqual(read([1, 1], { color: 4 }, [0, 7, 9]), [7, 7, 7, 9]);
        assert.deepEqual(
            read([1, 1], { depth: 16 }, [0, 1, 99, 2, 99, 3, 99, 4, 99]),
            [1, 2, 3, 4],
        );
    });

    it('anything else is an error in one line', () => {
        const good = encodePng({ width: 2, height: 2, pixels: new Uint8Array(16) });

        for (const [data, expected] of [
            [Buffer.from('version https://git-lfs.github.com/spec/v1\n'), /it is no PNG/],
            [Buffer.alloc(0), /it is no PNG/],
            [good.subarray(0, good.length - 20), /ends too early/],
            [good.subarray(0, 8), /no header/],
            [png([1, 1], { color: 3 }, [0, 0]), /palette/],
            [png([1, 1], { depth: 1, color: 0 }, [0, 0]), /few colors/],
            [png([1, 1], { interlace: 1 }, [0, 0, 0, 0, 0]), /interlaced/],
            [png([0, 1], {}, [0]), /size is 0x1/],
            // Its header promises more memory than there is.
            [png([60_000, 60_000], {}, [0]), /size is 60000x60000/],
            [png([1, 1], {}, [0, 1, 2]), /too few pixels/],
            [png([1, 1], {}, [0, 1, 2, 3, 4, 5, 6, 7, 8]), /cannot be read/],
            [png([1, 1], {}, [5, 1, 2, 3, 4]), /unknown filter/],
        ] as const) {
            assert.throws(
                () => decodePng(data),
                (error: Error) => {
                    assert.match(error.message, expected);
                    assert.match(error.message, /^The picture cannot be read: [^\n]+$/);

                    return true;
                },
            );
        }
    });
});
