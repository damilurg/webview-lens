import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    acceptWebSocketKey,
    buildWebSocketAcceptResponse,
    createWsFrameAssembler,
    decodeWsFrames,
    encodeCloseFrame,
    encodeWsFrame,
    WS_OPCODE_BINARY,
    WS_OPCODE_CLOSE,
    WS_OPCODE_CONTINUATION,
    WS_OPCODE_PING,
    WS_OPCODE_PONG,
    WS_OPCODE_TEXT,
} from '../src/node/ws-server.ts';

const maskPayload = (payload: Buffer, mask: Buffer): Buffer => {
    const out = Buffer.alloc(payload.length);

    for (let i = 0; i < payload.length; i += 1) {
        out[i] = payload[i]! ^ mask[i % 4]!;
    }

    return out;
};

const buildMaskedClientFrame = (text: string, opcode = 0x1): Buffer => {
    const raw = Buffer.from(text, 'utf8');
    const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
    const masked = maskPayload(raw, mask);

    if (raw.length < 126) {
        return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | raw.length]), mask, masked]);
    }
    const header = Buffer.alloc(4);

    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(raw.length, 2);

    return Buffer.concat([header, mask, masked]);
};

describe('RFC 6455 WebSocket framing', () => {
    it('computes the standard RFC 6455 Sec-WebSocket-Accept key', () => {
        // Official RFC 6455 Section 4.2.2 test vector.
        assert.equal(
            acceptWebSocketKey('dGhlIHNhbXBsZSBub25jZQ=='),
            's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
        );
        assert.match(
            buildWebSocketAcceptResponse('dGhlIHNhbXBsZSBub25jZQ=='),
            /^HTTP\/1\.1 101 Switching Protocols\r\n[\s\S]*Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n\r\n$/,
        );
    });

    it('round-trips small and medium (>126 bytes) unmasked frames and decodes masked browser frames across TCP splits', () => {
        const small = encodeWsFrame('hello');
        const mediumText = 'x'.repeat(500);
        const medium = encodeWsFrame(mediumText);
        const masked = buildMaskedClientFrame('{"id":1,"method":"Runtime.enable"}');
        const stream = Buffer.concat([small, medium, masked]);

        // Split mid-frame to verify remainder handling.
        const splitPoint = small.length + 100;
        const first = decodeWsFrames(stream.subarray(0, splitPoint));

        assert.equal(first.frames.length, 1);
        assert.equal(first.frames[0]?.payload.toString('utf8'), 'hello');

        const second = decodeWsFrames(
            Buffer.concat([first.remainder, stream.subarray(splitPoint)]),
        );

        assert.equal(second.frames.length, 2);
        assert.equal(second.remainder.length, 0);
        assert.equal(second.frames[0]?.payload.toString('utf8'), mediumText);
        assert.equal(
            second.frames[1]?.payload.toString('utf8'),
            '{"id":1,"method":"Runtime.enable"}',
        );
    });
});

describe('WebSocket frames at the borders of their three lengths', () => {
    it('the kinds of frames have the numbers of the standard (§5.2), and one may be empty', () => {
        const kinds = [
            [WS_OPCODE_CONTINUATION, 0x80],
            [WS_OPCODE_TEXT, 0x81],
            [WS_OPCODE_BINARY, 0x82],
            [WS_OPCODE_CLOSE, 0x88],
            [WS_OPCODE_PING, 0x89],
            [WS_OPCODE_PONG, 0x8a],
        ] as const;

        for (const [opcode, first] of kinds) {
            assert.deepEqual([...encodeWsFrame('', opcode)], [first, 0]);
            assert.deepEqual(decodeWsFrames(Buffer.from([first, 0])).frames, [
                { fin: true, opcode, payload: Buffer.alloc(0) },
            ]);
        }
    });

    for (const [size, header] of [
        [125, 2],
        [126, 4],
        [0xffff, 4],
        [0x10000, 10],
    ] as const) {
        it(`${size} bytes: a header of ${header}, and the same bytes back`, () => {
            const payload = Buffer.alloc(size, 0x61);
            const encoded = encodeWsFrame(payload, WS_OPCODE_BINARY);

            assert.equal(encoded.length, header + size);
            assert.equal(encoded[0], 0x82, 'a whole frame (FIN) of its kind');

            // Another frame after it: a length that is off by one shows there.
            const { frames, remainder } = decodeWsFrames(
                Buffer.concat([encoded, encodeWsFrame('next')]),
            );

            assert.equal(remainder.length, 0);
            assert.deepEqual(
                frames.map(({ fin, opcode }) => [fin, opcode]),
                [
                    [true, WS_OPCODE_BINARY],
                    [true, WS_OPCODE_TEXT],
                ],
            );
            assert.ok(frames[0]?.payload.equals(payload));
            assert.equal(frames[1]?.payload.toString(), 'next');
        });

        it(`${size} bytes: cut anywhere in its header, it waits for the rest`, () => {
            const encoded = encodeWsFrame(Buffer.alloc(size), WS_OPCODE_BINARY);

            for (let length = 0; length <= header; length += 1) {
                const { frames, remainder } = decodeWsFrames(encoded.subarray(0, length));

                assert.equal(frames.length, 0, `${length}`);
                assert.equal(remainder.length, length);
            }
        });
    }
});

