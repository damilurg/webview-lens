// The numbers of `npm run coverage` (scripts/coverage.ts), out of an LCOV report written by hand.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parseBranches, SECURITY_FILES, summarize, tooFew } from '../scripts/coverage.ts';

const REPORT = [
    'TN:',
    `SF:src${path.sep}core${path.sep}scope.ts`,
    'BRDA:1,0,0,3',
    'BRDA:2,1,0,1',
    'end_of_record',
    `SF:${path.resolve('src/rum/guard.ts')}`,
    'BRDA:5,0,0,1',
    'BRDA:9,1,0,0',
    'BRDA:9,2,0,-',
    'end_of_record',
    'SF:src/cli/help.ts',
    'end_of_record',
].join('\r\n');

describe('npm run coverage', () => {
    it('counts the branches of each file, taken or not', () => {
        assert.deepEqual(parseBranches(REPORT), [
            { file: 'src/core/scope.ts', taken: 2, total: 2, missed: [] },
            { file: 'src/rum/guard.ts', taken: 1, total: 3, missed: [9, 9] },
            { file: 'src/cli/help.ts', taken: 0, total: 0, missed: [] },
        ]);
    });

    it('names what is not taken in the security policies, and rounds down', () => {
        assert.deepEqual(summarize(parseBranches(REPORT)), [
            'all of src: 60.00 % of branches (3 of 5), goal 85 %',
            'core (core, application, shared): 100.00 % of branches (2 of 2), goal 95 %',
            'security policies: 33.33 % of branches (1 of 3), goal 100 %',
            'Not taken in the security policies:',
            '  src/rum/guard.ts: 9',
        ]);

        const nearly = [{ file: 'src/core/scope.ts', taken: 99_999, total: 100_000, missed: [1] }];

        assert.match(summarize(nearly)[0] ?? '', /: 99\.99 %/);
    });

    it('nothing measured is not a hundred per cent', () => {
        assert.deepEqual(summarize([]), [
            'all of src: not measured',
            'core (core, application, shared): not measured',
            'security policies: not measured',
        ]);
    });

    it('--least: fails below the share of each part, not at it, and when nothing was measured', () => {
        const at = (core: number, security: number) => [
            { file: 'src/core/scope.ts', taken: core, total: 100, missed: [] },
            { file: 'src/rum/guard.ts', taken: security, total: 100, missed: [] },
        ];

        assert.deepEqual(tooFew(at(95, 94)), []);
        assert.deepEqual(
            tooFew(at(94, 93)).map((line) => line.split(':')[0]),
            ['core (core, application, shared)', 'security policies'],
        );
        assert.match(tooFew(at(60, 100))[0] ?? '', /^all of src: below 85 %/);
        assert.equal(tooFew([]).length, 3);
    });

    it('every file on the list of security policies exists', () => {
        for (const file of SECURITY_FILES) assert.ok(fs.existsSync(file), file);
    });
});
