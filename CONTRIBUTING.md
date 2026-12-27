# Contributing

## Setup

```bash
nvm use            # Node.js 26 (.nvmrc); 22.18+ works for development
npm ci
npm run verify     # format, types, README ↔ examples sync, tests
npm run bench      # hot-path benchmarks with budgets
npm run coverage   # which branches of src the tests take, next to the goals for 1.0
```

`npm run coverage` fails only with a failed test, not below a goal; CI adds `-- --least`, which also fails below 85 % of
all branches, 95 % of the core or 94 % of the security policies. A branch that is taken is not yet checked: for a
rule about who may connect, where a device may go, limits or redaction, break the code on purpose and see a test fail.

Read [ARCHITECTURE.md](ARCHITECTURE.md) first: the rules there (pure core, factories with handles,
dependencies as parameters, early return, zero runtime dependencies) are checked in review and partly
by tests.

Node code and browser code are type-checked separately (see "Module map" in ARCHITECTURE.md): tests
of `src/rum/index.ts` and `src/viewport` go in `test/web/`, everything else in `test/`.

## Branches and releases

- Work on a branch from **`dev`**, open a pull request into `dev`. `main` only receives reviewed
  merges from `dev`.
- Every pull request: `npm run verify` green, tests for the change, a line in `CHANGELOG.md` under
  `[Unreleased]`, docs updated in English and Russian (`docs/` and `docs/ru/`).
- Code shown in the docs lives in `examples/` and is copied into Markdown by `npm run examples:sync`
  (CI fails when they drift).
- A release: bump `version` in `package.json` (and the `webview-lens` version in both example apps, a
  test reminds), move `[Unreleased]` to the new version in the changelog, merge into `main`, push the
  tag `vX.Y.Z`. CI publishes to npm (with provenance) and
  GitHub Packages and creates the GitHub Release with the list of dependencies (CycloneDX SBOM).

## Device changes

Protocol and device behaviour is verified on real phones before release. Capture what the device sends
(`--log-file run.jsonl`), turn it into a test, then fix. Say in the pull request which device and OS
version you checked.

`npm run verify` checks the WebKit of `emulate` and `audit` with a stand-in and needs no browser. CI runs the same tests
on the real one, on Linux, macOS and Windows (the `webkit` jobs). On your computer:

```bash
npm install --no-save --save-dev playwright && npx playwright install webkit
WEBVIEW_LENS_REAL_WEBKIT=1 node --test test/webkit-lab.test.ts test/webkit-origin.test.ts test/webkit-keyboard.test.ts test/webkit-screen.test.ts test/webkit-setup.test.ts
```

`--no-save` keeps `package.json` as it is. `--save-dev` is needed next to it: Playwright is an optional peer here, and
without the flag npm 11 and 12 answer "up to date" and install nothing.

## Debugging webview-lens itself

```bash
npx webview-lens devtools --verbose              # every adb call, forward, socket, proxy decision
npx webview-lens dev … --log-file run.jsonl      # the same as JSON Lines, attach it to an issue
```
