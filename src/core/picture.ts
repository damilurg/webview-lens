// What is different between two pictures of a page, told from their pixels, and what is drawn into a
// picture for the person who looks at it later. Pure: pixels in, pixels out.
//
// Internal: the audits use it. How a picture is stored is in src/node/png.ts.

/** Four bytes a pixel, row by row: red, green, blue, opacity. */
export interface Picture {
    readonly width: number;
    readonly height: number;
    readonly pixels: Uint8Array;
}

export interface PictureDifference {
    /** How many pixels differ. All of the larger picture when the sizes do. */
    readonly pixels: number;
    /** Their part of the picture, from 0 to 1. */
    readonly share: number;
    /** The smallest box around them. `null`: nothing differs, or the sizes do. */
    readonly area: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
    } | null;
}

/**
 * Steps of 255 in one color. The same engine on the same system draws the same bytes, so this is not
 * for noise that was seen: it leaves out what nobody would see either. #eee and #ddd are 17 apart.
 */
const TOLERANCE = 8;

const isSamePixel = (a: Uint8Array, b: Uint8Array, at: number): boolean => {
    for (let index = at; index < at + 4; index += 1) {
        if (Math.abs((a[index] ?? 0) - (b[index] ?? 0)) > TOLERANCE) return false;
    }

    return true;
};

const hasSameSize = (a: Picture, b: Picture): boolean =>
    a.width === b.width && a.height === b.height;

export const comparePictures = (before: Picture, after: Picture): PictureDifference => {
    if (!hasSameSize(before, after)) {
        const pixels = Math.max(before.width * before.height, after.width * after.height);

        return { pixels, share: 1, area: null };
    }

    const { width, height } = after;
    let pixels = 0;
    let [left, top, right, bottom] = [width, height, -1, -1];

    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            if (isSamePixel(before.pixels, after.pixels, (y * width + x) * 4)) continue;
            pixels += 1;
            left = Math.min(left, x);
            right = Math.max(right, x);
            top = Math.min(top, y);
            bottom = y;
        }
    }

    return {
        pixels,
        share: pixels / (width * height),
        area:
            pixels === 0
                ? null
                : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 },
    };
};

/** The picture with `paint` applied to each pixel: its three colors, where it is, the new ones. */
const repaint = (
    { width, height, pixels }: Picture,
    paint: (at: number, y: number) => readonly [number, number, number] | undefined,
): Picture => {
    const painted = Uint8Array.from(pixels);

    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const at = (y * width + x) * 4;
            const colors = paint(at, y);

            if (colors) painted.set([...colors, 255], at);
        }
    }

    return { width, height, pixels: painted };
};

/**
 * The later picture, pale and grey, with what differs in red. `undefined` for pictures of two sizes:
 * there is no pixel to compare with which.
 */
export const drawDifference = (before: Picture, after: Picture): Picture | undefined => {
    if (!hasSameSize(before, after)) return undefined;

    return repaint(after, (at) => {
        if (!isSamePixel(before.pixels, after.pixels, at)) return [255, 0, 0];

        const [red = 0, green = 0, blue = 0] = after.pixels.subarray(at, at + 3);
        const pale = 190 + ((red + green + blue) / 3) * 0.25;

        return [pale, pale, pale];
    });
};

const SHADE = 0.6;

/**
 * Greys out everything from the row `top` down, with a line at its edge: the part of a page that lies
 * under a keyboard. What is there can still be made out.
 */
export const shadeBelow = (picture: Picture, top: number): Picture =>
    repaint(picture, (at, y) => {
        if (y < top) return undefined;
        if (y < top + 2) return [0, 0, 0];

        const [red = 0, green = 0, blue = 0] = picture.pixels.subarray(at, at + 3);
        const shaded = (color: number) => 110 * SHADE + color * (1 - SHADE);

        return [shaded(red), shaded(green), shaded(blue)];
    });
