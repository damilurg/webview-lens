// The result of an audit for a CI system: JUnit XML, which GitLab, Jenkins, CircleCI, Azure and the
// reporters for GitHub Actions read. The format has no specification; this is the part they share.
// Pure: a result in, a text out.
//
// Internal: the audits use it, and nothing here knows what was checked.

export type CaseStatus = 'pass' | 'warn' | 'fail' | 'n/a';

export interface CheckCase {
    /** What was checked: a field, a page. */
    readonly of: string;
    readonly name: string;
    readonly status: CaseStatus;
    readonly detail: string;
    /** Files next to the report that show it. */
    readonly files?: readonly string[];
}

export interface CheckRun {
    /** `keyboard-overlay-checkout-iphone-16-pro` */
    readonly name: string;
    /** What it ran on and with. */
    readonly properties: Readonly<Record<string, string>>;
    readonly cases: readonly CheckCase[];
    /** Nothing was checked, and why. */
    readonly error?: string;
    readonly startedAt: Date;
    readonly seconds: number;
}

/** What XML 1.0 lets a document hold; half a surrogate pair is left out as well. */
const isXmlChar = (char: string): boolean => {
    const code = char.codePointAt(0) ?? 0;

    if (code < 0x20) return code === 0x9 || code === 0xa || code === 0xd;

    return code < 0xd800 || (code > 0xdfff && code !== 0xfffe && code !== 0xffff);
};

const xmlText = (text: string): string =>
    [...text]
        .filter(isXmlChar)
        .join('')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');

const attributes = (of: Readonly<Record<string, string | number>>): string =>
    Object.entries(of)
        .map(([name, value]) => ` ${name}="${xmlText(String(value))}"`)
        .join('');

const withFiles = ({ detail, files = [] }: Pick<CheckCase, 'detail' | 'files'>): string =>
    [detail, ...files].join('\n');

/** What stands in a test case. A warning is no failure there, so its text is kept as output. */
const outcomeOf = (check: CheckCase): string | undefined => {
    const { status, detail } = check;

    if (status === 'fail') {
        return `<failure${attributes({ message: detail })}>${xmlText(withFiles(check))}</failure>`;
    }
    if (status === 'n/a') return `<skipped${attributes({ message: detail })}/>`;
    if (status === 'warn') return `<system-out>${xmlText(`Look at it: ${detail}`)}</system-out>`;

    return undefined;
};

const testCase = (of: string, name: string, outcome: string | undefined): string => {
    const start = `    <testcase${attributes({ classname: of, name })}`;

    return outcome === undefined ? `${start}/>` : `${start}>${outcome}</testcase>`;
};

export const junitXml = ({
    name,
    properties,
    cases,
    error,
    startedAt,
    seconds,
}: CheckRun): string => {
    const count = (status: CaseStatus) => cases.filter((check) => check.status === status).length;
    const totals = {
        tests: cases.length + (error === undefined ? 0 : 1),
        failures: count('fail'),
        errors: error === undefined ? 0 : 1,
        skipped: count('n/a'),
        time: seconds.toFixed(3),
    };

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<testsuites${attributes({ name: 'webview-lens audit', ...totals })}>`,
        `  <testsuite${attributes({ name, ...totals, timestamp: startedAt.toISOString().slice(0, 19) })}>`,
        '    <properties>',
        ...Object.entries(properties).map(
            ([key, value]) => `      <property${attributes({ name: key, value })}/>`,
        ),
        '    </properties>',
        ...cases.map((check) => testCase(check.of, check.name, outcomeOf(check))),
        ...(error === undefined
            ? []
            : [
                  testCase(
                      name,
                      'the audit itself',
                      `<error${attributes({ message: error })}>${xmlText(error)}</error>`,
                  ),
              ]),
        '  </testsuite>',
        '</testsuites>',
        '',
    ].join('\n');
};
