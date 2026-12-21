import { defineCmsCollection, defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'

const link = () => n.object({ label: n.text(), href: n.url() })

/** Header and footer, shared by every page. */
const site = defineCmsSingleton({
	loader: glob({ pattern: 'site.json', base: 'src/content/site' }),
	schema: n.object({
		name: n.text(),
		nav: n.array(link()),
		footer: n.object({
			address: n.textarea(),
			phone: n.tel(),
			note: n.text(),
		}),
	}),
	cms: { label: 'Header and footer' },
})

/** The copy of the home page. */
const home = defineCmsSingleton({
	loader: glob({ pattern: 'home.yaml', base: 'src/content/pages' }),
	schema: n.object({
		hero: n.object({
			eyebrow: n.text(),
			title: n.text({ maxLength: 80 }),
			lead: n.textarea(),
			image: n.image(),
			cta: link(),
		}),
		services: n.object({
			title: n.text(),
			items: n.array(n.object({ title: n.text(), text: n.textarea(), icon: n.image() })),
		}),
		hours: n.object({
			title: n.text(),
			rows: n.array(n.object({ days: n.text(), time: n.text() })),
		}),
	}),
	cms: { label: 'Home page' },
})

/** People shown on the team page. */
const team = defineCmsCollection({
	loader: glob({ pattern: '*.json', base: 'src/content/team' }),
	schema: n.object({
		name: n.text(),
		role: n.text(),
		photo: n.image(),
		bio: n.textarea(),
		order: n.number().orderBy('asc'),
	}),
	cms: { label: 'Team' },
})

/** News posts: a list page and a page per post. */
const news = defineCmsCollection({
	loader: glob({ pattern: '*.md', base: 'src/content/news' }),
	schema: n.object({
		title: n.text(),
		date: n.date().orderBy('desc'),
		excerpt: n.textarea(),
		cover: n.image(),
	}),
	cms: { label: 'News' },
})

export const collections = { site, home, team, news }
