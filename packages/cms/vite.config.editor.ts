import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
	plugins: [tailwindcss()],
	build: {
		// dist/ also holds the JS that tsc emitted for the package's entry points.
		emptyOutDir: false,
		lib: {
			entry: 'src/editor/index.tsx',
			formats: ['es'],
			fileName: () => 'editor.js',
		},
		rolldownOptions: {
			output: {
				// One file: the editor reads `?hostOrigins=` from its own URL (`import.meta.url` in
				// `src/editor/post-message.ts`), which a split-off chunk would not carry.
				codeSplitting: false,
			},
		},
	},
	oxc: {
		jsx: {
			runtime: 'automatic',
			importSource: 'preact',
		},
	},
	resolve: {
		alias: {
			'react': 'preact/compat',
			'react-dom': 'preact/compat',
			'react/jsx-runtime': 'preact/jsx-runtime',
		},
	},
})
