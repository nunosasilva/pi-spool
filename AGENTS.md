# AGENTS.md

Guidance for agents working in this repository. Read the relevant module section of `CONTRACT.md` before touching code.

## What this is

`pi-spool` is a Pi extension that replaces the built-in `bash` tool with a SQLite-backed
`spool-execute` tool plus `spool-query`, `spool-investigate`, `spool-list`, and `spool-delete`. Full command output is
stored line-by-line in SQLite; the main session only sees a compact stub with a call ID. Details can
be retrieved later either deterministically (grep-like filters, line ranges) or through an ephemeral
LLM call sent with the `x-session-ephemeral: 1` HTTP header, using the configured ephemeral model
(the active model by default) in a separate clean bounded context.

## Layout

| File | Role |
|---|---|
| `types.ts` | Shared TypeScript interfaces (source of truth for module boundaries) |
| `CONTRACT.md` | Normative module API contracts, invariants, and protocols (specification, not a changelog) |
| `config.ts` | Config loading (`PI_SPOOL_*` env > project `.pi/pi-spool.json` > global `pi-spool.json` > defaults) |
| `db.ts` | SQLite schema, queries, and read-only storage diagnostics (`node:sqlite`) |
| `doctor.ts` | Storage failure auto-diagnosis, recent-error snapshot, and `/spool doctor` formatting |
| `runner.ts` | Command spawning, streaming line capture, timeouts, ID generation |
| `query.ts` | Deterministic line selection + single-turn ephemeral LLM query |
| `investigate.ts` | Bounded multi-turn ephemeral LLM with read-only `read_lines` over stored lines |
| `safe-regex.ts` | Hybrid native-RegExp screen + linear-time Thompson NFA fallback |
| `shared.ts` | Shared pure helpers: storage-error classifier, degradation flags/notes, metadata clipping, forced ephemeral header |
| `index.ts` | Extension entry: tool registration, session-start tool swap, `/spool` command |
| `test/` | `node --test` suite (jiti loads TS from newest Pi release, see below) |

## How to run things

```sh
npm test
```

Tests load TypeScript via **jiti** from `~/.pi/agent/install/releases/*/node_modules/jiti`
(or set `PI_JITI_PATH`). No build step, no external test framework.

`npm test` runs the unit tests and then the strict typecheck as a **non-gating** check: typecheck
failures are printed loudly but `npm test` exits with the unit-test result only. Run it standalone
with `npm run typecheck` (or tests only with `npm run test:unit`).

The typecheck resolves peer type declarations from the newest installed Pi release (override with
`PI_SPOOL_RELEASE_NODE_MODULES`), uses local/`PI_SPOOL_TSC` TypeScript when available, and
otherwise falls back to `npx --yes --package typescript@5.8.3 tsc`.

Tests must never touch the developer's real `~/.pi/agent` DB or run commands with real side effects
outside temp dirs. Point `PI_SPOOL_DB_PATH` at a temp file in tests.

## Conventions

- No build step. No TypeScript compile for tests; `npm test` runs the typecheck non-gating after tests.
- ESM, tabs for indentation, double quotes (matching the local Pi extension style).
- Do not weaken `spool-delete` guardrails (`confirm: true`, current-session protection).
- Ephemeral LLM calls must always carry `config.ephemeralHeader` (`x-session-ephemeral: 1`).
- Storage diagnostics must never throw or mask the original SQLite error; on `dbError`, tell the model to STOP and not blindly re-run side-effecting commands.

## CONTRACT.md maintenance

- `CONTRACT.md` is a timeless specification, not a changelog or review log. Describe current behavior
  in the present tense: public exports/signatures, invariants, limits, error/protocol strings, and
  cross-module contracts.
- Never append history (`now`, `previously`, `fixed`, `added`, `verified`, `measured`, review notes)
  or superseded behavior. Replace outdated statements instead; rationale belongs in commit messages,
  PRs, or short code comments.
- Update the affected module section in the same commit as any behavior, signature, limit, or
  protocol-string change.
- Keep sections scannable: bullets/tables and short paragraphs; split a module into subsections once
  it grows beyond roughly a screen. Do not duplicate README usage examples or step-by-step internal
  implementation walkthroughs.
- One fact per bullet, and no line over 1000 chars (a test enforces this). A dense paragraph passes
  the export-coverage and history guards while making the spec unreadable, so width is checked
  separately; split long bullets into sub-bullets rather than lowering the cap.
- Every exported symbol needs a contract entry. Before committing, run `npm test` (which also checks
  required CONTRACT.md invariants) and verify the diff adds no changelog-style narrative.
