import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    isSecretLabel,
    isSecretName,
    REDACTED,
    redactMarkup,
    redactSecrets,
    withoutSecrets,
} from '../src/node/redact.ts';

// Synthetic secrets: each carries SYNTH so a leak is easy to spot. None of them is real.
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU5USDExIn0.c2lnU1lOVEgxMQ';

/** Lines as `attachTelemetry` formats them, each with a secret in another place. */
const LEAKY = [
    '[console.log] fetch https://api.example.test/v1/me?access_token=SYNTH1&page=2',
    '[network] 401 GET https://user:SYNTH2@api.example.test/x#id_token=SYNTH3',
    '[console.log] {Authorization: Bearer SYNTH4, accept: json}',
    '[console.log] headers {"authorization":"Basic U1lOVEg1Cg=="}',
    '[console.log] cookie sid=SYNTH6; theme=dark',
    '[console.log] document.cookie = "csrftoken=SYNTH7"',
    '[console.warn] Set-Cookie: session=SYNTH8; Path=/; HttpOnly',
    '[console.log] login ok {token: SYNTH9, user: anna}',
    '[console.log] {"refresh_token":"SYNTH10","expires_in":3600}',
    `[console.log] got ${JWT}`,
    '[console.log] X-Api-Key: SYNTH12',
    '[network] FAIL POST /login?password=SYNTH13 (net::ERR_FAILED)',
    '[exception] TypeError: boom\n    at f (https://app.example.test/app.js?v=SYNTH14:1:2)',
    '[console.log] sending bearer SYNTH15 to the API',
    '[console.log] {"password":"two words SYNTH16"}',
    "[console.log] {'sessionId': 'SYNTH17'}",
    '[console.log] connect.sid=SYNTH18',
    '[network] 500 GET wss://socket.example.test/live?ticket=SYNTH19',
    '[console.error] PHPSESSID: SYNTH20',
];

describe('redactSecrets: what reaches a coding agent', () => {
    it('no synthetic secret survives, in any of the places a page puts one', () => {
        for (const line of LEAKY) {
            const clean = redactSecrets(line);

            assert.doesNotMatch(clean, /SYNTH|U1lOVEg|eyJ/, `${line}\n→ ${clean}`);
        }
    });

    it('keeps what the agent needs: the address without the query, the other fields, the level', () => {
        assert.equal(
            redactSecrets(LEAKY[0] ?? ''),
            '[console.log] fetch https://api.example.test/v1/me',
        );
        assert.equal(redactSecrets(LEAKY[1] ?? ''), '[network] 401 GET https://api.example.test/x');
        assert.equal(
            redactSecrets(LEAKY[2] ?? ''),
            `[console.log] {Authorization: ${REDACTED}, accept: json}`,
        );
        assert.equal(
            redactSecrets(LEAKY[7] ?? ''),
            `[console.log] login ok {token: ${REDACTED}, user: anna}`,
        );
        assert.equal(
            redactSecrets(LEAKY[8] ?? ''),
            `[console.log] {"refresh_token":${REDACTED},"expires_in":3600}`,
        );
        assert.equal(
            redactSecrets(LEAKY[11] ?? ''),
            `[network] FAIL POST /login?password=${REDACTED} (net::ERR_FAILED)`,
        );
    });

    it('ordinary lines stay as they are', () => {
        for (const line of [
            '[console.log] rendered 3 items in 12 ms (/src/app.ts:10:5)',
            '[exception] Error: Invalid input: name (/src/form.ts:4:1)',
            '[console.log] basic setup done',
            '[console.log] {inside: 3, author: Anna}',
            '[network] 404 GET https://cdn.example.test/logo.svg',
            '[console.info] http://localhost:5173 is ready',
            '',
        ]) {
            assert.equal(redactSecrets(line), line);
        }
    });

    it('is stable: redacting twice changes nothing more', () => {
        for (const line of LEAKY) {
            const once = redactSecrets(line);

            assert.equal(redactSecrets(once), once);
        }
    });
});

describe('redactMarkup: text and attributes of a page (read_dom)', () => {
    it('cuts all that redactSecrets cuts', () => {
        for (const line of LEAKY) {
            assert.doesNotMatch(redactMarkup(line), /SYNTH|U1lOVEg|eyJ/, line);
        }
    });

    it('also cuts queries of relative addresses and values that look like keys, without a name', () => {
        assert.equal(redactMarkup('open /in?ticket=SYNTH now'), `open /in?${REDACTED} now`);
        assert.equal(redactMarkup('/in#code=SYNTH'), `/in#${REDACTED}`);
        for (const key of [
            'sk_live_SYNTH51Hx9aB2cD3eF4g',
            '9f86d081884c7d659a2feaa0c55ad015',
            '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
            'U1lOVEg/YWJj+GVmZ2hpamtsbW5vcHFyc3R1dnd4eXo9MTIzNA==',
            '/9j/4AAQSkZJRgABAQEASABIAAD+2wBDAAMCAgICAgM=',
        ]) {
            assert.equal(redactMarkup(`key ${key}.`), `key ${REDACTED}.`);
        }
    });

    it('ordinary text, ids and paths stay as they are', () => {
        for (const text of [
            'Your order 1024 is ready, pay by 18:30?',
            'checkout-delivery-address-form',
            'internationalization',
            '/static/images/catalog/summer/shoes.png',
            '/static/images/2026/12/catalog/Summer/shoes.png',
            'width=device-width, initial-scale=1',
            '+996 700 000 000',
        ]) {
            assert.equal(redactMarkup(text), text);
        }
    });
});

describe('isSecretLabel', () => {
    it('finds a short secret name as a part of a name in markup, not inside a word', () => {
        for (const name of ['data-otp', 'app-auth', 'user_pwd', 'data-csrf', 'token']) {
            assert.equal(isSecretLabel(name), true, name);
        }
        for (const name of ['data-author', 'sidebar', 'data-inside', 'compass-rose', 'title']) {
            assert.equal(isSecretLabel(name), false, name);
        }
    });
});

describe('isSecretName', () => {
    it('knows names of tokens, passwords, keys, sessions and cookies in any spelling', () => {
        for (const name of [
            'token',
            'access_token',
            'accessToken',
            'X-Auth-Token',
            'client_secret',
            'password',
            'passwd',
            'pwd',
            'api_key',
            'x-api-key',
            'Authorization',
            'cookie',
            'connect.sid',
            'PHPSESSID',
            'sessionId',
            'jwt',
            'auth',
            'signature',
            'csrf',
        ]) {
            assert.equal(isSecretName(name), true, name);
        }
    });

    it('leaves ordinary names alone', () => {
        for (const name of ['user', 'author', 'inside', 'page', 'expires_in', 'status', 'key']) {
            assert.equal(isSecretName(name), false, name);
        }
    });
});

describe('withoutSecrets', () => {
    it('cuts the query, the fragment and credentials of a page address', () => {
        assert.equal(
            withoutSecrets('https://user:pw@stand.example.test/a?token=s3cret#id_token=x'),
            'https://stand.example.test/a',
        );
        assert.equal(withoutSecrets('/relative?token=s3cret'), '/relative');
    });
});
