# Embedding the editor in a host

A host is an application that shows a site with the CMS editor inside its own interface: a hosting
dashboard, or a partner's product that offers editing to its users. This page says what the host
owns, what stays in the page, how the two talk, and how the host makes the editor look like itself.
`public/host/index.html` in the explicit sample site (`packages/playground/explicit-site`) is a
working example; open `/host/` while its dev server runs.

## What lives where

The page keeps only what has to sit on the site itself: editing in place. Everything that is a
decision about the whole site or the whole session belongs to the host, which already has a
navigation, a save state and a style of its own.

| Concern                                      | Today, in the page                     | With a host                                                                      |
| -------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------- |
| Starting and stopping edit mode              | Floating toolbar: Edit Page, Done      | Host's mode switch, `cms-set-editing`                                            |
| Save, discard, pending count                 | Floating toolbar                       | Host's bar, `cms-save` / `cms-discard`, state from `cms-state-changed`           |
| Undo, redo                                   | Keyboard only                          | Host's buttons, `cms-undo` / `cms-redo` (the keyboard still works)               |
| Page list, navigation                        | Toolbar menu                           | Host's page list from `cms-ready` (`pages`), navigation by setting the frame URL |
| Collections and entries                      | Collection browser in the page         | Host's collections view; `collectionManagement: false`, `openEntriesInParent`    |
| Redirects                                    | Toolbar menu, modal in the page        | Host's navigation opens it with `cms-open-redirects` (a host view later)         |
| SEO, media library, new and delete page      | Toolbar menu, panels in the page       | Stay in the page for now, opened from the host in a later step (see below)       |
| Text, image, list item and component editing | In the page                            | In the page, styled by the host                                                  |
| Outlines of editable elements                | In the page                            | In the page, styled by the host                                                  |
| Activation (the floating button)             | Always shown when the editor is loaded | Gone: `toolbar: false`; the host decides when editing starts                     |

## The host API

All messages go through `postMessage` between the host and the frame. The editor answers only its
parent window for anything that changes content; a host should equally check that a message comes
from its frame (`event.source === frame.contentWindow`).

From the editor to the host:

- `cms-ready` (on every full page load): page path and title, the site's pages, collections, SEO, and `capabilities`: what this editor takes from a host (`host-controls`, `theme`). A site pins its own `@nuasite/cms`, so a host checks the list before it hides the toolbar or draws its own controls; an older editor sends no list.
  The host sends its features and theme in reply, every time.
- `cms-state-changed`: edit mode on or off, pending edits by kind and in total, undo and redo
  availability.
- `cms-page-navigated`, `cms-element-selected`, `cms-element-deselected`, `cms-open-entry`.
- `cms-save-result`, the answer to `cms-save`: success, how many edits were written, the server's
  reasons for each refused edit.

From the host to the editor:

- `cms-set-features`: `toolbar: false` removes the floating toolbar; `collectionManagement`,
  `openEntriesInParent`, `inlineEditing`, `selectElement` as before.
- `cms-set-editing { editing }`, `cms-save`, `cms-discard`, `cms-undo`, `cms-redo`: the toolbar's
  actions.
- `cms-set-theme { preset, theme }`: the look of the editor's controls (below).
- `cms-open-redirects`, `cms-deselect-element`: as before.

Planned next, in the same form: `cms-open-seo`, `cms-open-media-library`, `cms-new-page` and
`cms-delete-page`, so the last menu items can move into the host too; then the toolbar code can
stop loading at all when a host says so.

## Theming

The editor draws its controls in a shadow root, from CSS variables. A host sets them with
`cms-set-theme`, or a site with `cmsConfig.themePreset` and `cmsConfig.theme`:

- `preset`: `soft` (the default, for a site edited on its own), `brutalist`, `minimal`, and
  `neutral`, near-black on white with small radii, meant for an editor inside a host.
- `theme` overrides: colors as hex (`primary`, `secondary`, `background`, `card`, `text`,
  `textMuted`, `dark` for the floating controls over the page), `borderRadius` (`sharp`, `soft`,
  `rounded`), `shadowStyle` (`none`, `soft`, `brutalist`), `fontFamily`.

Only those values pass, and only in those forms: a host cannot inject other CSS into the editor,
and nothing it sends reaches the site's own styles. A partner matches its look with a preset and a
few colors; a font the site does not load falls back to the next one in the list.

## Order of work

1. The editor: `toolbar: false`, the action messages, `cms-save-result`, `cms-set-theme` with the
   `neutral` preset. The example host page.
2. The hosting dashboard: hide the toolbar, put the mode switch, pending count, save and discard
   into its preview bar, send its own theme.
3. The rest of the menu (SEO, media, new and delete page) as host messages, then the dashboard's own
   views for them.
4. A host-only build of the editor that leaves the toolbar and menus out.
