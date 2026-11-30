/**
 * Name of the `<meta>` that carries the revision a page was rendered from, injected by the editor host. In the head, so an
 * Astro View Transitions swap replaces it before `astro:after-swap`, when the editor asks for the new page's manifest.
 */
export const PAGE_REVISION_META = 'nuasite-cms-page-revision'
