# @nuasite/cms

Astro integration that adds inline visual editing to any Astro site. Scans your components, marks editable elements with CMS IDs, and serves a live editor overlay during development. All write operations (text, images, colors, components, markdown) are handled locally via a built-in dev server — no external backend required.

## Prerequisites

- **Tailwind CSS v4** — Your site must use Tailwind. The CMS color editor, text styling, and class-based editing features all operate on Tailwind utility classes. Without Tailwind, those features won't work.

## Quick Start

```typescript
// astro.config.mjs
import nuaCms from '@nuasite/cms'

export default defineConfig({
	integrations: [nuaCms()],
})
```

Run `astro dev` and the CMS editor loads automatically. Edits write directly to your source files, and Vite HMR picks up the changes instantly.

## How It Works

The integration operates in two phases:

**HTML Processing** — As Astro renders each page, the integration intercepts the HTML response, parses it, and injects `data-cms-id` attributes on editable elements (text, images, components). It generates a per-page manifest mapping each CMS ID to its source file, line number, and code snippet.

**Dev Server API** — When you save an edit in the visual editor, the request goes to `/_nua/cms/*` endpoints running inside Vite's dev middleware. These handlers read the source file, find the snippet, apply the change, and write the file back. Vite HMR triggers a reload.

## Options

```typescript
nuaCms({
	// --- Editor ---
	src: undefined, // Custom editor script URL (default: NUA_CMS_EDITOR_SRC, then the editor built into the package)
	cmsConfig: { // Passed to window.NuaCmsConfig
		apiBase: '/_nua/cms', // API endpoint base (auto-set when using local dev server)
		highlightColor: undefined,
		debug: false,
		theme: undefined,
		themePreset: undefined,
		locale: undefined, // Project language for ordering collection labels; only takes effect as a string literal written in this file (see "Collection Browser")
	},

	// --- Backend ---
	proxy: undefined, // Proxy /_nua requests to a remote backend (e.g. 'http://localhost:8787')
	// When set, the local dev server API is disabled
	media: undefined, // Media storage adapter (default: localMedia() when no proxy)

	// --- Marker ---
	attributeName: 'data-cms-id',
	includeTags: null, // null = all tags
	excludeTags: ['html', 'head', 'body', 'script', 'style'],
	includeEmptyText: false,
	generateManifest: true,
	manifestFile: 'cms-manifest.json',
	markComponents: true,
	componentDirs: ['src/components'],
	contentDir: 'src/content',
	seo: { trackSeo: true, markTitle: true, parseJsonLd: true },
})
```

### Editor script

The pages load the editor from the site's own dev server, at `/@nuasite/cms-editor.js` below the site's `base`. It is the editor built into the installed `@nuasite/cms`, so it always matches the local API that saves its edits (with the `proxy` option another server saves them, and its version can differ). It works without internet access, behind a proxy and on any host name the dev server accepts. After an upgrade, restart the dev server: the browser checks for a new script on every page load.

To load another editor, set `src`, or the `NUA_CMS_EDITOR_SRC` environment variable of the process that runs the dev server. `src` wins over the variable. Whoever sets one is responsible for an editor that matches the site's version of `@nuasite/cms`.

## Dev Server API

When no `proxy` is configured, the integration spins up a local API at `/_nua/cms/`. This handles all CMS operations without needing the Cloudflare Worker backend.

| Method  | Path                          | Description                                            |
| ------- | ----------------------------- | ------------------------------------------------------ |
| POST    | `/_nua/cms/update`            | Save text, image, color, and attribute changes         |
| POST    | `/_nua/cms/insert-component`  | Insert a component before/after a reference            |
| POST    | `/_nua/cms/remove-component`  | Remove a component from the page                       |
| GET     | `/_nua/cms/markdown/content`  | Read markdown file content + frontmatter               |
| POST    | `/_nua/cms/markdown/update`   | Update markdown file (frontmatter merge, `unset` keys) |
| POST    | `/_nua/cms/markdown/create`   | Create a new markdown file in a collection             |
| GET     | `/_nua/cms/media/list`        | List uploaded media files                              |
| POST    | `/_nua/cms/media/upload`      | Upload a file (multipart/form-data)                    |
| DELETE  | `/_nua/cms/media/:id`         | Delete an uploaded file                                |
| GET     | `/_nua/cms/deployment/status` | Returns `{ currentDeployment: null, pendingCount: 0 }` |
| OPTIONS | `/_nua/cms/*`                 | CORS preflight                                         |

A cleared optional date, time, number, select or reference is removed from the file by naming its key in `unset`. When the editor runs over a page server older than 0.73.0-beta.13, which ignores `unset` and has no other safe way to remove a key, a save with such a field says that it cannot be cleared on this site, puts the old value back and writes nothing.

Only the dev server's own pages may write. The API (on the dev server and on `@nuasite/cms/editor-host`) refuses with `403` a non-GET request whose `Origin` names a host other than the one it was sent to (`Host`, or `:authority` on HTTP/2) or the one a proxy forwarded in `X-Forwarded-Host`, `Origin: null` included, and refuses a preflight from such an origin. The default ports `:80` and `:443` count as no port; any other port must match the browser's origin. A request without `Origin` (curl, a script) is let through. The JSON routes answer `415` to a body not sent as `application/json`. The local admin API (`/_nua/cms-admin-api/*`) applies the same origin check, and the sidecar refuses a JSON body not sent as JSON. `@nuasite/notes` does the same on `/_nua/notes/*`.

### Read-only requests

A host that serves the site to someone who may only look at it (a read-only viewer, a share-link visitor) sets the `x-nua-read-only` request header (`READ_ONLY_REQUEST_HEADER`, exported from `@nuasite/cms` and `@nuasite/cms/editor-host`). Any value counts.

- Neither the dev middleware nor the editor host (`@nuasite/cms/editor-host`) answers such a request with the global manifest (`/cms-manifest.json`) or a page manifest (`/<page>.json`). The request goes on to the site, so the site's own `.json` files still load.
- On a Vite dev server, a read-only request gets 403 for a path that reaches a file outside the root: `/@fs/…`, `/@id//@fs/…`, any absolute path under Vite's `server.fs.allow` but not under the root (Vite completes these with an extension, an index file or a package's `main`), and a raw path with a dot segment. Image files are the exception: Astro dev serves an imported image's `src` from `/@fs/`.

**The Vite dev server is not a file access boundary.** These refusals close the common ways a read-only request asks Vite for a file outside the root, not every way. Vite resolves a request through its plugins, aliases, symlinks and `server.fs` options, so a read-only visitor can still read files Vite is willing to serve. A host that must keep files from a visitor isolates the dev server instead: run it in a sandbox that holds only what the visitor may see.

Known ways past the refusals:

- Files under the root stay readable (`/src/…`, `/node_modules/…`), as a dev server serves them to render the page. This includes a workspace package linked into the root's `node_modules`.
- A bare specifier or a `resolve.alias` that resolves outside the root (`/@id/<package>/…`, `/@id/<alias>/…`).
- A symlinked absolute path that leads into a directory under `server.fs.allow` (on Linux, `/proc/self/root/<path>`). Vite follows the link; the refusal compares the path as written.
- With `server.fs.strict: false`, Vite serves any file on the host, and an absolute path outside `server.fs.allow` is not refused.

Other limits:

- A page module that lives outside the root (a component of a workspace package, which Vite serves from `/@fs/`) does not load for a read-only request.
- A read-only request whose URL path lies under a directory in `server.fs.allow` outside the root is refused, even when it names a page route. With `/` in `server.fs.allow`, that is nearly every request (`/`, `/src/…`, `/@vite/client`), so the preview does not render.
- On a host that is not Vite (pletivo), there is no `server.fs.allow`, so absolute paths are not refused. The manifest, `/@fs/` and dot-segment refusals still apply.
- The host must refuse `/_nua/*` itself.

