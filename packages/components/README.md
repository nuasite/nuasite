# @nuasite/components

Reusable [Astro](https://astro.build/) components optimized for sites connected to
[Nua Site](https://www.nuasite.com). The package currently ships:

- `Form`: Progressive enhancement for Nua Site form submissions with friendly UI states.
- `Image`: Ergonomic Cloudflare Image Transform helper that builds `/cdn-cgi/image/<options>/<src>` URLs and responsive `srcset`.
- `Video`: `<video>` with the defaults a site video needs, for `n.video()` field values.
- `Text`, `List`: render a collection field and mark it for the Nua CMS editor (see [Editable fields](#editable-fields)).

## Install

```bash
bun add @nuasite/components
```

The package targets Astro projects and expects `typescript@^5` to be available
in your workspace (peer dependency).

## Usage

### Form

```astro
---
import { Form } from '@nuasite/components'
---

<Form
  action="/contact"
  successMessage="Thanks—we'll be in touch!"
  submittingMessage="Sending..."
  errorMessage="Something went wrong."
/>
```

Pass either a `formId` issued by Nua Site, or a custom `action` URL. You
can override the default success, error, submitting, and retry copy via props.

### Responsive image (Cloudflare)

```astro
---
import { Image } from '@nuasite/components'
---

<Image
  src="https://cdn.nuasite.com/assets/www-mangoweb-cz/vakovako-3.webp"
  alt="Abstract architectural pattern with curved windows."
  widths={[480, 768, 1024, 1400, 1920]}
  sizes="(min-width: 1024px) 60vw, 100vw"
  transformOptions={{ fit: 'cover', dpr: 1.5 }}
/>
```

Key props:

- `widths`: Breakpoints used to build `srcset` (defaults provided).
- `sizes`: `sizes` attribute string; controls browser selection.
- `transformOptions`: Cloudflare transform params (quality, fit, dpr, format, etc.).
- `deliveryBase`: Override `/cdn-cgi/image` if you proxy through another path or domain.
- `allowedDomains`: Whitelist of hostnames that should be transformed. Leave empty to allow all; when set, non-matching hosts fall back to the original `src` with no transform.

Absolute `src` values keep their origin and prepend the transform path, e.g.
`https://cdn.nuasite.com/cdn-cgi/image/.../assets/file.webp`.

### Video

```astro
---
import { Video } from '@nuasite/components'
---

<Video src={entry.data.animation} autoplay loop class="w-full" />
```

`src` is used verbatim, so an `n.video()` value works whether it is a repository path or a CDN URL.
An `autoplay` video is always `muted` and `playsinline`, because browsers block autoplay with sound
and iOS plays inline only when asked. `preload` defaults to `auto` for autoplay and `metadata`
otherwise. Every other `<video>` attribute (`controls`, `loop`, `poster`, `width`, …) passes through.

### Editable fields

`Text`, `List` and the `field` prop of `Image` take field references from `fieldsOf(entry)` (`@nuasite/cms/fields`) and mark the element with the field's address, so the Nua CMS editor knows exactly which file and field it shows:

```astro
---
import { getEntry } from 'astro:content'
import { fieldsOf } from '@nuasite/cms/fields'
import { Image, List, Text } from '@nuasite/components'

const f = fieldsOf(await getEntry('home', 'home'))
---

<Text field={f.title} as="h1" class="text-4xl" />
<Image field={f.hero} alt="" />
<List field={f.features} as="ul">
  {(item) => <Text field={item.label} as="strong" />}
</List>
```

- `Text` renders the value in `as` (default `span`) with `data-nua-field="<collection>/<id>#<path>"`, and `data-nua-fallback="<locale>"` when the value is the fallback locale's. An absent value renders an empty element that still carries its address.
- `Text` also takes a prop of the component it is used in, so that a text given in a page's tag is edited there: `const p = propsOf(Astro)`, then `<Text field={p.title} as="h2" />`. For an element with something beside its text (an icon, a link to the heading) spread `editable(p.title)` on the element instead. See [Prop References](../cms/README.md#prop-references); it needs `@nuasite/nua` 0.73.0.
- `List` renders `as` (default `div`) with `data-nua-list`, and calls its child once per item with the item's field tree and its index. Each item is wrapped in `itemAs` (`li` inside `ul`/`ol`, `div` otherwise) carrying `data-nua-item="<list address>.<index>"`; `itemAs={false}` leaves the items unwrapped.
- `Sections` (experimental) renders a page's `n.sections` list, each section with the component of its type: `<Sections as="main" field={page.sections} components={{ hero: Hero }} />`. `as` is `div`, `main`, `section` or `article`. See [Pages put together from sections](../cms/docs/editable-fields.md#6-pages-put-together-from-sections-experimental).
- `Image` with `field` takes `src` from the field when `src` is not given (a path, or the `src` of an `image()` field) and adds `data-nua-field`.

## Types

TypeScript projects can import the component props to help with strongly typed
helper utilities:

```ts
import type { FormProps } from '@nuasite/components'

const defaults: FormProps = {
	formId: 'contact',
	successMessage: 'Success!',
}
```

`FormProps` ensures at least one of `formId` or `action` is provided at compile
time, catching configuration mistakes early.

## Local development

If you need to work on the components themselves:

```bash
cd packages/components
bun install
bunx tsx src/index.ts
```

During local testing you can import components directly via workspace links in
your Astro project to iterate quickly.
