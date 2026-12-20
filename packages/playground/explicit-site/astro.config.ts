import { defineConfig } from '@nuasite/nua/config'

// A small site built the explicit way: every text and image a visitor sees lives in a content
// file with a schema, and the templates name the field they show. With `editing: 'explicit'`
// the inline editor offers only those fields and edits them by their address.
export default defineConfig({
	cacheDir: '.astro/cache',
	vite: { cacheDir: '.astro/vite' },
	nua: {
		cms: {
			cmsConfig: {
				editing: 'explicit',
				// The example host page at /host/ frames the site on its own origin.
				hostOrigins: ['self'],
			},
		},
	},
})