### Update Payload

The `POST /update` endpoint accepts a batch of changes:

```typescript
{
  changes: [
    {
      cmsId: 'cms-0',
      newValue: 'Updated heading text',
      originalValue: 'Original heading text',
      sourcePath: 'src/pages/index.astro',
      sourceLine: 42,
      sourceSnippet: '<h1>Original heading text</h1>',
      // Optional for specific change types:
      styleChange: { oldClass: 'bg-blue-500', newClass: 'bg-red-500', type: 'bg' },
      imageChange: { newSrc: '/uploads/photo.webp', newAlt: 'A photo' },
      attributeChanges: [{ attributeName: 'href', oldValue: '/old', newValue: '/new' }],
    }
  ],
  meta: { source: 'cms-editor', url: 'http://localhost:4321/about' }
}
```

Changes are grouped by source file, sorted by line number (descending to avoid offset shifts), and applied in-place. The response returns `{ updated: number, errors?: [...] }`.

## Media Storage Adapters

Media uploads use a pluggable adapter pattern. Three adapters are included:

### Contember (R2 + Database) — Recommended

Files are stored in Cloudflare R2 with metadata tracked in the Contember database. This is the only adapter that gives you proper asset IDs, metadata, and AI-powered image annotation. Use this for production sites.

```typescript
import nuaCms, { contemberMedia } from '@nuasite/cms'

nuaCms({
	media: contemberMedia({
		apiBaseUrl: 'https://api.example.com',
		projectSlug: 'my-project',
		sessionToken: process.env.NUA_SESSION_TOKEN,
	}),
})
```

This adapter calls the worker's `/cms/:projectSlug/media/*` endpoints, which handle R2 upload, Asset record creation, and image annotation. Authentication uses the `NUA_SITE_SESSION_TOKEN` cookie.

### Local Filesystem (default)

Stores files in `public/uploads/`. Served directly by Vite's static file server. Zero configuration needed. Files are committed to your repo alongside your source code.

```typescript
import nuaCms, { localMedia } from '@nuasite/cms'

nuaCms({
	media: localMedia({
		dir: 'public/uploads', // default
		urlPrefix: '/uploads', // default
	}),
})
```

Files are named with UUIDs to avoid collisions. Listed by modification time (newest first).

### S3 / R2 Direct

Direct S3-compatible object storage. Works with AWS S3, Cloudflare R2, MinIO, or any S3-compatible provider. Listing, uploading, and deleting all work, but there is no database layer — content types are not preserved on list, and there are no image dimensions or annotations. Requires `@aws-sdk/client-s3` as a peer dependency.

```typescript
import nuaCms, { s3Media } from '@nuasite/cms'

nuaCms({
	media: s3Media({
		bucket: 'my-bucket',
		region: 'us-east-1',
		// Optional:
		accessKeyId: process.env.AWS_ACCESS_KEY_ID,
		secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
		endpoint: 'https://account.r2.cloudflarestorage.com', // for R2
		cdnPrefix: 'https://cdn.example.com', // public URL prefix
		prefix: 'uploads', // key prefix in bucket
	}),
})
```

Install the optional dependency:

```bash
npm install @aws-sdk/client-s3
```

### Custom Adapter

Implement the `MediaStorageAdapter` interface to use any storage backend:

```typescript
import type { MediaStorageAdapter } from '@nuasite/cms'

const myAdapter: MediaStorageAdapter = {
	async list(options) {
		// Return { items: MediaItem[], hasMore: boolean, cursor?: string }
	},
	async upload(file: Buffer, filename: string, contentType: string) {
		// Return { success: boolean, url?: string, filename?: string, id?: string, error?: string }
	},
	async delete(id: string) {
		// Return { success: boolean, error?: string }
	},
}

nuaCms({ media: myAdapter })
```

## Proxy Mode

To use the Contember worker backend for all CMS operations (not just media), set the `proxy` option. This disables the local dev server API and forwards all `/_nua` requests to the target:

```typescript
nuaCms({
	proxy: 'http://localhost:8787', // Worker dev server
})
```

In proxy mode, the integration only handles HTML processing and manifest serving. All write operations go through the worker (which uses GitHub API for commits and R2 for media).

## Content Collections

The integration auto-detects Astro content collections in `src/content/`. For each collection:

- Scans all `.md`/`.mdx` files to infer a field schema from frontmatter
- Marks collection pages with a wrapper element for body editing
- Provides markdown CRUD endpoints for creating/updating entries
- Parses frontmatter with `yaml` (no `gray-matter` dependency needed)

### Schema Helpers (`n`)

Use the `n` helper instead of `z` (Zod) in your content config. It provides CMS-aware field types that tell the editor which input to render, and accepts an options object that both validates data and configures the editor UI.

```typescript
import { n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
import { defineCollection, reference } from 'astro:content'

const tagsCollection = defineCollection({
	loader: glob({ pattern: '**/*.json', base: 'src/content/tags' }),
	schema: n.object({
		name: n.string(),
	}),
})

const blogCollection = defineCollection({
	loader: glob({ pattern: '**/*.{md,mdx}', base: 'src/content/blog' }),
	schema: n.object({
		title: n.text({ placeholder: 'Enter title', maxLength: 120 }),
		author: n.text(),
		date: n.date().orderBy('desc'),
		tags: n.array(reference('tags')),
		excerpt: n.textarea({ rows: 2, maxLength: 300 }),
		coverImage: n.image(),
		featured: n.boolean().default(false),
	}),
})
```

All `n` methods return standard Zod schemas, so `.optional()`, `.nullable()`, `.default()`, and other Zod chainable methods work as usual.

### Field Types

| Method            | Editor input   | Underlying Zod type               |
| ----------------- | -------------- | --------------------------------- |
| `n.text()`        | Text input     | `z.string()`                      |
| `n.textarea()`    | Multiline      | `z.string()`                      |
| `n.number()`      | Number input   | `z.number()`                      |
| `n.boolean()`     | Checkbox       | `z.boolean()`                     |
| `n.image()`       | Image picker   | `z.string()`                      |
| `n.file()`        | File picker    | `z.string()`                      |
| `n.video()`       | Video picker   | `z.string()`                      |
| `n.url()`         | URL input      | `z.string()`                      |
| `n.email()`       | Email input    | `z.string()`                      |
| `n.color()`       | Color picker   | `z.string()`                      |
| `n.date()`        | Date picker    | `z.string()` (coerces YAML dates) |
| `n.datetime()`    | Datetime input | `z.string()` (coerces YAML dates) |
| `n.time()`        | Time input     | `z.string()`                      |
| `n.string()`      | Auto-detected  | `z.string()` (no CMS hint)        |
| `n.object()`      | —              | `z.object()`                      |
| `n.array()`       | —              | `z.array()`                       |
| `n.enum()`        | —              | `z.enum()`                        |
| `n.coerce.date()` | —              | `z.coerce.date()`                 |

### Field Hints

Pass an options object to configure both Zod validation and editor input attributes in one place:

```typescript
n.number({ min: 1, max: 100, step: 1 }) // <input type="number" min="1" max="100" step="1">
n.text({ placeholder: 'Enter title', maxLength: 120 })
n.textarea({ rows: 5, maxLength: 500, placeholder: '...' })
n.date({ min: '2024-01-01', max: '2030-12-31' })
n.image({ accept: 'image/png,image/jpeg' })
```

