# Pages put together from sections

Status: proposed, with a working prototype. Applies to the explicit editing mode ([editable fields](../editable-fields.md)).

## Problem

An editor can change what a page says, but not what it consists of. Adding a quote between two parts of a page, or giving one part a dark background, takes a developer. We want whole sections to be added, moved, duplicated, hidden and removed, and their look changed from a form, while the design stays in code. Out of scope: free pixel positioning, nesting deeper than a section and its list of items, and the older automatic mode.

## Decision

**Content format.** A page holds an ordered list. Each item names its `type`; the rest are that type's fields. The order in the file is the order on the page.

```yaml
sections:
  - type: hero
    background: tint
    title: Make the bowl you will eat from
  - type: quote
    text: I still drink from the crooked cup I made here.
    hidden: true
```

**Declaring a type.** In `content.config.ts`, beside the collection that uses it:

```ts
const quote = n.section(
	n.object({
		background: n.enum(['plain', 'tint', 'dark'], { group: 'Look' }),
		text: n.textarea(),
	}),
	{ label: 'Quote', description: 'What a customer said.', preview: '/sections/quote.svg', presets: [{ values: { background: 'tint', text: '…' } }] },
)
// in the collection's schema
sections: n.sections({ hero, quote })
```

The page renders `<Sections field={page.sections} components={{ hero: Hero, quote: Quote }} />`. A component gets a typed `section` prop and marks its texts with `editable()` as any other. Look settings are ordinary closed choices, so the settings form comes from the schema and an editor cannot leave the design.

**Operations.** They use the existing field routes and the address `home/home#sections.2`:

| Editor does | Written to the file |
| --- | --- |
| Add | preset values inserted at a position |
| Duplicate | a copy inserted after the original |
| Move | the item moved to another position |
| Hide / show | `hidden: true` set / the key deleted |
| Remove | the item deleted |
| Settings | the item's value replaced |

Every write carries the hash of the file the editor saw. If the file has changed since, the write is refused, which is what makes a position safe as an address: sections need no stable id. The YAML writer keeps the nodes of unchanged items, so a diff holds only the section concerned, and comments travel with it. This applies to every YAML list, not only to sections.

**Translations.** The structure is shared and texts are translated inside each section, under `translations.<locale>`, the convention entries already use. Moving or removing a section then applies to every language at once, and a section without a translation falls back to the default language. `fieldsOf` has to learn to read this one level deeper; the prototype does not have it.

**Undo.** The editor keeps the list as it was before the operation and the file's hash after it. Undo writes the old list back under that hash, so it can never overwrite someone else's change. The prototype takes back one step; a history of several is the same record in a stack.

**A type removed from code.** The page must not fail. The schema lets an unknown type through, visitors do not see it, and the editor shows a placeholder that can be moved, hidden or removed, but not edited or duplicated. The content stays in the file, so putting the type back restores the section. `nua check` should list such sections.

**Compatibility.** Everything is additive: a site without `n.sections` behaves as before. A page is moved over by hand, one at a time. Other clients of the schema (collections admin, sidecar consumers) do not know section lists yet and must show them read-only before a release.

## Alternatives rejected

- **A zod discriminated union.** It is the natural schema, but it fails the whole page on a removed type and has no place for a label, preview or presets.
- **Sections as MDX blocks in the page body.** The order would be code-like text: harder to edit safely, to validate and to translate.
- **One file per section, referenced from the page.** Reuse across pages is rarely needed, and one page change would touch several files. Shared sections can be added later as a type holding a reference.
- **A list of sections per language.** It works today through the fallback, but the languages drift apart with the first added section.
- **A stable id on every section.** Noise in the file that the hash makes unnecessary. Worth another look if several people are to edit one page at the same time.
- **Free styling (CSS values in content).** It breaks the design, and no change of the design could reach it.

## How an agent writes a new type

The convention is one type, one component, one preview: `src/sections/Quote.astro`, its declaration and `public/sections/quote.svg`. The instructions for the agent:

> Add a section type `<name>` for `<purpose>`. Reuse the look settings the other types have (`background`, `align`) with the same values, and add a new one only when the purpose needs it. Declare every text and image as a field, none in the component. Give each field a short label, and at least one preset with believable content. Handle empty optional fields and long texts. Use the site's colour and font variables only. Check the section on a phone and a desktop width, on each background, then run `nua check` and the build.

This should ship as a skill with the package. Nothing here generates types automatically.

## Beside this

**Site-wide colours and fonts.** One settings entry (`site/theme`) with a few closed choices or colours, written into CSS variables by the layout. Sections use only the variables, so `background: tint` follows the site. It needs a contrast check on save and is independent of sections.

**Page tree.** Pages become a collection with a `parent` and an `order`, rendered by one catch-all route; the menu is read from the tree. An editor can then create a page from a preset list of sections. Changing an address has to write a redirect, which the CMS already can. It depends on sections, because a new page needs something to be made of.

## Rollout

1. The declaration, the reader, the write rules and `Sections`, marked experimental.
2. The editor: toolbar, picker, settings, undo, with keyboard access. Try it on one real page.
3. Read-only section lists in the other clients, and the `nua check` rule. Then drop the experimental mark.
4. Translations inside sections, before the first multilingual site uses this.
5. Type declarations in files of their own (today the reader sees only `content.config.ts`), and the agent skill.
6. Drag and drop, live preview of settings, several steps of undo.
7. Site-wide theme, then the page tree.
