/**
 * Name of the `<meta>` that carries the revision a page was rendered from, injected by the editor host. In the head, so an
 * Astro View Transitions swap replaces it before `astro:after-swap`, when the editor asks for the new page's manifest.
 */
export const PAGE_REVISION_META = 'nuasite-cms-page-revision'

/**
 * Attribute of the components' elements with the `renderHash` of their instances. On the elements themselves, so what the
 * user clicks says which render it is from, however new the manifest the editor has loaded since.
 */
export const RENDER_HASH_ATTRIBUTE = 'data-cms-render'