| Field type     | Available hints                         |
| -------------- | --------------------------------------- |
| `n.number()`   | `min`, `max`, `step`, `placeholder`     |
| `n.text()`     | `placeholder`, `maxLength`, `minLength` |
| `n.textarea()` | `placeholder`, `maxLength`, `rows`      |
| `n.url()`      | `placeholder`, `maxLength`, `minLength` |
| `n.email()`    | `placeholder`, `maxLength`, `minLength` |
| `n.date()`     | `min`, `max`                            |
| `n.datetime()` | `min`, `max`                            |
| `n.time()`     | `min`, `max`                            |
| `n.image()`    | `accept`                                |
| `n.file()`     | `accept`                                |
| `n.video()`    | `accept` (defaults to MP4 and WebM)     |

Numeric hints (`min`, `max`, `step`, `maxLength`, `minLength`) also apply Zod validation — out-of-range values will be rejected at content build time.

An `n.video()` value is a URL or a path, like an image. Render it with `Video` from `@nuasite/components`, which sets the attributes autoplaying site video needs:

```astro
<Video src={entry.data.animation} autoplay loop />
```

### Field Labels

A form names a field after its key (`coverImage` → "Cover Image" in the editor). `label` gives it a name of your own, also inside a list or a group, and `help` adds a sentence under a top-level field in the collections admin:

```typescript
n.object({
	title: n.text({ label: 'Heading' }),
	look: n.enum(['plain', 'dark'], { label: 'Background' }),
	benefits: n.array(
		n.object({
			icon: n.text({ label: 'Icon name' }),
			text: n.textarea({ label: 'Description' }),
		}),
		{ label: 'Benefits', help: 'Three are enough.' },
	),
})
```

`n.enum()`, `n.array()` and `n.object()` take them in the second argument, the other types in the first (`n.boolean()`, `n.color()`, `n.string()` and `n.sections()` take none yet). They are read from the config **source**, so write them as string literals, and they do not change what the schema accepts. The label of a list belongs to `n.array()`: one on the `n.object()` inside it is not shown.

### Collection Ordering

Chain `.orderBy()` on any scalar field to control entry order in the collections browser:

```typescript
n.number({ min: 1, max: 100 }).orderBy('asc') // ascending (default)
n.date().orderBy('desc') // descending (newest first)
```

The direction defaults to `'asc'` if omitted. Entries with a missing order field sort to the end.

### Collection Browser

`defineCmsCollection` is a drop-in for Astro's `defineCollection` that also accepts a `cms` block. Four of its keys describe how the collection appears wherever collections are listed:

```typescript
import { defineCmsCollection, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'

const cases = defineCmsCollection({
	loader: glob({ pattern: '**/*.md', base: 'src/content/pripady-pripady' }),
	schema: n.object({ title: n.text() }),
	cms: { label: 'Případy', order: 1 },
})

const casesEn = defineCmsCollection({
	loader: glob({ pattern: '**/*.md', base: 'src/content/pripady-en' }),
	schema: n.object({ title: n.text() }),
	cms: { label: 'Cases', group: 'English' },
})

const redirects = defineCmsCollection({
	loader: glob({ pattern: '**/*.yaml', base: 'src/content/redirects' }),
	schema: n.object({ from: n.text(), to: n.text() }),
	cms: { hidden: true },
})
```

| Key      | Type      | Effect                                                                                                                     |
| -------- | --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `label`  | `string`  | Display label. Overrides the name-derived default (`pripady-pripady` → "Pripady Pripady").                                 |
| `order`  | `number`  | Position in the list, lower first. Collections without an `order` follow all ordered ones, sorted by label.                |
| `group`  | `string`  | Section heading the collection is listed under. Ungrouped collections come first, then each group as its own section.      |
| `hidden` | `boolean` | `true` leaves the collection out of collection browsers. It stays resolvable: reference pickers and entry URLs still work. |

The block is read from the config **source**, so the values must be literals (or a top-level `const` holding one); anything else is ignored. Because they travel with the collection scan, they reach every consumer, including the standalone [`@nuasite/cms-sidecar`](../cms-sidecar) a hosted admin talks to. The `collections[name].label` option of the integration wins over `cms.label` wherever the integration itself serves collections: the in-page editor and the local `/_nua/admin`. A standalone sidecar does not load the Astro config, so there `cms.label` is the label.

One limitation, shared with the other keys of the block: a collection the scanner cannot place at all (no inline `schema` object and no `loader: glob(...)`) is skipped together with its `cms` block, so `hidden` or `label` declared on it does nothing.

Browsers arrange the list with `resolveCollectionNav` from `@nuasite/cms-types` (re-exported by `@nuasite/cms-client`), so a custom collections UI lists collections the same way:

```typescript
import { resolveCollectionNav } from '@nuasite/cms-client'

const [collections, config] = await Promise.all([
	client.getCollections(),
	client.getConfig(),
])
const sections = resolveCollectionNav(collections, { locale: config.locale })
// [{ items: [{ collection, children }] }, { group: 'English', items: [...] }]
```

Nested collections (`parentCollection`) come back as `children` of their parent, and a nested collection follows its parent's section: its own `group` and `order` only apply when it is listed at the top level, which happens when its parent is hidden, missing or itself nested.

The order is the same for every viewer and in every browser of a project. Labels are compared in the project's language, declared in the Astro config:

```typescript
import { defineConfig } from '@nuasite/nua/config'

export default defineConfig({
	nua: {
		cms: {
			cmsConfig: { locale: 'cs' },
		},
	},
})
```

Without `cmsConfig.locale`, Astro's `i18n.defaultLocale` is used, so a site that already declares its languages needs nothing more. A single-language site should set `cmsConfig.locale` rather than add an `i18n` block, which would change how Astro routes.

Both are read from the source of the Astro config, because that is all a standalone sidecar has. `cmsConfig` is found where the CMS options are passed: the `nua.cms` block above (not read when the config is a plain exported object, or is passed to a `defineConfig` imported by name from `astro/config`, where nothing uses a `nua` key), or the integration called in `integrations` (`nuaCms({ cmsConfig })` imported from `@nuasite/cms`, `nua({ cms: { cmsConfig } })` imported from `@nuasite/nua` or `@nuasite/nua/integration`). Either value only takes effect when written as a string literal (or a top-level `const` holding one) in the config file itself. A `cmsConfig.locale` built any other way (an env variable, a helper, an import, a spread, a conditional, `mergeConfig`) is ignored everywhere, the in-page editor included, and the dev server logs a warning saying so.

Pass the options in one place. Each of these runs its own CMS, and a page gets the configuration of only one of them. nua's CMS takes over from a `nuaCms()` listed next to it, and `defineConfig` from `@nuasite/nua/config` always runs nua (unless `nua: false`, or `nua: { cms: false }`), so under that wrapper `cmsConfig` belongs in the `nua.cms` block: one on a `nuaCms()` call is not what a page ends up with. Of several `nuaCms()` calls the last one counts. Two nua integrations in one config (the wrapper together with `nua()`, or `nua()` twice) are not supported. `defineConfig` and the integrations are recognised only when they are called by the identifier they are imported under, not through a namespace (`nc.defineConfig(…)`, `cmsNs.default(…)`).

The sidecar serves the result as `locale` in `GET /cms/v1/config`, and the in-page editor and the collections admin use the same value. Always pass that one, never the visitor's browser language.

A project that declares neither (or a value that is not a usable locale) is compared as English, where a diacritic only breaks a tie, so "Č" sorts with "C". Digits compare as numbers ("Sekce 2" before "Sekce 10").

### Singletons

Content that exists once (site settings, a footer, the copy of one page) is a collection of one file. Declare it with `defineCmsSingleton`, which takes the same options as `defineCmsCollection` and points its loader at that file:

```typescript
import { defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'

const site = defineCmsSingleton({
	loader: glob({ pattern: 'site.json', base: 'src/content/site' }),
	schema: n.object({
		name: n.text(),
		links: n.array(n.object({ label: n.text(), href: n.url() })),
	}),
	cms: { label: 'Site settings' },
})
```