describe('WebSocket messages in parts: how much is kept in memory', () => {
    const part = (size: number, opcode: number, fin = false) => ({
        fin,
        opcode,
        payload: Buffer.alloc(size, 0x61),
    });

    it('parts together over the limit are refused, however small each of them is', () => {
        const assembler = createWsFrameAssembler({ maxMessageBytes: 30 });

        assert.equal(assembler.push(part(10, WS_OPCODE_TEXT)), null);
        assert.equal(assembler.push(part(10, WS_OPCODE_CONTINUATION)), null);
        assert.equal(assembler.push(part(10, WS_OPCODE_CONTINUATION)), null);
        assert.throws(() => assembler.push(part(1, WS_OPCODE_CONTINUATION)), /too large \(1009\)/);
        // What was kept is forgotten with it: the message does not go on.
        assert.throws(
            () => assembler.push(part(1, WS_OPCODE_CONTINUATION, true)),
            /Unexpected continuation/,
        );
    });

    it('a message of exactly the limit passes, whole and in parts, one after another', () => {
        const assembler = createWsFrameAssembler({ maxMessageBytes: 30 });

        for (let i = 0; i < 3; i += 1) {
            assert.equal(assembler.push(part(30, WS_OPCODE_TEXT, true))?.payload.length, 30);
            assert.equal(assembler.push(part(10, WS_OPCODE_BINARY)), null);

            const message = assembler.push(part(20, WS_OPCODE_CONTINUATION, true));

            assert.deepEqual([message?.opcode, message?.payload.length], [WS_OPCODE_BINARY, 30]);
        }
        assert.throws(() => assembler.push(part(31, WS_OPCODE_TEXT, true)), /too large \(1009\)/);
    });

    it('without a limit of its own it is 16 MiB', () => {
        const limit = 16 * 1024 * 1024;

        assert.ok(createWsFrameAssembler().push(part(limit, WS_OPCODE_TEXT, true)));
        assert.throws(() => createWsFrameAssembler().push(part(limit + 1, WS_OPCODE_TEXT, true)));
    });

    it('a part without a beginning, and a new message inside another, are errors (§5.4)', () => {
        const assembler = createWsFrameAssembler();

        assert.throws(
            () => assembler.push(part(1, WS_OPCODE_CONTINUATION, true)),
            /Unexpected continuation/,
        );
        assembler.push(part(1, WS_OPCODE_TEXT));
        assert.throws(
            () => assembler.push(part(1, WS_OPCODE_TEXT, true)),
            /before previous message/,
        );
    });

    it('a control frame of 125 bytes passes in between and is not a part of the message', () => {
        const assembler = createWsFrameAssembler({ maxMessageBytes: 2 });

        for (const opcode of [WS_OPCODE_CLOSE, WS_OPCODE_PING, WS_OPCODE_PONG]) {
            assembler.push(part(1, WS_OPCODE_TEXT));
            assert.equal(assembler.push(part(125, opcode, true))?.opcode, opcode);
            assert.equal(assembler.push(part(1, WS_OPCODE_CONTINUATION, true))?.payload.length, 2);
        }
    });

    it('the reason of a Close is cut to what a control frame holds', () => {
        const [frame] = decodeWsFrames(encodeCloseFrame(1009, 'x'.repeat(200))).frames;

        assert.equal(frame?.opcode, WS_OPCODE_CLOSE);
        assert.equal(frame?.payload.length, 125);
        assert.equal(frame?.payload.readUInt16BE(0), 1009);
    });
});
