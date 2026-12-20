# @nuasite/cms-studio

The standalone, batteries-included Nua CMS. One `bunx` process serves the
collections **admin UI** and the **`/cms/v1` API** for a project, on a single
origin — no build step, no host framework, no CORS.

```bash
bunx @nuasite/cms-studio --root . --content-dir src/content
# → http://127.0.0.1:4400
```

It is the standalone composition of the headless pieces:

- [`@nuasite/cms-sidecar`](../cms-sidecar) — the `/cms/v1` HTTP API, run in-process
  over `createCmsCore(createNodeFs(root))`.
- [`@nuasite/collections-admin`](../collections-admin) — the React admin SPA,
  prebuilt into `dist/spa/` and served as static assets.

Because the UI, the API and the project's `public/` assets share one origin,
`local`-adapter media previews (`/uploads/…`) just work.

## Usage

```
cms-studio [--root <dir>] [--port <port>] [--host <address>] [--allowed-hosts <a,b>] [--allowed-origins <a,b>] [--content-dir <dir>] [--components-dir <a,b>]
```

| Flag                | Default          | Meaning                                                                 |
| ------------------- | ---------------- | ----------------------------------------------------------------------- |
| `--root`            | `cwd`            | Project root (the site being edited).                                   |
| `--port`            | `4400`           | Listen port (`PORT` env also honoured).                                 |
| `--host`            | `127.0.0.1`      | Listen address. `0.0.0.0` opens it to the network (see below).          |
| `--allowed-hosts`   | none             | Other hosts a request may name (`CMS_ALLOWED_HOSTS` env also honoured). |
| `--allowed-origins` | none             | Other origins that may write (`CMS_ALLOWED_ORIGINS` env also honoured). |
| `--content-dir`     | `src/content`    | Content collections directory, relative to root.                        |
| `--components-dir`  | `src/components` | Comma-separated component dirs (MDX resolution).                        |

The API has no authentication and writes the project's files, so studio answers
this machine only by default. Open it to the network (`--host 0.0.0.0`) only behind
access control of your own.

A web page in your own browser is kept out too: on a loopback address studio only
answers a request that names `localhost`, `127.0.0.1`, `[::1]` or a host in
`--allowed-hosts` (no DNS rebinding), and refuses a write from a page on another origin
unless `--allowed-origins` lists it. The admin UI is served from studio's own origin, so
it needs nothing. Behind a forwarder that keeps its public host, list that host in
`--allowed-hosts`; see [`@nuasite/cms-sidecar`](../cms-sidecar) for the proxy cases.

## Media

Media defaults to the **`local`** adapter, writing to `<root>/public/uploads`.
Point it at a hosted backend with the same env vars the sidecar reads:

```bash
CMS_MEDIA_ADAPTER=s3 CMS_MEDIA_S3_BUCKET=… CMS_MEDIA_S3_REGION=… bunx @nuasite/cms-studio --root .
```

See [`@nuasite/cms-sidecar`'s `mediaFromEnv`](../cms-sidecar/src/media-from-env.ts)
for the full set (`contember` / `s3` / `local` / `none`).

## Programmatic use

```ts
import { createServer } from '@nuasite/cms-sidecar'
import { createStudioServer } from '@nuasite/cms-studio'

const studio = createStudioServer({ sidecar, spaDir, publicDir })
Bun.serve({ port: 4400, hostname: '127.0.0.1', fetch: studio.fetch })
```