The entry's id is the file name without its extension, so a page reads it with `getEntry('site', 'site')`. The scan reports the collection with `singleton: true` and its one entry in `entries`: the flag lets an editor open that entry instead of listing the collection (the built-in collection browsers don't use it yet). It is read and written through the ordinary entry routes (`GET`/`PATCH /cms/v1/collections/site/entries/site` on the sidecar), arrays included.

The server keeps that one entry in place: deleting it, renaming it, or creating a second one is refused with an error that says why, for every client (the sidecar answers `400` with the code `validation`). When the file is missing, creating it works as in any collection, and when there are several, all but the last one can be deleted.

`defineCmsCollection({ cms: { singleton: true } })` declares the same thing. Only the literal `true` counts. A singleton whose loader matches more than one file still builds; the content check reports it as `config/singleton-entries`.

### Field References

`fieldsOf(entry)` from `@nuasite/cms/fields` turns an entry into a typed tree of field references that mirrors its `data`. A template renders `ref.value` and marks the element with `editable(ref)`, so the editor knows which file and which field the element shows:

```astro
---
import { getEntry } from 'astro:content'
import { editable, fieldsOf } from '@nuasite/cms/fields'

const f = fieldsOf(await getEntry('team', 'jana'), { locale: 'en', fallbackLocale: 'cs' })
---

<h2 {...editable(f.title)}>{f.title.value}</h2>
<img src={f.photo.value} {...editable(f.photo)} />
```

The `Text`, `List` and `Image` components of [`@nuasite/components`](../components) do the same with less markup. Render a list with `List`: it marks the container with `data-nua-list` even when the entry has no items yet, while `editable` cannot tell an absent list from an absent value and marks it as a field.

- **A ref** is `{ value, address, collection, id, path, fallbackFrom? }`. The address is `<collection>/<id>#<path>`: a dot path into the entry's data, array items numbered from 0 (`site/site#links.0.label`). The collection name holds no `/`, so an id may (`pages/en/about#title`). `parseFieldAddress` splits one. Addresses are not escaped: an id with `#` or a data key with `.` (a `z.record()` key, say) gives an address that splits in the wrong place.
- **Leaves** are scalars, dates, `image()` values and `reference()` values. **Arrays** become a list ref with `items` (one tree per item); an item's own address is `itemAddress(list, index)`. **Objects** become an object of trees.
- **Every key the type promises can be read**, also one the entry leaves out: it gives a ref with `value: undefined` and the address the value would be written to, also under an absent object (`f.seo.title`). Under an absent object, a field named like a ref key (`value`, `address`, `collection`, `id`, `path`, `fallbackFrom`, `items`) reads that key instead.
- **`editable(ref)`** returns `{ 'data-nua-field': address }`, `{ 'data-nua-list': address }` for a list, plus `'data-nua-fallback': locale` when the value is the fallback locale's.
- **The tree is typed from the entry's data**, so a path the schema does not have is a type error in the template.

Per-locale values live under `translations.<locale>`, with shared values stored once:

```yaml
photo: /team/jana.jpg
translations:
  cs: { title: Ředitelka, bio: Vede tým. }
  en: { title: Director }
```

With `{ locale }`, the fields of `translations[locale]` are lifted next to the shared ones: `f.title` reads `translations.en.title` and its path says so, so a template never spells `translations`. A key both shared and translated reads the translation. With `fallbackLocale`, a value the locale lacks is shown from the fallback, also below an object the locale holds (`seo.description` when the locale has only `seo.title`), while the ref keeps the requested locale's address (an edit writes the translation, never over the fallback) and carries `fallbackFrom`. A list is one value, taken whole from the locale that holds it, because its items need not line up across locales; the items of a list shown from the fallback carry addresses in a list the locale does not have yet, so a write to one of them first copies the whole list into the locale. On an entry that has `translations`, a key it holds nowhere is taken as translated: the shared fields are the ones held once and filled when the entry was created. Without `locale`, or on an entry with no `translations`, the tree mirrors `data`.

### Prop References

A component's text often comes in as a prop: `<SectionTitle title="Our garden" />`. `propsOf(Astro)` gives a reference for each prop, and `editable(ref)` marks the element that shows it. An edit is then written into the tag that uses the component, into exactly that one, however many others say the same:

