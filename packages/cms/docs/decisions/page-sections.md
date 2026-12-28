# Pages put together from sections

Status: experimental. The first two rollout steps are built. Applies to the explicit editing mode ([editable fields](../editable-fields.md)).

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
	{
		label: 'Quote',
		description: 'What a customer said.',
		preview: '/sections/quote.svg',
		presets: [{ values: { background: 'tint', text: '…' } }],
	},
)
// in the collection's schema
sections: n.sections({ hero, quote })
```

The page renders `<Sections field={page.sections} components={{ hero: Hero, quote: Quote }} />`. A component gets a typed `section` prop and marks its texts with `editable()` as any other. Look settings are ordinary closed choices, so the settings form comes from the schema and an editor cannot leave the design.

**Operations.** They use the existing field routes and the address `home/home#sections.2`:

| Editor does | Written to the file                  |
| ----------- | ------------------------------------ |
| Add         | preset values inserted at a position |
| Duplicate   | a copy inserted after the original   |
| Move        | the item moved to another position   |
| Hide / show | `hidden: true` set / the key deleted |
| Remove      | the item deleted                     |
| Settings    | the fields that were changed         |

Every write carries the hash of the file the page shows: read before that render was asked for, and moved on only by writes made from the page. If the file has changed since, the write is refused, which is what makes a position safe as an address: sections need no stable id. The YAML writer keeps the nodes of unchanged items, so a diff holds only the section concerned, and comments travel with it. Only lists declared with `n.sections` are written this way; every other list is written as before.

An operation is written to the file at once, like the operations on the items of a list, and does not wait for Save. Texts typed into a section do.

**The page does not reload.** A reload after each operation would lose the scroll position, an open panel and text somebody is typing. Instead:

1. The operation is done on the live page at the click: sections are moved, hidden or taken out, a copy is a clone, a new one a blank box.
2. It is written. Operations done meanwhile wait in a queue, each written against the hash the one before it returned. A refused write puts the page back and says why.
3. The page is asked for again. The new render is compared with the previous render, not with the live page, which the editor, unsaved edits and the page's own scripts have changed. Only sections that differ are replaced; the others stay as they are and take over the new CMS IDs.

The dev server reports the changed file too and would reload the page. Both its report and a host's (`reloadClientScript`) announce themselves with the cancelable `nua:external-change`, which the editor cancels for its own changes.

The page still reloads when that is the only way to a correct page: something around the sections changed as well, the server did not render the change within six seconds, or a changed section has a script that already ran and would miss the new element. A section whose script defines a custom element sets itself up wherever it is put, so that is the form to write section scripts in. A server that cannot be reached is no reason for one: the page stays and asks again. Undo survives a reload.

**Translations.** The structure is shared and texts are translated inside each section, under `translations.<locale>`, the convention entries already use. Moving or removing a section then applies to every language at once, and a section without a translation falls back to the default language. `fieldsOf` has to learn to read this one level deeper; this is not built yet.

**Undo.** Each operation is kept with its opposite: a move back, the removed section put in again, the old values of the changed fields. Undo is thus an ordinary operation with its own hash check, not an old copy of the list written over newer work. The last 30 steps are kept for the browser tab, with the hash of the file they left. Once the file has another one, somebody else changed it and the steps are dropped. Undo and Redo of the editor (buttons of a host, Cmd+Z) take back unsaved text first, then these steps. Comments inside a section that was removed do not come back with it.

**Addresses.** What a section type declares (`n.url`, `n.image`, a link in `n.markdown`) is checked like the same field elsewhere, and a refusal names the address and the field. An address that was in the file before the check stays: the section can be moved, copied, hidden and edited. The server also remembers the ones an operation took out, so an undo can bring them back. It does not take the browser's word for it. It keeps the latest 30 of each file, until the file is deleted or renamed. After a restart of the server they are forgotten, and such an undo is refused with the usual message.

**Hidden sections** never reach a built page. `Sections` leaves them out unless it is told that the page is for editing (`import.meta.env.DEV`, or `globalThis.__NUASITE_EDITABLE__` where the renderer is not Vite, [how a host sets it](../host-integration.md#changes-of-the-sites-files)). There they are rendered with `hidden`, and edit mode shows them faded.

**Keyboard.** Alt+F10 goes from a text to the bar of its section, arrows move along it, Escape goes back. Every operation is a button, so nothing depends on dragging.

**A type removed from code.** The page must not fail. The schema lets an unknown type through, visitors do not see it, and the editor shows a placeholder that can be moved, hidden or removed, but not edited or duplicated. The content stays in the file, so putting the type back restores the section. `nua check` should list such sections.

**Compatibility.** Everything is additive: a site without `n.sections` behaves as before. A page is moved over by hand, one at a time. Collections admin shows a section list read-only, and `nua check` predicts no "+ Add" in one. Other clients of the sidecar must show it read-only too.

## Inside a host

A host ([embedding the editor](../host-integration.md)) has a design of its own, and the controls must not look foreign in it.

**Built: the host's theme.** The bar, outline, picker, settings and undo notice use the theme variables only: colours (also a light `dark`), radius, shadow, font, and for the bar `controlSize` and `iconWeight`.

**Next step, not built: the `host-sections` capability.** Who draws what:

- The outline and the small bar at a section: always the editor, in the page, in the host's theme. A host drawing over the frame would lag behind scrolling and could not know what lies under it.
- The picker of section types and the settings panel: the host, when it asks for them. Otherwise the editor.

Messages, in the form the other capabilities use:

- `cms-set-features { sectionPanels: 'host' }`: a click on the bar's settings or plus opens nothing in the page and tells the host to open its own panel. `sectionBar: false` hides the bar too, for a host that offers the same actions in its panel.
- `cms-section-selected`, from the page: the list and index of the section, its type, label and `hidden`, the schema of its settings with their values, the types that can be added (label, description, preview, presets), and which operations are allowed now. It is sent again after each operation, also one refused. `cms-section-deselected` ends it.
- `cms-section-panel { panel: 'settings' | 'add', index }`, from the page: the user asked for a panel.
- `cms-section-move`, `-duplicate`, `-hide`, `-remove`, `-add`, `-set`, from the host, each with a request id and the revision of the selection it was made on, answered by `cms-section-result`. One made on an older selection is refused, as the same index may be another section by then. Undo is the existing `cms-undo`.

The host gets values and schemas, never file names, and everything goes through the same operations as the editor's own controls: the hash check, undo and the page without a reload come with them.

**Texts.** The words of the controls are in the editor's one English catalogue (`strings.ts`), and cannot be translated yet, as in the rest of the editor. Names of section types, their descriptions and field labels come from the site's config, so they are in the site's language. A host that draws the picker and the settings itself uses its own words there.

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

1. Built: the declaration, the reader, the write rules and `Sections`, marked experimental.
2. Built: the editor's bar, picker, settings and undo of several steps, with keyboard and phone, without reloads. Try it on one real page.
3. `host-sections`, so that a host can draw the picker and the settings.
4. The `nua check` rule for sections of a removed type. Then drop the experimental mark.
5. Translations inside sections, before the first multilingual site uses this.
6. Type declarations in files of their own (today the reader sees only `content.config.ts`), and the agent skill.
7. Drag and drop, live preview of settings.
8. Site-wide theme, then the page tree.
