# @nuasite/cli

`@nuasite/cli` is the cli tool that powers [Astro](https://astro.build/) projects updated by
[Nua Site](https://www.nuasite.com). It wraps `astro build`, `astro dev`, and
`astro preview` with the Nua defaults and adds project-level commands
(`check`, `init`, `clean`, `migrate`). It also puts a website from a folder on
your computer into Nua Site: see [Your site in Nua Site](#your-site-in-nua-site).

## Install

Add the package to your workspace (it is usually used as a dev dependency):

```bash
bun add -d @nuasite/cli
```

The package bundles Astro and expects `typescript@^5` to be available (peer
dependency).

## CLI usage

Once installed you get the `nua` binary:

```bash
# run directly
bunx nua build

# or wire it into package.json
{
  "scripts": {
    "build": "nua build"
  }
}
```

`nua build` proxies to `astro build` using your project's Astro config (which
should be set up via `@nuasite/nua`).

### `nua init`

Converts a standard Astro project to use the Nua toolchain:

```bash
nua init            # interactive — previews changes, asks for confirmation
nua init --dry-run  # show what would change without writing files
nua init --yes      # skip confirmation prompt
```

This rewrites your Astro config and `package.json` to adopt `@nuasite/nua`.
Specifically it:

- Replaces `astro/config` with `@nuasite/nua/config`
- Removes Nua-managed integration imports (`@astrojs/mdx`, `@astrojs/sitemap`,
  `@tailwindcss/vite`) and their calls from the config
- Cleans up empty config structures left behind
- Removes Nua-provided dependencies and adds `@nuasite/nua`
- Updates scripts (`astro build` → `nua build`, etc.)

After running, follow the printed next-steps: `bun install`, review the
config, and run `nua dev`.

### `nua check`

Validates the content collections without building the site:

```bash
nua check                 # exit 1 on errors
nua check --json          # machine-readable report
nua check --strict        # warnings fail too
nua check --content-only  # skip the source parse (and the live schema rules)
nua check --no-live       # skip the live schema rules only
nua check --fail-on src/styles/site.css,src/pages/index.astro
                          # report everything, fail only on errors in these files
nua check --files src/components/Header.astro
                          # parse only these source files; content is still checked in full
```

Run it anywhere in the project: with no `astro.config.*` in the current directory
it checks every `packages/*` that has one, so a monorepo root works too — which is
where `bun run build` typically builds something else entirely.

It reads `src/content.config.ts`, walks every collection's entries and reports
frontmatter that does not parse, values that do not match a declared field type
(`order: ""` where the schema wants a number), missing required fields, and
`reference()` values pointing at no entry.

It then parses the project's own `.astro`, `.ts` and `.tsx` — each `.astro` through
`@astrojs/compiler` and then the emitted TypeScript, which is the same two steps a
build takes before it renders anything. That catches the syntax error that kills a
build in `Building static entrypoints`, and reports it at its line in the `.astro`
source rather than in generated code. It is a syntax check, not a type check: a
wrong prop type still needs `astro check` or a build. The same two steps are exported from
`@nuasite/cms-core` as `checkScriptSource`, with the compiler and the script parser passed in, so a
host without Bun (a Worker, an editor) runs the same check.

Stylesheets under the project (not in `public/`, which is copied as it is) go through
Tailwind's CSS parser, because the build runs every stylesheet through it, Tailwind or
not. It refuses what a browser quietly repairs: a rule left without its closing `}`,
a stray `}`, an unterminated string, a declaration without its colon. Only those syntax
errors are reported. What only the whole project can settle, such as `@apply` of a
utility its theme defines, is left to the build. The parser is the site's own
`tailwindcss` when it has one installed, since its strictness changed between
versions, and the copy this CLI ships otherwise. Loading the site's copy runs the
project's installed code, so `--no-live` (and `--content-only`) keep to the bundled one.

`--fail-on` is for a commit: it still reports every problem, but fails only on errors
in the files it lists (comma-separated, relative to where the command runs), so a
change cannot add a broken file while an error it did not touch does not block it.
With `--strict`, warnings in the listed files fail too. A listed file the syntax pass
did not read (a `.js`, a file in `public/` or outside every Astro project, a missing
one) is named in the output rather than counted, so a gate on it does not read as a
pass; a content entry among them is still checked with its collection.

`--files` limits the source parse to the files it lists, in the same format. Parsing is
the slow part of the check on a large site, and a gate on a change only needs the files
the change touched. A listed file it did not parse (a mistyped path, one outside every Astro
project, a `.js`) is named in the output, and as `filesUnchecked` in `--json`. Give the same
list to `--fail-on` to fail only on errors in those files. A flag without a value is refused
(exit 2); `--files=` checks no source file.

Use it instead of a full build when you only need to know whether the content is
still valid: `astro build` validates the same things but costs the whole render
and stops at the first bad entry, while this reports every problem in one pass —
under a second on a 1500-entry site. A dangling reference is a warning, because
it builds green and then renders nothing.

#### Live schema rules

Unless you pass `--no-live` or `--content-only`, `check` also imports your
`src/content.config.ts` and validates against the **real** Zod schemas, using the
project's own `astro/zod`. That adds two things the static rules cannot give you:

- `entry/schema-rejected` — every entry the build would reject, including what a
  plain `z.string().min(3)`, a union, a coercion or a refinement says. This is the
  verdict `astro sync` gives, without the build.
- `cms/empty-write` — the writes the CMS editor is about to make, parsed before
  anyone makes them: creating a new entry in a collection, and clicking "+ Add" in
  a repeater. A required field the editor cannot fill is a schema that breaks the
  build the first time an editor touches it. Where the simulation cannot run,
  `cms/empty-write-unchecked` says so rather than passing silently. What is left
  after `newRepeaterItem` seeds the item is a required key the config does not
  declare, or one whose type has no blank the schema takes (a required enum).
- `cms/required-drift` and `cms/field-degraded` — the two places the editor's
  picture of a field and the build's picture come apart. The editor is built from
  what the config parser could read, so a field schema behind an import loses its
  `.optional()` (the editor then refuses to save it blank) and loses its type (the
  editor then renders a text input the schema will not accept). Both are proved by
  asking the schema, never by assuming the parser's silence means something.

Having the real schema also makes `entry/missing-required` stand down for that
collection: `required` is only what the parser could see, and `entry/schema-rejected`
knows what the build actually insists on.

These findings carry a `hint` — a `→` line under the finding in human output, a
`hint` field in `--json` — saying what to change. It is derived from the write
itself, not guessed from the error: a key the editor omits is fixed by
`.optional()` or `.default(…)` (and _not_ by `.nullable()`, which accepts `null`
but still wants the key), while a key the editor fills with a rejected value
cannot be, and gets the other remedy. A run of findings sharing one hint prints it
once.

Two limits are worth knowing:

- The `astro:content` stub used to import the config accepts the same shapes
  `reference()` does, but not the lookup that follows it, and `image()` accepts
  anything — a build resolves those, an import cannot. So the live schema never
  reports a dangling reference or a missing image; the static rules
  (`entry/dangling-reference`, `entry/missing-asset`) are what cover those.
- Live rules run only when the command resolves to **one** Astro project. The
  `astro:content` stub is process-global, so in a multi-root run one project's
  schemas would judge the others. Run the check inside each project to get them.

Whenever the live rules do not run, the report says why — one line in the human
output, and a `liveSchemas` field (`"ran"` or the reason) in `--json`.

#### Field markers

The code pass also reads the field markers in your `.astro` templates
(`{...editable(f.title)}`, `<Text field={f.title} />`, a literal
`data-nua-field="site/site#title"`) and checks them against the content config.
An address is put together while the page renders, so a wrong one builds fine
and only fails when an editor saves the element:

- `markers/bad-field` (error): the marker names a collection the config does
  not declare, an entry the collection does not hold, or a field its schema does
  not declare.
- `markers/unmarked-text` (warning, only with `cmsConfig.editing: 'mixed'`): an
  element shows a value of an entry (`{post.data.title}`, `{f.title.value}`) with
  no marker on it or around it, so the editor has to find its source by matching
  the text. Text written in the template itself is not reported: it is edited in
  the template.

A component marks a prop of its own with `{...editable(p.title)}` over
`propsOf(Astro)`, `<Text field={p.title} />` or `data-nua-prop="#title"`:

- `markers/bad-prop` (error): the marker names a prop that is not in the
  component's `Props`, or another component. Judged only when the file declares
  `Props` as a plain list (an interface that extends nothing, or an object type).
- `markers/old-version` (error): a file imports `propsOf`, and `package.json`
  asks for an `@nuasite/nua` from before 0.73.0, so the site's own build fails
  on the import. A warning when the range starts at an older pre-release of
  0.73.0. A `nua` that old does not have this rule itself; it is for a check run
  with a newer one.

Only what a file states is judged: a tree built by `fieldsOf()` over a
`getEntry()` or `getCollection()` in the same file, each imported from
`astro:content` or nuasite. A tree or entry that comes in as a prop is left
alone. An entry id is checked only for a `glob()` collection, by its path below
the loader's base (`2024/hello`), a field is called undeclared only when the
collection's field list is complete, and only the top-level field of a path is
checked.

`check` is new in 0.51.0. Most projects do not depend on `@nuasite/cli` directly
— it arrives through `@nuasite/nua`, which pins it exactly — so a project on an
older `@nuasite/nua` has an older `nua` and answers `Unknown command: check`
until it bumps. To run it regardless of what the project pins, and from a plain
shell where `node_modules/.bin` is not on `PATH`:

```bash
bunx @nuasite/cli@latest check
```

### `nua clean`

Ejects your project from the Nua toolchain back to a standard Astro setup:

```bash
nua clean            # interactive — previews changes, asks for confirmation
nua clean --dry-run  # show what would change without writing files
nua clean --yes      # skip confirmation prompt
```

This rewrites your Astro config and `package.json` so the project no longer
depends on `@nuasite/*` tooling packages. Specifically it:

- Replaces `@nuasite/nua` with explicit Astro integrations (`mdx`, `sitemap`,
  `tailwindcss`)
- Removes `@nuasite/*` tooling dependencies and adds their standard Astro
  equivalents
- Updates scripts (`nua build` → `astro build`, etc.)
- Keeps runtime packages (e.g. `@nuasite/components`) if your source files
  import them
- Respects disabled features — if a feature is set to `false` in your Nua
  config, it will be omitted from the ejected config

After running, follow the printed next-steps: `bun install`, review the
config, and remove any remaining `@nuasite` tooling imports from source files.

## Your site in Nua Site

You have an Astro website in a folder, or your coding agent has just made one.
These commands get it into Nua Site, where people see it, edit it and publish it:

```bash
cd my-website
bunx @nuasite/cli login               # sign in, in your browser
bunx @nuasite/cli create "My bakery"  # start a new site for this folder
bunx @nuasite/cli push                # send the folder to the site's draft
bunx @nuasite/cli draft               # where to look at the draft
bunx @nuasite/cli publish             # the link where you publish it
```

(`nua` instead of `bunx @nuasite/cli` when the package is installed. It needs
[Bun](https://bun.sh).)

Nothing here publishes a site. `push` ends in a draft, and `publish` only prints a
link: a person signed in to Nua Site opens it, sees what changes and confirms.

### `nua login`, `nua logout`

`nua login` opens your browser, where you sign in to Nua Site and choose what the
command may work with. To start new sites it needs all projects of the
organization, which only its owner or admin can choose; for a site that is already
there, that one project is enough. To change the choice, run `nua login` again.
`--no-browser` only prints the address; open it on the same computer.

The sign-in is kept in `~/.config/nua/credentials.json` (in `$XDG_CONFIG_HOME/nua`
when that is set, in `%APPDATA%\nua` on Windows), readable only by you. It is never
printed, and it is sent only to the host it was made for. `nua logout` ends it in Nua
Site and forgets it here.

### `nua create "<name>"`, `nua link <project>`

`create` starts a new site and links the folder to it. `link` links the folder to a
site you already have; without a name it lists them. Both write `nua.json`, which says
which site the folder belongs to. There is nothing secret in it, so you can commit it.

### `nua push`

```bash
nua push                      # send what changed
nua push --dry-run            # only list what would be sent
nua push --yes                # do not ask before the first push
nua push -m "New price list"  # what changed, for the history of the site
nua push --overwrite          # your files win where both sides changed them
```

All files go, images and fonts included, as one change in the draft. The first push of
a folder lists them and asks. Every later one names the files that are new and those it
will delete from the draft before it sends anything, and asks when the name of a new one
sounds like a secret (`credentials.json`, `secrets.yml`).

**What is never sent**, whatever `.gitignore` says: `.env` files and other usual places
for secrets (`.dev.vars`, `.npmrc`, `.yarnrc`, `.htpasswd`, private keys such as `*.pem`,
`*.key` and `id_rsa*`), `.git`, `node_modules`, build output (`dist`, `.astro` and the
like) and symbolic links. A password written into an ordinary file is not recognized, so
look at the list.

The rest follows `.gitignore`. In a git repository git itself says what is ignored, so a
file you have committed goes even when a rule names it. For a repository inside the site
both its rules and those of the site count. When the repository ignores the
whole folder of the site, nothing is sent; run `git init` in that folder, and only its
own `.gitignore` counts.

**What Nua Site does not take:** a changed `package.json`, a lockfile, and files that set
up automation, such as `.github`. The command names them and sends the rest. If the
site needs another package, add it in Nua Site. Any other refused file stops the push,
with the file and the reason, and nothing is written.

**When somebody edits the site in Nua Site meanwhile:**

| The file changed    | What `nua push` does                                  |
| ------------------- | ----------------------------------------------------- |
| only in your folder | sends it                                              |
| only in Nua Site    | leaves it as it is there, and tells you               |
| in both             | stops with the names of the files, and writes nothing |

After the last one, put what should stay into your folder and run
`nua push --overwrite`. It replaces the files changed on both sides with yours and names
them. Files changed only in Nua Site stay as they are there.

The push stops in the same way when the site has the files of your last push again as they
were before it. Either the draft was thrown away (`--overwrite` sends them again), or
somebody deleted or restored them on purpose (do the same in your folder).

A file you delete in the folder is deleted from the draft with the next push. Files that
were never pushed from the folder stay. The first push after `nua create` replaces the
placeholder pages the new site starts with.

When the connection drops, the command tries again by itself. If it gives up, run it
again: it sends only what is missing.

### `nua draft`, `nua publish`

`nua draft` prints the address of the draft, `--path /about` of one page of it. Whoever
opens it has to be signed in to Nua Site.

`nua publish -m "New price list"` prints the link for publishing. The message is what the
person confirming it reads.

`nua preview` is something else: `astro preview` of the build on your computer.

### For agents and CI

Every command takes `--json` and then prints one JSON object to standard output:
`{ "ok": true, … }`, or `{ "ok": false, "error": { "code", "message", "next" } }`, where
`next` says what to do. Without a terminal nothing asks a question. `nua login --json`
prints the address for the browser to standard error, so an agent can pass it on.

| Exit code | Meaning                                                                 |
| --------- | ----------------------------------------------------------------------- |
| 0         | done                                                                    |
| 1         | refused, or something is wrong with the folder; repeating does not help |
| 2         | the command is written wrong                                            |
| 3         | sign in, or the token is not accepted                                   |
| 4         | files changed on both sides; somebody has to decide                     |
| 5         | the first push, or a new file that sounds like a secret, needs `--yes`  |
| 6         | Nua Site cannot be reached or is busy; try later                        |

Without a person at the computer, create a token in Nua Site (**AI agents (MCP)** in the
settings) and set it as `NUA_TOKEN`. It is not taken as an argument, because other
programs on the computer can read those.

A CI job starts without the memory of earlier pushes, so every file changed in Nua Site
stops it. `nua push --yes --overwrite` makes the repository win; use it only when nobody
edits the site in Nua Site.

| Variable    |                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `NUA_TOKEN` | a token used instead of the sign-in                                                                    |
| `NUA_HOST`  | another Nua Site than `https://app.nuasite.com`, same as `--host`; https only, except on this computer |

Nothing from the `.env` files of the current folder counts for these commands: a site does
not decide where your sign-in goes. When such a file names `NUA_HOST`, `NUA_TOKEN` or
`XDG_CONFIG_HOME` and it is set, the command stops and says so. Any other variable named
there (a proxy, for example) is left out, also when you have set it yourself.

## Development

If you are iterating on `@nuasite/cli` itself:

```bash
cd packages/cli
bun install
bun src/index.ts build
```