```astro
---
// src/components/SectionTitle.astro
import { editable, type FieldRef, type PropRef, propsOf } from '@nuasite/cms/fields'

interface Props {
	id: string
	title: string | FieldRef<string> | PropRef<string>
	level?: 2 | 3
}
const { id, level = 2 } = Astro.props
const p = propsOf(Astro)
const title = p.title.value
const Tag = level === 2 ? 'h2' : 'h3'
---

<Tag id={id} {...editable(p.title)}>{title}<a href={`#${id}`}><span aria-hidden="true">#</span><span class="sr-only">Link to {title}</span></a></Tag>
```

- **Only the element's own text is edited.** The elements beside it (the link above) stay as they are, and what they take from the prop follows after the save. Render a default yourself, as with `level`: `p.title.value` is what the component was given.
- **The mark is `data-nua-prop="src/components/SectionTitle.astro#title"`.** `<Text field={p.title} as="h2" />` of [`@nuasite/components`](../components) writes it too. By hand it is `data-nua-prop="#title"`, or with the file in front, which a tag held in a variable (`<Tag>`) needs.
- **It works in every editing mode**, and matching never looks into a marked element. The component has to be under `componentDirs`.
- **Refs can be handed on**, to a prop whose type takes them, as `title` above does, and whose text the component shows from `p.title.value`. `Astro.props.title` is then the reference, and would show as `[object Object]`. A component that gives its own `p.heading` to another one's `title` stays the one whose tag is edited. A field reference (`title={f.title}`) stays the field, so the edit goes into the content entry. Where a prop only ever gets a string, `title: string` and `{title}` from `Astro.props` do.
- **The text is locked where there is no literal to write**, and a click says why (`propLock` in the page's manifest): the tag gives an expression (`expression`), can give the prop with a spread (`spread`) or does not give it (`default`), the element shows something else than the value (`other-text`), or it is not certain which tag rendered the component (`place`, see [Component Operations](#component-operations)). An item of a loop is locked as an expression.
- Images are not covered: `editable()` of a prop on an `<img>` does nothing.

`propsOf` is new in 0.73.0. **A site needs `@nuasite/nua` 0.73.0 or newer before it imports it**, also when the preview it is edited in runs a newer version: the site is built with its own. `nua check` reports the import where `package.json` asks for an older version. Until the site is updated, write the attribute by hand: an older version leaves it alone, and a newer editor reads it.

### Editing Mode

`cmsConfig.editing` decides which elements of a page the inline editor offers. For a site set up to edit only what its code marks, step by step, see [Marking editable fields](./docs/editable-fields.md).

```ts
nua({ cms: { cmsConfig: { editing: 'mixed' } } })
```

- `'auto'` (default): every text and image the editor can trace to a source by matching, as without the setting. `data-nua-field` is ignored.
- `'mixed'`: the same, and an element marked with `data-nua-field` is edited through its address, never by matching.
- `'explicit'`: only elements marked with `data-nua-field` or `data-nua-prop` (and components). Nothing in the page is found by matching, except a whole Markdown body: it opens in the Markdown editor when its file, or the one entry that reads the same, is known. The SEO panel still edits the page's head (`<title>`, meta tags).

It is read from the Astro config source like `locale`, so it only takes effect written as a string literal (or a top-level `const`) where the CMS options are passed. The Astro dev server and `createEditorHost` both read it; the editor host reads it again when `invalidate` is told the Astro config changed.

A marked element's text is plain: the editor offers no bold, italic or links on it. It is one line, except for a field the schema declares `n.textarea()`: there Enter starts a new line, saved as `\n` in the value. Its edit goes to the field routes (on the dev server and on the editor host), which take the entry from the collection scan, not from a source snippet:

- `GET field?address=` answers `{ value, sourceHash }`.
- `POST field/update` takes `{ address, value, baseHash?, fallbackFrom? }`.
- `POST field/add-item` takes `{ address, value, index?, baseHash?, fallbackFrom? }`, with a list's address.
- `POST field/remove-item` takes `{ address, baseHash?, fallbackFrom? }`, with an item's address.
- `POST field/move-item` takes `{ address, index, baseHash?, fallbackFrom? }`, with an item's address and the position it moves to.

In edit mode, hovering an item of a marked list (`data-nua-item`) shows controls to move it up or down, duplicate it and remove it; each is one of these writes, under the hash the page loaded with, and the page then reloads. The controls expect the whole list rendered in order (a slice or a filtered list gets the wrong ends disabled), and they follow the mouse: they cannot be reached from the keyboard yet.

An address of an entry the scan does not know, or a path the collection's fields do not declare (its schema, or the fields inferred from its data when it declares none), is refused before anything is written. An edit whose `baseHash` no longer matches the file answers `409`. `fallbackFrom` is the locale the page showed the value from (`data-nua-fallback`): a list on the way that the requested locale lacks is first copied whole from that locale. The written value is not checked against the field's type.

## Lists

A `<ul>` or `<ol>` that a template spells out is edited as a whole: <kbd>Enter</kbd> adds an item, <kbd>Backspace</kbd> at the start of one joins it to the one before, <kbd>Alt</kbd> with an arrow key moves it. Its items hold text, inline formatting and links, and can have plain attributes. An item keeps its opening tag as written; a new one gets the tag of the item it was made from, without an `id` or another attribute that belongs to one item only (`title`, `value`, `data-*-id`, `aria-label` and the like).

A link in an item keeps its opening tag as written too. Its text is edited in place, and typing over all of it keeps the link. A new item is plain text; <kbd>Enter</kbd> inside a link makes two links to the same place. Hovering a link shows a button to change its URL or to take the link off its text. Its other attributes and its colour are edited in the source.

A new address, of a link in a list or in the attribute editor, has to be `http(s):`, `mailto:`, `tel:`, a path or an anchor; the server refuses any other. An address the source has already stays as it is and does not block other edits.

Any other list keeps its items as separate elements, each edited on its own, and <kbd>Enter</kbd> says why: a nested list, an image or a component in an item, an item without a text, an expression or a directive (`class:list`) in the list, other text in the same block, or no certain place in the source.

## Component Operations

Components in `componentDirs` (default: `src/components/`) are scanned for props and registered as insertable/removable elements. The editor can:

- **Insert** a component before or after any existing component on the page
- **Remove** a component from the page

For a component rendered by a `.map()` over an array its file spells out, both work on the array instead: **Add item** and **Remove item**.

A template without an element around it (a heading, a paragraph and a list side by side) renders several outermost elements. Together they are one instance of the component, outlined and removed as one.

An outermost element that holds text of its own (a paragraph, a heading, a link, a plain list) is edited as text on a click, like any other. Its component is selected by a click just outside of the text, between its elements, or with <kbd>Alt</kbd>. A component with an element around its content is selected near the edges of that element.

The rendered page does not say which tag an instance comes from, so its place is worked out by counting, and the actions are offered only when it is certain (`placement` in the page's manifest). They are left out, and the server refuses them, when for example the component is rendered by a condition or can itself show nothing, the page shows more or fewer instances than its tags must give, the array is filtered, changed or written on one line, the component is only a part of what an item shows, or the tag is in a named slot or an MDX page. The server also refuses an action from a page that is not of its latest render, or when the file has changed since: IDs start over with each render, so each request carries the element's `data-cms-render` (`renderHash`) and the `placementHash` of the page's manifest. When there is no property to show either, the block editor does not open.

A page server older than 0.73 does not say how certain a place is. Over it the editor offers the actions for every component and guesses as the editor of that version did: a component that one file shows more than once is an item of an array, any other has a tag of its own. That server also counts each outermost element of a component without an element around it as an instance, so such a component used once shows **Add item** and **Remove item**. The server usually refuses these, but can change another array that is mapped within the five lines above the tag.

## PostMessage API (Iframe Communication)

When the editor runs inside an iframe of a page on a listed host origin, it sends `postMessage` events to that page and takes commands from it.

The host origins come from `cmsConfig.hostOrigins` in the integration options, or, when that is not set, from the comma-separated `NUA_CMS_HOST_ORIGINS` environment variable of the process that runs the integration (so a platform that starts the site's dev server can set it without touching the site). A platform that serves the editor script to its sites (`NUA_CMS_EDITOR_SRC`) can also name them on that script's URL, `cms-editor.js?hostOrigins=https%3A%2F%2Fdashboard.example`: the editor reads its own URL, so this works whatever version of the integration a site runs, including one from before `hostOrigins`. The editor takes the origins from all of these together. Each entry is an exact origin (`https://dashboard.example`, no path); `'self'` stands for the site's own origin; `'*'` and anything else that is not an origin is ignored. **Without a host origin the editor sends no message and takes none**: a page that frames the site cannot read or drive the editor. The hosted editor (`editor-host`) takes the same `cmsConfig.hostOrigins`.

```typescript
nuaCms({ cmsConfig: { hostOrigins: ['https://dashboard.example'] } })
```

The editor posts only to the listed origins and takes a message only when it comes from its parent window on one of them. A host should do the same: check `event.source` and `event.origin`, and post to the frame's origin rather than `'*'`. For an editor that carries a user's session, also limit who may frame it with a `frame-ancestors` Content Security Policy.

```typescript
const siteOrigin = new URL(iframe.src).origin
window.addEventListener('message', (event) => {
	if (event.source !== iframe.contentWindow || event.origin !== siteOrigin) {
		return
	}
	const msg = event.data // CmsPostMessage
	switch (msg.type) {
		case 'cms-ready': /* ... */
			break
		case 'cms-state-changed': /* ... */
			break
		case 'cms-page-navigated': /* ... */
			break
		case 'cms-element-selected': /* ... */
			break
		case 'cms-element-deselected': /* ... */
			break
		case 'cms-open-entry': /* ... */
			break
	}
})
```

All message types are exported as TypeScript interfaces:

```typescript
import type {
	CmsPostMessage,
	CmsReadyMessage,
	CmsStateChangedMessage,
} from '@nuasite/cms'
```

### `cms-hello`

Sent as soon as the editor starts in a document, before the manifest loads, with `capabilities` (as in `cms-ready`). A host resets what it knows of the previous document and sends its features and theme right away. A framed editor with host origins listed shows no toolbar until a message comes from a listed origin, for up to 1.5 seconds, so a toolbar the host hides never flashes; if none comes, the parent is no host and the toolbar shows. A document that sent no `cms-hello` by the frame's `load` event has no editor (or none that lists this host's origin).

### `cms-ready`

Sent once when the manifest loads for the first time. Contains the full page context:

| Field                        | Type                                    | Description                                      |
| ---------------------------- | --------------------------------------- | ------------------------------------------------ |
| `data.pathname`              | `string`                                | Current page URL pathname                        |
| `data.pageTitle`             | `string?`                               | Page title from SEO data or pages array          |
| `data.seo`                   | `PageSeoData?`                          | Full SEO metadata (title, description, OG, etc.) |
| `data.pages`                 | `PageEntry[]?`                          | All site pages with pathname and title           |
| `data.collectionDefinitions` | `Record<string, CollectionDefinition>?` | Content collections with inferred schemas        |
| `data.componentDefinitions`  | `Record<string, ComponentDefinition>?`  | Registered component definitions                 |
| `data.availableColors`       | `AvailableColors?`                      | Tailwind color palette                           |
| `data.availableTextStyles`   | `AvailableTextStyles?`                  | Tailwind text style options                      |
| `data.metadata`              | `ManifestMetadata?`                     | Manifest version, build ID, content hash         |
| `data.capabilities`          | `CmsCapability[]?`                      | What the editor takes from a host (see below)    |

