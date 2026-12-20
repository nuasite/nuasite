import html from '../../host-demo.html?raw'

/** The example host page (`src/host-demo.html`), served as it is: the site is embedded in it, not around it. */
export const GET = () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
