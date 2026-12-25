const TEMPLATE_TEXT_ESCAPES: Record<string, string> = { '{': '&#123;', '}': '&#125;', '<': '&lt;' }

/**
 * Spell typed text so a template reads it as text. The editor's own markup stays:
 * the `<br>` and `{{cms:…}}` markers of a plain value, and the tags of an html
 * value, whose text the browser already wrote with `&lt;` for a typed `<`.
 */
export function escapeTemplateText(text: string, html: boolean): string {
	const markup = html ? /(<[^>]*>|\{\{cms:[^}]+\}\})/ : /(<br>|\{\{cms:[^}]+\}\})/
	return text
		.split(markup)
		.map((part, i) => i % 2 === 1 ? part : part.replace(/[{}<]/g, ch => TEMPLATE_TEXT_ESCAPES[ch] ?? ch))
		.join('')
}