### `cms-state-changed`

Sent whenever editor state changes (editing mode, dirty counts, deployment, undo/redo):

| Field                             | Type                           | Description                       |
| --------------------------------- | ------------------------------ | --------------------------------- |
| `state.isEditing`                 | `boolean`                      | Whether edit mode is active       |
| `state.hasChanges`                | `boolean`                      | Whether any unsaved changes exist |
| `state.dirtyCount.text`           | `number`                       | Pending text changes              |
| `state.dirtyCount.image`          | `number`                       | Pending image changes             |
| `state.dirtyCount.color`          | `number`                       | Pending color changes             |
| `state.dirtyCount.bgImage`        | `number`                       | Pending background image changes  |
| `state.dirtyCount.attribute`      | `number`                       | Pending attribute changes         |
| `state.dirtyCount.seo`            | `number`                       | Pending SEO changes               |
| `state.dirtyCount.total`          | `number`                       | Total pending changes             |
| `state.deployment.status`         | `DeploymentStatusType \| null` | Current deployment status         |
| `state.deployment.lastDeployedAt` | `string \| null`               | ISO timestamp of last deployment  |
| `state.canUndo`                   | `boolean`                      | Whether undo is available         |
| `state.canRedo`                   | `boolean`                      | Whether redo is available         |
| `state.isSelecting`               | `boolean`                      | Whether Select Element is on      |
| `state.highlightsVisible`         | `boolean`                      | The outlines setting              |
| `state.canCreatePage`             | `boolean`                      | Whether New Page is offered       |
| `state.canDeletePage`             | `boolean`                      | Whether Delete Page is offered    |
| `state.hasSeo`                    | `boolean`                      | Whether the SEO editor is offered |
| `state.isDialogOpen`              | `boolean`                      | Whether a dialog or panel is open |

### `cms-page-navigated`

Sent when the manifest reloads after navigating to a different page:

| Field           | Type      | Description       |
| --------------- | --------- | ----------------- |
| `page.pathname` | `string`  | New page pathname |
| `page.title`    | `string?` | Page title        |

### `cms-element-selected`

Sent when the user picks an element with Select Element (the `selectElement` feature). Hovering sends nothing. Contains full element metadata from the manifest including `sourcePath`, `sourceLine`, `sourceSnippet`, `sourceHash`, `stableId`, `contentPath`, image/color/attribute data, and component instance info.

### `cms-element-deselected`

