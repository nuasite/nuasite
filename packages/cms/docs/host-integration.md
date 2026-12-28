# Embedding the editor in a host

A host is an application that shows a site with the CMS editor inside its own interface: a hosting
dashboard, or a partner's product that offers editing to its users. This page says what the host
owns, what stays in the page, how the two talk, and how the host makes the editor look like itself.
`src/host-demo.html` in the explicit sample site (`packages/playground/explicit-site`), served by
`src/pages/host/index.ts`, is a working example; open `/host/` while its dev server runs.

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
| Select Element                               | Toolbar menu                           | Host's button, `cms-set-select-mode`, `isSelecting` in `cms-state-changed`       |
| SEO, new, copied and deleted page            | Toolbar menu, dialogs in the page      | Host's own forms: `cms-create-page`, `cms-set-seo`, … (or the editor's dialogs)  |
| Outlines toggle, next change                 | Toolbar                                | Host's toggle and button: `cms-set-highlights`, `cms-next-change`                |
| Text, image, list item and component editing | In the page                            | In the page, styled by the host                                                  |
| Outlines of editable elements                | In the page                            | In the page, styled by the host                                                  |
| Activation (the floating button)             | Always shown when the editor is loaded | Gone: `toolbar: false`; the host decides when editing starts                     |

A site opened on its own, or in a frame whose origin it does not list, keeps the floating toolbar:
`toolbar: false` takes effect only with a host.

## The host API

All messages go through `postMessage` between the host and the frame.

The site names the hosts it accepts: `cmsConfig.hostOrigins` in its integration options, or the
`NUA_CMS_HOST_ORIGINS` environment variable of the process that runs it (a platform that starts the
site's dev server sets it there), or a platform that serves the editor script names them on that
script's URL (`cms-editor.js?hostOrigins=…`), which works whatever version of the integration the
site runs. Without a listed origin the editor sends no message and takes
none. With one, it takes a message only from its parent window on that origin, and posts only to
it. A host does the same in return: it takes a message only when `event.source` is its frame and
`event.origin` the site's origin, and posts to that origin, never to `'*'`. An editor that carries a
user's session should also be framed only where `frame-ancestors` allows.

From the editor to the host:

- `cms-hello` (as soon as the editor starts in a document, before the manifest loads):
  `capabilities`, what this editor takes from a host (`host-controls`, `theme`, `host-actions`,
  `host-pages`, `host-seo`).
  The host resets its state for the new document and sends its features and theme in reply. A site pins its own
  `@nuasite/cms`, so a host checks the list before it hides the toolbar or draws its own controls;
  an older editor sends no hello and no list, and keeps its own toolbar.
- `cms-ready` (when the manifest loads): page path and title, the site's pages, collections, SEO,
  and the same `capabilities`.
- `cms-state-changed`: edit mode on or off, pending edits by kind and in total, undo and redo
  availability, whether Select Element is on, the outlines setting, which of New Page, Delete
  Page and SEO this page offers, and whether a dialog or panel of the editor is open.
- `cms-page-navigated`, `cms-element-selected`, `cms-element-deselected`, `cms-open-entry`.
- `cms-save-result`, the answer to `cms-save`: success, how many edits were written, the server's
  reasons for each refused edit.

From the host to the editor:

- `cms-set-features`: `toolbar: false` removes the floating toolbar; `collectionManagement`,
  `openEntriesInParent`, `inlineEditing`, `selectElement` as before. A host that sends
  `toolbar: false` always offers its own way into edit mode: nothing in the page does any more.
- `cms-set-editing { editing }`, `cms-save`, `cms-discard`, `cms-undo`, `cms-redo`,
  `cms-set-select-mode { selecting }`: the toolbar's actions. The editor does not ask before a
  discard it is sent, so the host confirms first; and while a save runs the editor ignores another
  save, a discard and a mode change, so the host disables its Save and Discard until
  `cms-save-result` arrives. A save or discard the host sent shows no toast in the page: the host
  shows its own notice.
- `cms-set-theme { preset, theme }`: the look of the editor's controls (below).
- `cms-open-redirects`, `cms-deselect-element`: as before.
- `cms-open-create-page`, `cms-open-delete-page`, `cms-open-seo`, `cms-set-highlights { visible }`,
  `cms-next-change` (`host-actions`): the rest of the toolbar. The editor opens its own dialogs,
  styled by the host's theme, and only where `cms-state-changed` says the page offers them; not
  while a save runs, and not while one of its dialogs, editors or panels is open (`isDialogOpen`),
  so the host disables its menu meanwhile.
- `cms-get-layouts`, `cms-check-slug`, `cms-create-page`, `cms-duplicate-page`, `cms-delete-page`
  (`host-pages`) and `cms-set-seo` (`host-seo`): for a host that draws the page and SEO forms in
  its own interface, which keeps the page itself free of them. The editor does the work through the
  site's dev server and answers each request (`cms-layouts`, `cms-slug-checked`, `cms-page-result`,
  `cms-seo-result`); the host takes the frame to the new page. The host never names a file: a
  delete is always of the page in the frame, a copy only of one of the site's pages, an SEO change
  only of a tag the page has. A delete and an SEO change carry the `pathname` the user saw, and are
  refused (`page-changed`) once the frame is on another page. They wait (`busy`) while one of the
  editor's dialogs or panels is open. The editor asks the user nothing: the host sends these only
  on the user's own action, confirms a delete naming the page, and warns about unsaved edits first.
  An SEO change is written at once, outside Save, Undo and Discard.

## Changes of the site's files

A host that reloads the page itself uses `reloadClientScript`. Before a reload it dispatches the
cancelable event `nua:external-change` on the page's `window`, with the reported revision in
`detail.revision`; the CMS integration does the same before a reload by Vite. The editor cancels it for
a change it made itself on a page with sections, and shows the change in place.

`Sections` leaves hidden sections out of a page unless it is told that the page is for editing: by Vite's
`import.meta.env.DEV`, or by `globalThis.__NUASITE_EDITABLE__ = true`, which the CMS integration sets in a dev
server. A host that renders previews in another process sets it there itself, and never where pages for
visitors are rendered. Without it hidden sections cannot be shown again in the editor.

## Theming

The editor draws its controls in a shadow root, from CSS variables. A host sets them with
`cms-set-theme`, or a site with `cmsConfig.themePreset` and `cmsConfig.theme`:

- `preset`: `soft` (the default, for a site edited on its own), `brutalist`, `minimal`, and
  `neutral`, near-black on white with small radii, meant for an editor inside a host.
- `theme` overrides: colors as hex (`primary`, `secondary`, `background`, `card`, `text`,
  `textMuted`, `dark` for the floating controls over the page), `borderRadius` (`sharp`, `soft`,
  `rounded`), `shadowStyle` (`none`, `soft`, `brutalist`), `fontFamily`. For the bar over a section
  (experimental) also `controlSize` (`compact`, `regular`, `large`; at least 40px for a finger) and
  `iconWeight` (`light`, `regular`, `bold`). `dark` may be a light color: what is on it turns dark.

Only those values pass, and only in those forms: a host cannot inject other CSS into the editor,
and nothing it sends reaches the site's own styles. A partner matches its look with a preset and a
few colors; a font the site does not load falls back to the next one in the list. Each
`cms-set-theme` replaces the one before it.
