# Working in this repository with a coding agent

Read [ARCHITECTURE.md](ARCHITECTURE.md) and [CONTRIBUTING.md](CONTRIBUTING.md) first. They hold the
rules; this file adds what an agent gets wrong without being told.

## Git

- Work in `dev`. `main` only receives merges from `dev`, made by the owner.
- One iteration is one commit that passes `npm run verify`. Messages follow the history:
  `feat(ios): …`, `fix(dev): …`, `docs: …`.
- No `Co-Authored-By` or other attribution lines in commits and pull requests.
- Never tag, publish or bump `version` without the owner's request: a `v*` tag publishes to npm.

## Code

- Zero runtime dependencies. A new dev dependency needs a reason in the pull request.
- Start with a failing test. Tests enforce many rules (no `else`, no casts, one JSON parser, one place
  that prints), so read the failure text before working around it.
- A new or changed regular expression in `src` needs cases in `test/regex.test.ts`.
- Docs change in English and Russian together, with a line under `[Unreleased]` in the changelog.

## Honesty about devices

- Say which phone and OS you checked. A test double is not a phone: write "covered by tests only".
- Unsupported is `n/a` or an error, never `0` or a pass.
- Never put cookies, tokens or full page URLs into logs, fixtures or reports.

## Stop and ask the owner

A public API or config change, a new network listener, anything that touches certificates or
credentials, a release, or a conflict with uncommitted work.