Sent when the picked element is let go: Escape, a click on empty space, leaving Select Element, or [`cms-deselect-element`](#cms-deselect-element) from the parent. No additional data.

### `cms-open-entry`

Sent when the parent set `openEntriesInParent` (see [`cms-set-features`](#cms-set-features)) and the user does something that edits an entry of a content collection: Edit Content, or in edit mode a click on the markdown body or on a field read from an entry's file (frontmatter text, image). The entry is the one whose file the field was read from; for a reference, the entry whose field holds it. Entries of data (JSON/YAML) and hidden collections stay editable in the page:

| Field              | Type     | Description                                                    |
| ------------------ | -------- | -------------------------------------------------------------- |
| `entry.collection` | `string` | Collection name, as the collection scan (and sidecar) names it |
| `entry.slug`       | `string` | Entry slug, as the collection scan (and sidecar) knows it      |
| `entry.sourcePath` | `string` | Entry file, relative to the project root                       |
| `entry.pathname`   | `string` | The page the entry was opened from                             |

### Inbound Messages (Parent → Iframe)

The parent window can send commands to the editor iframe using `postMessage`:

```typescript
const iframe = document.querySelector('iframe')

// Deselect the currently selected component
iframe.contentWindow.postMessage({ type: 'cms-deselect-element' }, siteOrigin)
```

The editor ignores every inbound message that does not come from its parent window on a listed host origin.

All inbound message types are exported as TypeScript interfaces:

```typescript
import type {
	CmsDeselectElementMessage,
	CmsInboundMessage,
	CmsOpenRedirectsMessage,
	CmsSaveResultMessage,
	CmsSetEditingMessage,
	CmsSetFeaturesMessage,
	CmsSetSelectModeMessage,
	CmsSetThemeMessage,
} from '@nuasite/cms'
```

#### `cms-deselect-element`

Deselects the currently selected component and closes the block editor. No additional data required.

#### `cms-open-redirects`

Opens the redirects manager, the same one the toolbar opens from Settings → Redirects, so a host can offer redirects in its own navigation. No additional data required. Ignored while `inlineEditing` is `false` or while the markdown editor or a side panel (color, attribute, background image) is open.

```typescript
iframe.contentWindow.postMessage({ type: 'cms-open-redirects' }, siteOrigin)
```

#### `cms-set-editing`, `cms-save`, `cms-discard`, `cms-undo`, `cms-redo`, `cms-set-select-mode`

The toolbar's actions, for a host that shows its own controls and hides the toolbar (`toolbar: false`, below).

An editor that takes them lists `host-controls` in `cms-ready`'s `data.capabilities` (and `theme` for `cms-set-theme`). An older one sends no list and ignores these messages, so a host shows its own controls, and sends `toolbar: false`, only when the list has `host-controls`; otherwise it leaves the editor's toolbar alone.

- `{ type: 'cms-set-editing', editing: true }` starts edit mode as Edit Page does; `editing: false` stops it as Done does, keeping unsaved edits. A message without a boolean `editing` is ignored.
- `{ type: 'cms-save' }` saves every pending edit and answers with `{ type: 'cms-save-result', success, updated, errors? }` (`errors` are the server's reasons, one per refused edit).
- `{ type: 'cms-discard' }` drops every pending edit at once. The toolbar asks first; the editor does not ask for a host, so **the host confirms** before it sends this.
- `{ type: 'cms-undo' }` and `{ type: 'cms-redo' }` step through the edit history while edit mode is on.
- `{ type: 'cms-set-select-mode', selecting: true }` enters Select Element as the toolbar menu does, `selecting: false` leaves it; ignored unless the `selectElement` feature is on. `cms-state-changed` reports it as `isSelecting`.

While a save runs, or a page or SEO request from the host's forms (below), `cms-save`, `cms-discard` and `cms-set-editing` are ignored, and a `cms-save` is answered with `{ success: false, updated: 0, errors: ['busy'] }`. A host disables its Save and Discard from sending `cms-save` until `cms-save-result` arrives. A save or discard the host sent shows no toast in the page (the toolbar's own still do): the host shows its own notice from `cms-save-result` and `cms-state-changed`.

Follow `cms-state-changed` for what to show: whether edit mode is on, how many edits are pending, whether undo and redo are possible.

#### `cms-open-create-page`, `cms-open-delete-page`, `cms-open-seo`, `cms-set-highlights`, `cms-next-change`

The rest of the toolbar, for a host with its own menu. An editor that takes them lists `host-actions` in `data.capabilities`. The editor opens its own dialogs, styled by the host's theme.

- `{ type: 'cms-open-create-page' }` opens New Page, `{ type: 'cms-open-delete-page' }` Delete Page for the page in the frame, `{ type: 'cms-open-seo' }` the SEO editor. Each is ignored where `cms-state-changed` says the page does not offer it (`canCreatePage`, `canDeletePage`, `hasSeo`), while a save runs, and while one of the editor's dialogs, editors or panels is open (`isDialogOpen`; opening a dialog again would reset its form). `cms-open-redirects` follows the same rule.
- `{ type: 'cms-set-highlights', visible: true }` shows the outlines of editable elements, `visible: false` hides them; kept in the editor's settings and reported as `highlightsVisible`. Outlines are drawn only in edit mode.
- `{ type: 'cms-next-change' }` scrolls to the next unsaved change; nothing happens without one, during a save or while comparing with the original.

#### Page and SEO forms in the host: `cms-create-page`, `cms-duplicate-page`, `cms-delete-page`, `cms-set-seo`

For a host that draws these forms itself instead of opening the editor's dialogs. The editor does the work through the site's dev server, as its dialogs do, and answers; it does not navigate, the host takes the frame to the `url` it gets back. An editor that takes them lists `host-pages` (layouts, slug check, create, duplicate, delete) and `host-seo` in `data.capabilities`. Each request may carry a `requestId`, which its answer repeats.

A delete and an SEO change carry the `pathname` of the page the user saw (`cms-ready`'s `data.pathname`, or the latest `cms-page-navigated`). The frame can move on between the user's confirmation and the request (a link in the page, a redirect), and SEO ids repeat from page to page, so the editor refuses a request whose `pathname` is not the page in the frame (a trailing slash aside) with `page-changed`.

- `{ type: 'cms-get-layouts' }` → `{ type: 'cms-layouts', layouts: [{ name, path }] }`.
- `{ type: 'cms-check-slug', slug }` → `{ type: 'cms-slug-checked', slug, normalized, exists }`: the address the page would get, and whether a page has it.
- `{ type: 'cms-create-page', title, slug?, layoutPath? }` creates a page under `src/pages`. `slug` may be nested (`blog/news`); the server normalizes it and derives it from `title` when left out. `layoutPath` is one of `cms-layouts`, or `null` for a page with no layout; left out, the page gets the site's first layout (none when the site has none). The answer comes once the new page responds.
- `{ type: 'cms-duplicate-page', slug, title?, source?, createRedirect? }` copies `source`, the pathname of one of the site's pages (`cms-ready`'s `pages`). Send it: without it the copy is of whatever page the frame shows when the request arrives.
- `{ type: 'cms-delete-page', pathname, redirectTo? }` deletes the page in the frame, never another one. With `redirectTo`, a path on the site, a redirect to it is added.
- All three answer `{ type: 'cms-page-result', action: 'create' | 'duplicate' | 'delete', success, url?, code?, error? }`. `url` is the new page, or after a delete `redirectTo` or `/`.
- `{ type: 'cms-set-seo', pathname, changes: [{ id, value }] }` changes SEO tags, each named by its `id` in `cms-ready`'s `seo` (`seo.title.id`, `seo.openGraph.image.id`, …; for `canonical` the value is its `href`). Only tags the page has can change, and only those written out in a source file (with a `sourcePath`): a computed one such as `<title>{title}</title>` in a layout answers `unavailable`. It answers `{ type: 'cms-seo-result', success, updated, seo?, code?, errors? }`, with `seo` holding the new values; the page then reloads with the changed source and sends a fresh `cms-ready`.

`code` says why a request failed:

- `busy`: a save or another of these requests runs, or one of the editor's dialogs, editors or panels is open (`isDialogOpen`; it may hold unsaved input for the page). `cms-set-seo` is also `busy` while the page has unsaved SEO changes from the editor's SEO dialog.
- `unavailable`: the page does not offer it (`canCreatePage`, `canDeletePage`, `hasSeo`), or the SEO tag is computed.
- `invalid`: a field is missing or malformed, or `layoutPath` is not one of the site's layouts.
- `exists`: a page already has the address, whatever file serves it (`news.astro`, `news.md`, `news/index.astro`, …).
- `not-found`: the source page or the SEO tag is not there.
- `page-changed`: the frame is no longer on the `pathname` the request names.
- `failed`: the server refused it or could not be reached (`error` has the reason).

`cms-layouts` and `cms-slug-checked` carry `code: 'failed'` and `error` when the server could not answer. A slug check that failed says nothing about the address: treat it as unknown, not free.

**What the host guarantees.** The editor runs these requests on the message alone, with no confirmation in the page, so the host's interface is where the user decides:

- Send create, duplicate, delete and set-seo only on the user's own action.
- Send `cms-delete-page` only after the user confirmed, in the host, the page its `pathname` names. When `cms-state-changed` reports unsaved edits (`hasChanges`), say so first: they go with the page.
- `cms-set-seo` writes at once. It is no pending edit: `cms-save`, `cms-undo` and `cms-discard` do not touch it, and no `cms-save-result` follows; `cms-seo-result` is its answer.
- A tag written out in a shared layout changes on every page that uses the layout, as in the editor's SEO dialog. A form labelled "this page" should say so when the tag's `sourcePath` is a layout.

#### `cms-set-theme`

Restyles the editor's own controls (toolbars, outlines, panels, dialogs) so they match the host; the site's own styles are not touched. `preset` names a built-in theme (`soft`, the default, `brutalist`, `minimal`, or `neutral`: near-black on white with small radii, meant for an editor shown inside a host's interface), and `theme` overrides its values. Colors are hex; a value of any other form is ignored, so nothing but these values reaches the editor's style sheet. `fontFamily` is a list of font names, each bare or wholly in quotes. Each `cms-set-theme` replaces the one before it (it applies over the static `cmsConfig` theme, not over what the host sent earlier), unlike `cms-set-features`, which merges. The theme lasts for the page, like the features.

```typescript
iframe.contentWindow.postMessage({
	type: 'cms-set-theme',
	preset: 'neutral',
	theme: {
		primary: '#18181B', // buttons, the active state
		secondary: '#18181B', // links and accents
		background: '#FFFFFF', // panels
		card: '#FFFFFF',
		text: '#09090B',
		textMuted: '#71717A',
		dark: '#18181B', // the floating controls over the page
		borderRadius: 'soft', // 'sharp' | 'soft' | 'rounded'
		shadowStyle: 'soft', // 'none' | 'soft' | 'brutalist'
		fontFamily: 'Inter, ui-sans-serif, system-ui, sans-serif',
	},
}, siteOrigin)
```

`cmsConfig.themePreset` and `cmsConfig.theme` in the integration options set the same values statically.

#### `cms-set-features`

Switches widget features on or off; `features` is merged into what was set before (`cmsConfig.features` in the integration options sets the same flags statically). Every flag is optional, and leaving one out keeps the widget's default behavior. The features last for the page: send them again after every `cms-ready`, which a full navigation inside the iframe sends anew.

```typescript
iframe.contentWindow.postMessage({
	type: 'cms-set-features',
	features: {
		selectElement: true,
		collectionManagement: false,
		openEntriesInParent: true,
	},
}, siteOrigin)
```

| Feature                | Default | Description                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `selectElement`        | `false` | Offers Select Element, which reports the clicked element with `cms-element-selected`                                                                                                                                                                                                                                 |
| `collectionManagement` | `true`  | The in-page collection browser. `false` hides it when collections are managed by the parent                                                                                                                                                                                                                          |
| `openEntriesInParent`  | `false` | Whatever edits an entry of a content collection posts `cms-open-entry` instead: Edit Content, the markdown body and entry fields in edit mode. Edit Page still edits the rest of an entry's page inline. New Page and the collection browser offer no new entry of such a collection, an entry's page no Delete Page |
| `inlineEditing`        | `true`  | `false` removes everything that edits: Edit Page, the markdown editor, New/Delete Page, SEO, redirects. `cms-ready`, `cms-page-navigated`, `cms-state-changed`, Select Element and (with `openEntriesInParent`) Edit Content keep working                                                                            |

`toolbar` (default `true`): `false` removes the floating toolbar, so the page shows no CMS controls of its own until the host starts edit mode, and then only what edits in place (outlines, the text toolbar, list item controls and the editors they open). The host drives the rest with `cms-set-editing`, `cms-save`, `cms-discard`, `cms-undo` and `cms-redo`, so a host that sends `toolbar: false` always offers its own way into edit mode. It takes effect only once a host has spoken: a message from the parent on a listed origin. A site opened on its own, or framed by a page whose origin it does not list, keeps the toolbar, even with `cmsConfig.features.toolbar: false`.

## Exports

```typescript
// Default export
import nuaCms from '@nuasite/cms'

// Schema helpers
import { n } from '@nuasite/cms'
import type {
	DateHints,
	ImageHints,
	NumberHints,
	TextareaHints,
	TextHints,
} from '@nuasite/cms'

// Media adapters
import { contemberMedia, localMedia, s3Media } from '@nuasite/cms'

// Types
import type { MediaItem, MediaStorageAdapter } from '@nuasite/cms'
import type {
	CmsManifest,
	CollectionDefinition,
	ComponentDefinition,
	FieldDefinition,
	FieldHints,
	ManifestEntry,
} from '@nuasite/cms'

// Utilities
import { getProjectRoot, scanCollections, setProjectRoot } from '@nuasite/cms'
import { findCollectionSource, parseMarkdownContent } from '@nuasite/cms'
```

## Hosts Outside Node

Some hosts evaluate a project's content config and render its Markdown outside Node, for example in a Cloudflare Worker. For them the package has entries that import no Node built-in:

| Entry                                       | What it exports                                                                                                                     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `@nuasite/cms/fields`                       | The schema helpers: `n`, `defineCmsCollection`, `FIELD_TYPES`, `isFieldType` and their types                                        |
| `@nuasite/cms` with the `workerd` condition | The same as `@nuasite/cms/fields`. A content config that imports `n` from the package root therefore works in such a host unchanged |
| `@nuasite/cms/remark`                       | `cmsRemarkPlugins`, `remarkDirective`, `remarkListDirective`                                                                        |
| `@nuasite/cms/rehype`                       | `rehypeCmsMarker`                                                                                                                   |

Each Markdown plugin function carries a portable module reference: a non-enumerable property keyed `Symbol.for('pletivo.portableModule')` with the value `{ module, export }`, for example `{ module: '@nuasite/cms/remark', export: 'remarkListDirective' }`. A host that cannot take the function across a process boundary imports `export` from `module` where it renders instead. The plugins take no options.

`package.json` declares `"nuasite": { "portableApi": 1 }` when the package has all of the above, so a host can refuse an older version before it tries to load one.

### Visual Editor Without the Astro Dev Server

`@nuasite/cms/editor-host` runs the inline editor's server side for a host that renders pages itself:

```ts
import { createEditorHost } from '@nuasite/cms/editor-host'

const host = await createEditorHost({
	root: '/project', // how the HTML's source annotations spell the project root
	fs, // a CmsFileSystem rooted there; every read and write goes through it
	parseAstro, // `parse` of an initialized @astrojs/compiler
	compileAstro, // see below: a save that leaves a .astro/.ts/.tsx file the build cannot parse is refused
	commit, // optional CmsCommit: fences editor writes against other writers
	media, // optional MediaStorageAdapter
	definitions, // optional EditorDefinitionsStore: keeps the start scan across starts
	editor: { src: editorBundleUrl, reloadUrl: '/_live' },
})

const html = await host.processPage(pagePath, renderedHtml, { revision })
const response = await host.fetch(request) // undefined → not an editor request
host.invalidate(['src/components/Card.astro']) // after a change made elsewhere
```

`compileAstro` compiles one component with the same compiler's `transform` and returns the code with its external source map, which the refusal uses to name the component's own line:

```ts
const compileAstro = async (source: string, filename: string) => {
	const { code, map } = await transform(source, {
		filename,
		sourcemap: 'external',
	})
	return { code, map }
}
```

- The rendered HTML must carry the Astro compiler's source annotations (`annotateSourceFile`). `processPage` marks the editable elements, records the page manifest and, with `editor`, injects `window.NuaCmsConfig`, the editor bundle and the reload client.
- `fetch` answers `/_nua/cms/*`, `/cms-manifest.json` and `/<page>.json` of a processed page.
- `processPage` returns before the page's source locations are resolved; `/<page>.json` waits for them. A host that answers before background work ends, such as a Worker, passes `waitUntil` (`{ revision, waitUntil: work => ctx.waitUntil(work) }`). The work is handed to it and gives the event loop a turn every 50 files, so a host sharing its thread with other work stays responsive while a large project is indexed. Without `waitUntil` the work does not yield. `waitUntil` must keep the work alive until it completes: the project's indexes are built once and shared, and a build cut off halfway leaves later pages waiting for it.
- A host whose thread that work would hold before the page's response is sent passes `sourcesOnDemand: true`. Nothing then runs past the response and `waitUntil` is not used: the page's `/<page>.json`, or the next `/_nua/cms/*` request, resolves the sources and waits for them. A `/_nua/cms/*` request reads page manifests, so it resolves every page left so far and waits for the resolutions other requests started. Its cost grows with the pages processed since the previous `/_nua/cms/*` request, less those whose `/<page>.json` was read. That work gives the event loop the same turns, so the host keeps the `fetch` that starts it alive until it settles (`ctx.waitUntil(host.fetch(request))`), for the same reason as `waitUntil`.
- Each host keeps its own caches and manifests, so one process can serve several projects.
- Before it serves anything, the host scans the project for its definitions: it parses every component and reads every collection entry. After an `invalidate`, the next use scans again only the part the changed files can affect: the components for a file under `componentDirs`, the collections for one under `contentDir`, under a directory a served collection loads from (such as a `glob` base outside `contentDir`) or in `src/content.config.*`, the colors and text styles for a `.css` file, and everything for `astro.config.*`. An `invalidate()` without paths scans everything. A host whose files are costly to read passes `definitions`, a store keyed by its revision of the files and by its build. The build matters because the definitions also depend on the package versions and on `componentDirs`, `contentDir` and `markComponents`.
  - `load()` looks up the files `fs` serves now. A hit returns `{ definitions }`, a fresh copy on each call, because the host changes what it gets in place; a host that keeps them as JSON parses them again. A miss returns `{ save }` for the key it looked up.
  - The scan reads `fs` after `load()` returned. So `fs` serves the revision `load()` looked up for the whole scan, or the host calls `invalidate` before `fs` serves changed files; otherwise a scan of newer files can be saved under the older key.
  - After a scan, the host calls that `save` with the whole definitions, as plain data, and does not wait for it: the parts it scanned and, for the rest, copies of them as they were loaded. A scan of some parts that ran beside a load of other parts is not saved. A write through `/_nua/cms/*` drops those copies, because the host is not told which files it changed: the next scan with a store then covers every part. An error from `save` is logged with `console.error`.
  - A load that an `invalidate` superseded while it ran still answers the requests waiting for it, so they do not wait for the files to settle. Each part of it is served only when no newer load has served that part, it is never saved, and the next use loads again.
  - A failed load is not kept: the next use loads again. This holds without a store too.
  - The `collections` overrides are laid over the loaded definitions, so they are not part of the key.
- With `commit`, a write based on a file that changed meanwhile is refused: `409` for a single operation, a per-change error for that file in a batch save.
- The reload client (`reloadClientScript`) opens a WebSocket to `reloadUrl`. On a message `{ "revision": "…" }` that differs from the page's revision, it dispatches a cancelable `nua:external-change` event on `window` and reloads the page unless the event was cancelled.
