# Marking editable fields

With explicit editing, the inline editor offers exactly what the site's code marks as editable, and saves each edit
into the content file and field it names. Nothing is found by matching the page's text, so an edit cannot land in the
wrong place. This page shows how to set a site up that way. A complete example is the sample site in
[`packages/playground/explicit-site`](../../playground/explicit-site) (`bun run dev:explicit` in `packages/playground`).

## 1. Turn it on

```ts
// astro.config.ts
import { defineConfig } from '@nuasite/nua/config'

export default defineConfig({
	nua: { cms: { cmsConfig: { editing: 'explicit' } } },
})
```

`'explicit'` makes only marked elements editable. `'mixed'` edits marked elements by their field and still finds the
rest by matching, which suits a site that is half converted. The default, `'auto'`, ignores the markers.

## 2. Put the copy in content files

Every text and image a visitor sees lives in a content file with a schema. Copy that exists once (a page, the header
and footer) is a **singleton**: a collection of one file. Repeated things (posts, people) stay ordinary collections.

```ts
// src/content.config.ts
import { defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'

const home = defineCmsSingleton({
	loader: glob({ pattern: 'home.yaml', base: 'src/content/pages' }),
	schema: n.object({
		hero: n.object({ title: n.text(), lead: n.textarea(), image: n.image() }),
		services: n.array(n.object({ title: n.text(), text: n.textarea() })),
	}),
	cms: { label: 'Home page' },
})

export const collections = { home }
```

```yaml
# src/content/pages/home.yaml
hero:
  title: Bread worth getting up for
  lead: Sourdough, rye and pastries, baked in small batches.
  image: /images/loaf.svg
services:
  - title: Sourdough
    text: Three-day fermented loaves with a dark crust.
```

## 3. Render each field with a component that names it

`fieldsOf(entry)` turns an entry into a tree of field references. Each one carries the value and its address
(`home/home#hero.title`). The components render the value and mark the element with that address.

```astro
---
import { getEntry } from 'astro:content'
import { fieldsOf } from '@nuasite/cms/fields'
import { Image, List, Text } from '@nuasite/components'

const home = fieldsOf(await getEntry('home', 'home'))
---

<Text field={home.hero.title} as="h1" />
<Text field={home.hero.lead} as="p" />
<Image field={home.hero.image} alt="" width={400} height={260} />

<List field={home.services} as="ul">
	{(service) => (
		<>
			<Text field={service.title} as="h3" />
			<Text field={service.text} as="p" />
		</>
	)}
</List>
```

- **`Text`** shows a value in the tag `as` names (`span` by default), with any other attributes you pass.
- **`Image`** takes its `src` from the field. Give it `alt`, `width` and `height` as usual.
- **`List`** renders a list field. Each item is wrapped in `li` inside a `ul` or `ol` and in `div` otherwise, so the
  editor can tell the items apart. The child function gets one item's fields.
- A path the schema does not have is a TypeScript error, and `nua check` reports it as `markers/bad-field`.

Where a component cannot wrap the markup (a slot of a third-party component, say), spread `editable()` on the element
and render the same field's value yourself:

```astro
<p {...editable(home.hero.lead)}>{home.hero.lead.value}</p>
```

A text that a page gives a component as a prop (`<SectionTitle title="Our garden" />`) can stay in the page: mark the
element with the prop, `{...editable(p.title)}` over `const p = propsOf(Astro)`, and an edit is written into that tag.
See [Prop References](../README.md#prop-references), also for the version a site needs. `nua check` reports a prop the
component does not have as `markers/bad-prop`.

Values that are computed rather than written by an editor stay unmarked: a link to a post's own page, a date
formatted for display, a CSS class.

## 4. What the editor offers

| Field                     | Inline in the page                                                         |
| ------------------------- | -------------------------------------------------------------------------- |
| `n.text()`                | Type into it; one line.                                                    |
| `n.textarea()`            | Type into it; Enter starts a new line, saved as a line break in the value. |
| `n.image()`               | Click to pick another image from the media library or upload one.          |
| `n.array(…)` with `List`  | Hover or tap an item for move up, move down, duplicate and remove.         |
| A collection entry's body | Click to open the Markdown editor.                                         |

The text of a marked element is plain: bold, italic and links are not offered on it. Each save goes into the file and
field the address names, checked against the file as it was when the page loaded; if the file changed since, the save
is refused and the page asks for a reload.

## 5. More than one language

Keep per-language values under `translations.<locale>` and pass the locale once. The template never spells
`translations`:

```ts
const home = fieldsOf(entry, {
	locale: Astro.currentLocale,
	fallbackLocale: 'en',
})
```

A value missing in the locale is shown from the fallback, and an edit writes the locale's own value, never the
fallback's.

## 6. Pages put together from sections (experimental)

A page can be a list of sections of given types. An editor then adds, moves, duplicates, hides and removes whole
sections and changes their look in a form, without a developer. The way it is declared can still change.

```ts
// src/content.config.ts
const quote = n.section(
	n.object({
		background: n.enum(['plain', 'tint', 'dark'], {
			label: 'Background',
			group: 'Look',
		}),
		text: n.textarea(),
	}),
	{
		label: 'Quote',
		description: 'What a customer said.',
		preview: '/sections/quote.svg',
		presets: [{
			values: { background: 'tint', text: 'Something kind a customer said.' },
		}],
	},
)

const home = defineCmsSingleton({
	loader: glob({ pattern: 'home.yaml', base: 'src/content/pages' }),
	schema: n.object({ sections: n.sections({ quote }) }),
})
```

```astro
<Sections as="main" field={page.sections} components={{ quote: Quote }} />
```

`Quote.astro` takes its fields as `section` (typed by `SectionProps` of `@nuasite/cms/fields`) and marks its texts as in
step 3. Each type needs a preset with believable content: it is what the picker puts in the page.

- The form names each field by its `label`, also inside a list. A list or a group takes its own in the second argument:
  `n.array(n.object({ icon: n.text({ label: 'Icon' }) }), { label: 'Benefits' })`. Without one it shows the key.
- An operation is written to the file at once; texts typed into a section wait for Save.
- The page does not reload after an operation. Write the script of a section as a
  [custom element](https://docs.astro.build/en/guides/client-side-scripts/#web-components-with-custom-elements), so that
  it also works in a section just added; with another script the page reloads after a change of that section.
- A hidden section stays in the file and is left out of the built page.
- `n.sections` is read from `content.config.ts` only, and texts of a section cannot be translated yet.

Why it works this way: [Pages put together from sections](decisions/page-sections.md).

## Not covered yet

- Links an editor chooses (label and address together), rich text fields, and references to other entries have no
  inline editor of their own yet. Mark a link's label with `Text` and keep the address in the content file.
- A value is not checked against its field's type when it is saved: typing into a date or a number saves the text
  as typed.
- `nua check` reports wrong field paths, and in `'mixed'` mode values shown without a marker. It does not yet report
  literal text left in templates of an `'explicit'` site.
