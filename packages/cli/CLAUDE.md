# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

See also the [root CLAUDE.md](../../CLAUDE.md) for monorepo-wide commands and conventions.

## Commands

```bash
# Build standalone binary
bun run build       # bun build src/index.ts → dist/

# Run locally
bun packages/cli/src/index.ts build
```

## Architecture

CLI wrapper that proxies `build`/`dev`/`preview` to `astro` and adds project-level commands (`check`, `init`, `clean`, `migrate`).

### How it Works

1. Entry point (`src/index.ts`) parses commands
2. `build`/`dev`/`preview` shell out to `npx astro <command>` so the user's Astro config (typically built via `@nuasite/nua`) is used
3. `init`/`clean`/`migrate` rewrite the project's Astro config and `package.json`
4. `check` validates content and parses source without a build (`checkContent` from `@nuasite/cms-core` + `checkCode` here)

### Key Files

- `src/index.ts` — CLI entry point (shebang `#!/usr/bin/env bun`), command parsing and Astro invocation
- `src/check.ts` — `nua check`: finds the Astro root(s), runs the checks, prints the report. `parseCheckArgs` is the exported pure argv parser (`index.ts` cannot be imported by a test — top-level await plus `process.exit`)
- `src/check-code.ts` — Walks the project's source files (or the `--files` subset), runs `.astro`/`.ts`/`.tsx` through `cms-core`'s `checkScriptSource` with Bun's compiler and parser as its ports, and stylesheets through Tailwind's CSS parser (syntax errors only). `cms-core/src/check-source.ts` holds the compile, parse and source-map step and stays free of Bun, `node:*` and the filesystem: the `workerd` entry exports it
- `src/live-schema.ts` — Imports the project's `content.config.ts` behind an `astro:content` stub and hands `cms-core` real schemas through its port
- `src/init.ts` / `src/clean.ts` / `src/migrate.ts` — Project transformation commands

### Your site in Nua Site (`src/site/`)

`login`, `logout`, `create`, `link`, `push`, `draft` and `publish` talk to Nua Site over the same `/mcp` endpoint and tools
a coding agent uses, and to the push link one of those tools returns. `commands.ts` holds the commands and their output,
`sign-in.ts` OAuth and the stored sign-in, `nua-api.ts` the tools, `push.ts` the push, `files.ts` what of the folder
goes, `ignore-rules.ts` what `.gitignore` keeps out. Rules to keep:

- When it is not clear whether a file may go, or whose version should win, the push stops and names the file. Nothing
  changed or deleted in Nua Site comes back or is lost without a word.
- In a repository git decides what is ignored (`git ls-files`). `gitignore.ts` is only for a folder outside one or a
  computer without git, and for what a site says about a repository inside it; it is a port of git's own matcher, and a
  test compares it with the real git.
- Nothing publishes. `publish` prints a link a person confirms.
- The token goes only to the host it was made for: `nua.json` may come from a stranger, so a host it names never gets
  `NUA_TOKEN`. No redirect is followed. The push link is a secret too: never in a message, never in the site's folder.
- `--json` prints exactly one object to standard output. Everything else goes to standard error. A failure is a
  `SiteError` with a code, an exit code and what to do next.
- `preview` stays `astro preview`; the draft's address is `nua draft`.
- Tests run the real CLI against `test/site/fake-nua-site.ts` on 127.0.0.1, never against a real host. The file rules are
  tested on a folder in memory, because some sandboxes refuse to create names like `.env` and `.git`.

### CLI Arguments

- `build` — Proxies to `astro build`
- `dev` — Proxies to `astro dev`
- `preview` — Proxies to `astro preview`
- `check` — `--json`, `--strict`, `--content-only`, `--no-live`, `--fail-on <file,...>`, `--files <file,...>`
- `init` / `clean` / `migrate` — Project transformations
- `help` — Shows usage

### Live schema rules

With the project's real schemas in hand, `checkContent` also reports `entry/schema-rejected` (what the build would
reject — refinements, unions, `.min()`, everything the AST rules stay silent on), `cms/empty-write` (the writes
the CMS editor would make when creating an entry or clicking "+ Add" in a repeater), and the two drift rules in
`cms-core`'s `check-shape.ts` (`cms/required-drift`, `cms/field-degraded` — where the parser's picture of a field
and the schema's disagree). It also stops reporting `entry/missing-required` for a collection whose real schema it
has: `required` there is only the parser's default, and the schema answers the question properly.

Getting them costs an import of the project's config, so three rules govern when they run:

- **Never under `--content-only`** — that flag means "do not look at code", and this executes the project's config.
  `--no-live` opts out without giving up the source parse.
- **Only for a single root.** `Bun.plugin` cannot be undone, so the `astro:content` stub is process-global and
  re-exports one project's `z`; a second project would be validated against the first project's zod. `astroRoots()`
  returning more than one root skips the live rules.
- **A skip is always reported** — one line in human output, the `liveSchemas` field in `--json` (`"ran"` or the
  reason). Never print a stray line in JSON mode; a consumer parses that output.

What they cannot see: the stub reproduces `reference()`'s shape but not the lookup that follows it, and `image()`
accepts anything, so a dangling reference and a missing image are invisible to the live schema.
`entry/dangling-reference` and `entry/missing-asset` in `cms-core` cover those, and must keep doing so.

Both rules attach a `hint` — the remedy, kept out of `message` because it is a proposal rather than something the
checker observed. It is decided by looking up the issue's path in the record that was actually parsed, not by reading
zod's issue code: a missing key and a rejected `''` both arrive as `invalid_type`, and they have opposite remedies.
Getting that backwards is worse than no hint at all, so a new hint needs a test pinning which case it lands on.

## Key Entry Point

`src/index.ts` is both the library export and the CLI binary entry (`bin.nua` in package.json).
