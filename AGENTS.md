# UTP agent instructions

UTP (user testing platform) helps coding agents hand a person a structured
decision or review request, and hands the person's answer back to the agent
as structured data. These instructions apply to any agent working in this
repository: Claude Code, Codex, Antigravity, or another.

## Current phase

Phase 1 (the lifecycle on the shared service, the seven everyday request
kinds, the default policy, and the batch review page) and the phase 2 rich
review (side-by-side blind comparisons and native question dialogs) are
built and tested. A real blind ballot and a separate device-only handoff were
answered on the protected page. The three existing comparison workflows use
that page. All nine delivered kinds have renderer checks. Phase 1 stays open
on clarity. The original field sample had no ratings on 13 questions. Three
later working reviews received voluntary ratings. Two were clear and one
needed more, against the 80% target.
Phase 3 has started: the `revisit` card, which asks the person to keep,
amend, or reverse a logged decision whose basis has changed, is built and
tested. The retro, template versions, and the metrics report are not built.
The work record is the board of work items checked into this repository
(`chips.json` and `status.json`). Check it before starting work, because
this summary can fall behind it.

The code targets TypeScript on Node 20 or later. `docs/concept/` is the
specification and `docs/decisions/` records the person's answers.
[Review 0002](docs/decisions/0002-followup-review.answers.json) sets the
release scope and default policy.

## Build and test

Node 20 or later. `npm ci`, then `npm test`, which compiles to `dist/` and runs
every test. In a synced or backed-up folder, keep `node_modules` and build
output elsewhere: set `UTP_TOOLING_DIR` to a folder whose `node_modules` holds
`typescript` and `@types/node`, and `UTP_BUILD_DIR` to the build folder, for
both `node scripts/build.mjs` and `node scripts/test.mjs`.
If the shell uses an HTTP proxy, install the project's dependencies in the
tooling directory and keep `UTP_TOOLING_DIR` set when running the CLI.
Tests make their temporary folders through `test/support/tmp.ts`, which
removes them when each test process exits. Set `UTP_KEEP_TMP=1` to keep
them for debugging.

## Public repository

This repository is public. Never commit transcripts, chat excerpts, personal
details, hostnames, IP addresses, credentials, or private project internals.
Research evidence drawn from private sessions stays in `private/`, which is
git-ignored. Public documents describe patterns in general terms only.

## Design rules

- The command line is the backbone. Every feature must work from a plain
  terminal through files and the `utp` command. Desktop-app conveniences
  (in-app question dialogs, hosted pages, phone inboxes) are optional
  renderers over the same data, never a requirement.
- Platform adapters (Claude Code, Codex, Antigravity) stay thin: they teach
  an agent when to ask and how to call `utp`; they do not fork the format.
- UTP reviews itself. Design decisions for this project are written as UTP
  decision requests and answered through UTP once it can render them.
- Open every review with the decision it addresses, in plain language. Use
  `utp flush <review-id> --intent <file>` to save what the person asked,
  what you plan to do, and any scope changes with the review. Use
  `summary` for context when the reason for asking now is different. Explain
  what each choice changes. If the reviewer asks for clarification, explain
  the goal or choices and revise the same request before asking again.

## Conventions

- Conventional commit messages.
- Plain language in human-facing text: say what happened, what remains, and
  who acts next. Define a project term the first time a document uses it.
