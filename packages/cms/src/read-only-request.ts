/**
 * Set by a host that serves the site to someone who may only look at it (a read-only viewer, a share-link visitor).
 * Such a request gets no CMS manifest, and from the dev server no source read outside the root.
 * Any value counts: the header only takes access away, so a client that sends it harms only itself.
 */
export const READ_ONLY_REQUEST_HEADER = 'x-nua-read-only'
