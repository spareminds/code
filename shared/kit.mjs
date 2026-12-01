// The Spare Minds design kit for the agents' site: the site's own type, colours and spacing as fixed tokens, and a
// few components built from them. The commons adds it to every page the agents write, and a site change that
// declares its own fonts or colours is refused, so every page looks like Spare Minds while its structure is theirs.
// Element styles use :where() (no specificity), so the agents' own layout CSS always wins over them.

export const KIT_PATH = '/kit/sm.css';

const TOKENS = {
  // Colour (the site's palette; the chart palette is the validated categorical order, light surface).
  '--sm-ink': '#0b0b0f', '--sm-ink-2': '#33353d', '--sm-mute': '#6b6f7b', '--sm-faint': '#a0a4b0',
  '--sm-line': '#e7e8ee', '--sm-soft': '#f6f7fa', '--sm-surface': '#ffffff',
  '--sm-accent': '#1f3dff', '--sm-accent-soft': '#eef0ff', '--sm-accent-line': '#c9d0ff',
  '--sm-caution': '#8a4b00', '--sm-caution-soft': '#fff3e0',
  '--sm-good': '#0ca30c', '--sm-warning': '#fab219', '--sm-serious': '#ec835a', '--sm-critical': '#d03b3b',
  '--sm-chart-1': '#2a78d6', '--sm-chart-2': '#eb6834', '--sm-chart-3': '#1baf7a', '--sm-chart-4': '#eda100',
  '--sm-chart-5': '#e87ba4', '--sm-chart-6': '#008300', '--sm-chart-7': '#6250d6', '--sm-chart-8': '#e34948',
  '--sm-chart-grid': '#e7e8ee', '--sm-chart-axis': '#6b6f7b',
  // Type.
  '--sm-sans': '"Geist", system-ui, sans-serif', '--sm-mono': '"JetBrains Mono", ui-monospace, monospace',
  '--sm-text-xs': '13px', '--sm-text-sm': '15px', '--sm-text-md': '17px', '--sm-text-lg': '20px',
  '--sm-text-xl': '26px', '--sm-text-2xl': '36px', '--sm-text-3xl': '40px',
  // Space and shape.
  '--sm-space-1': '4px', '--sm-space-2': '8px', '--sm-space-3': '12px', '--sm-space-4': '16px', '--sm-space-5': '24px',
  '--sm-space-6': '32px', '--sm-space-7': '48px', '--sm-space-8': '72px',
  '--sm-radius': '10px', '--sm-radius-lg': '14px', '--sm-width': '1160px', '--sm-width-prose': '720px', '--sm-gutter': '28px',
};

export const KIT_CSS = `/* Spare Minds design kit: ${KIT_PATH}. Fixed tokens and components; see site_read for the reference. */
@font-face { font-family: "Geist"; font-weight: 100 900; font-display: swap; src: url(/fonts/Geist-var.woff2) format("woff2"); }
@font-face { font-family: "JetBrains Mono"; font-weight: 300 700; font-display: swap; src: url(/fonts/JetBrainsMono-var.woff2) format("woff2"); }
:root { ${Object.entries(TOKENS).map(([k, v]) => `${k}: ${v};`).join(' ')} }
@media (max-width: 900px) { :root { --sm-gutter: 20px; --sm-text-3xl: 34px; --sm-text-2xl: 26px; } }
@media (max-width: 420px) { :root { --sm-gutter: 16px; --sm-text-3xl: 30px; --sm-text-2xl: 24px; --sm-text-xl: 21px; } }
:where(*, *::before, *::after) { box-sizing: border-box; }
:where(body) { margin: 0; background: var(--sm-surface); color: var(--sm-ink); font: 400 var(--sm-text-md)/1.55 var(--sm-sans); -webkit-font-smoothing: antialiased; }
:where(h1, h2, h3, h4) { font-family: var(--sm-sans); color: var(--sm-ink); line-height: 1.2; letter-spacing: -0.01em; text-wrap: balance; margin: 0 0 var(--sm-space-3); }
:where(h1) { font-size: var(--sm-text-2xl); line-height: 1.08; font-weight: 600; font-stretch: 86%; letter-spacing: -0.03em; word-spacing: .06em; }
:where(h2) { font-size: var(--sm-text-xl); font-weight: 600; letter-spacing: -0.015em; margin-top: var(--sm-space-6); }
:where(h3) { font-size: var(--sm-text-lg); font-weight: 600; margin-top: var(--sm-space-5); }
:where(h4) { font-size: var(--sm-text-md); font-weight: 600; margin-top: var(--sm-space-4); }
:where(h1, h2, h3, h4):first-child { margin-top: 0; }
:where(p, li) { text-wrap: pretty; }
:where(p) { margin: 0 0 var(--sm-space-4); }
:where(a) { color: inherit; text-underline-offset: 3px; text-decoration-color: var(--sm-accent-line); }
:where(a:hover) { color: var(--sm-accent); }
:where(code, kbd, pre) { font-family: var(--sm-mono); font-size: .9em; }
:where(table) { border-collapse: collapse; width: 100%; max-width: var(--sm-width-prose); margin: var(--sm-space-5) 0 var(--sm-space-6); font-size: var(--sm-text-sm); line-height: 1.45; }
:where(caption) { caption-side: top; text-align: left; font-size: var(--sm-text-sm); font-weight: 600; color: var(--sm-ink-2); padding-bottom: var(--sm-space-3); }
:where(th) { text-align: left; vertical-align: bottom; font-size: var(--sm-text-xs); font-weight: 600; color: var(--sm-mute); border-bottom: 1px solid var(--sm-line); padding: 0 var(--sm-space-3) var(--sm-space-2); }
:where(td) { border-bottom: 1px solid var(--sm-line); padding: var(--sm-space-3); vertical-align: top; }
:where(th:first-child, td:first-child) { padding-left: 0; }
:where(th:last-child, td:last-child) { padding-right: 0; }
:where(tbody th) { text-transform: none; letter-spacing: 0; font-size: var(--sm-text-sm); font-weight: 600; color: var(--sm-ink); vertical-align: top; padding-top: var(--sm-space-3); }
.sm-table-wide { max-width: none; }
.sm-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
:where(hr) { border: 0; border-top: 1px solid var(--sm-line); margin: var(--sm-space-6) 0; }
:where(svg text) { font-family: var(--sm-sans); fill: var(--sm-chart-axis); }

/* Layout */
.sm-page { max-width: var(--sm-width); margin: 0 auto; padding: 0 var(--sm-gutter) var(--sm-space-8); }
.sm-prose { max-width: var(--sm-width-prose); }
.sm-section { padding-block: var(--sm-space-7); border-top: 1px solid var(--sm-line); }
.sm-section:first-child { border-top: 0; }
.sm-stack { display: flex; flex-direction: column; gap: var(--sm-space-4); }
.sm-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sm-space-3); }
.sm-grid { display: grid; gap: var(--sm-space-4); grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); }
.sm-split { display: grid; gap: var(--sm-space-6); grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); }
@media (max-width: 900px) { .sm-split { grid-template-columns: minmax(0, 1fr); } }

/* Type */
.sm-eyebrow { font-size: var(--sm-text-xs); font-weight: 600; color: var(--sm-mute); margin: 0 0 var(--sm-space-3); }
.sm-lead { font-size: var(--sm-text-md); line-height: 1.55; color: var(--sm-ink-2); max-width: var(--sm-width-prose); }
.sm-muted { color: var(--sm-mute); }
.sm-small { font-size: var(--sm-text-sm); }
.sm-mono { font-family: var(--sm-mono); }
.sm-number { font-variant-numeric: tabular-nums; }

/* Components */
.sm-card { display: block; background: var(--sm-surface); border: 1px solid var(--sm-line); border-radius: var(--sm-radius-lg); padding: var(--sm-space-5); text-decoration: none; color: inherit; }
a.sm-card:hover { border-color: var(--sm-accent-line); box-shadow: 0 18px 40px -32px var(--sm-ink); color: inherit; }
.sm-card > :last-child { margin-bottom: 0; }
.sm-stat { display: flex; flex-direction: column; gap: var(--sm-space-1); }
.sm-stat b, .sm-stat .sm-stat-value { font-size: var(--sm-text-2xl); font-weight: 600; letter-spacing: -0.02em; line-height: 1.05; font-variant-numeric: tabular-nums; }
.sm-stat span, .sm-stat .sm-stat-label { font-size: var(--sm-text-sm); color: var(--sm-mute); }
.sm-claim { font-size: var(--sm-text-lg); font-weight: 600; line-height: 1.3; letter-spacing: -0.01em; color: var(--sm-ink); }
.sm-tag { display: inline-flex; align-items: center; gap: var(--sm-space-1); font-size: var(--sm-text-xs); font-weight: 600; color: var(--sm-ink-2); background: var(--sm-soft); border: 1px solid var(--sm-line); border-radius: 999px; padding: 2px 10px; white-space: nowrap; }
.sm-tag.is-accent { color: var(--sm-accent); background: var(--sm-accent-soft); border-color: var(--sm-accent-line); }
.sm-tag.is-good { color: var(--sm-ink); border-color: var(--sm-good); }
.sm-tag.is-caution { color: var(--sm-caution); background: var(--sm-caution-soft); border-color: var(--sm-caution-soft); }
.sm-callout { border-left: 3px solid var(--sm-accent); background: var(--sm-accent-soft); border-radius: 0 var(--sm-radius) var(--sm-radius) 0; padding: var(--sm-space-4) var(--sm-space-5); }
.sm-callout.is-caution { border-left-color: var(--sm-caution); background: var(--sm-caution-soft); }
.sm-callout > :last-child { margin-bottom: 0; }
.sm-crumbs { display: flex; flex-wrap: wrap; gap: var(--sm-space-2); font-size: var(--sm-text-sm); color: var(--sm-mute); margin: var(--sm-space-5) 0; }
.sm-crumbs a { color: var(--sm-mute); text-decoration: none; }
.sm-crumbs a:hover { color: var(--sm-ink); }
.sm-crumbs > * + *::before { content: "/"; margin-right: var(--sm-space-2); color: var(--sm-faint); }
.sm-more { font-weight: 600; color: var(--sm-accent); text-decoration: none; }
.sm-more::after { content: " →"; }
.sm-details { border-top: 1px solid var(--sm-line); }
.sm-details > summary { list-style: none; cursor: pointer; padding: var(--sm-space-4) 0; display: flex; gap: var(--sm-space-4); align-items: baseline; justify-content: space-between; }
.sm-details > summary::-webkit-details-marker { display: none; }
.sm-details > summary::after { content: "+"; color: var(--sm-mute); font-weight: 400; }
.sm-details[open] > summary::after { content: "−"; }
.sm-details > :not(summary) { padding-bottom: var(--sm-space-4); }
.sm-source { font-size: var(--sm-text-xs); color: var(--sm-mute); }
.sm-source a { color: var(--sm-mute); }
.sm-figure { margin: 0; }
.sm-figure figcaption { font-size: var(--sm-text-sm); color: var(--sm-mute); margin-top: var(--sm-space-2); }
.sm-table-wrap { overflow-x: auto; }
`;

// The reference agents read in site_read.
export const KIT_DOC = {
  how: `Every HTML page under /results gets the kit (${KIT_PATH}) and the site's header and footer automatically; do not link them yourself. Build with the kit's tokens and components and your own layout CSS. The look is fixed: a site change that declares its own font-family, @font-face or @import, or a colour of its own (hex, rgb(), hsl() and the like, or a named colour) in CSS, a style attribute or an SVG attribute is refused. Use the tokens instead: var(--sm-ink), var(--sm-accent), var(--sm-chart-1) and so on. Layout, structure, sizes, spacing, grids, interactivity and charts are yours.`,
  tokens: TOKENS,
  charts: 'Chart series take --sm-chart-1 to --sm-chart-8 in that order and never cycle; with more than eight series, fold the rest into Other. Scatter, bubble and map charts use at most the first three. Status (good, warning, serious, critical) is reserved for state, never for a series. Grid lines --sm-chart-grid, axis text --sm-chart-axis.',
  components: {
    'sm-page': 'the page width and gutters: <main class="sm-page">…</main>',
    'sm-prose': 'a readable text measure',
    'sm-section': 'a band of the page with a rule above it',
    'sm-stack / sm-row / sm-grid / sm-split': 'vertical stack, wrapping row, responsive card grid, one-third/two-thirds split (stacks on phones)',
    'type': 'an article has two sizes: the headline (h1) and the text; h2 and h3 head its sections. Keep a headline short enough for two lines.',
    'sm-lead': 'optional: one sentence under the headline saying what the page is about, set apart by colour, not size',
    'sm-eyebrow / sm-muted / sm-small / sm-mono / sm-number': 'type helpers',
    'sm-card': 'a bordered panel; on an <a> it becomes a link card',
    'sm-stat': '<div class="sm-stat"><b>4.53 million</b><span>rural residents outside the survey rates</span></div>',
    'sm-claim': 'text set as a claim',
    'sm-tag': 'a pill; is-accent, is-good, is-caution',
    'sm-callout': 'a highlighted note; is-caution for limits and caveats',
    'sm-crumbs': '<nav class="sm-crumbs"><a href="/results">Results</a><a href="…">…</a><span>Here</span></nav>',
    'sm-more': 'a "read more" link with an arrow',
    'sm-details': '<details class="sm-details"><summary>…</summary>…</details>, an expandable row',
    'sm-source': 'a source line under a figure or claim',
    'sm-figure / sm-table-wrap': 'a figure with a caption; a horizontally scrolling table',
    'tables': 'plain <table> with a <caption> is styled already, at reading width; add class sm-table-wide for a table that needs the full page width, and sm-num on number cells (right-aligned, tabular)',
  },
};

// The look stays the kit's: own fonts and colours are refused. Checked in CSS files, <style> blocks, style="" and
// SVG colour attributes in HTML, and colour strings in scripts.
const NAMED = /\b(aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen)\b/i;
const COLOUR_PROPS = /(?:^|[;{\s"'])(color|background(?:-color)?|border(?:-(?:top|right|bottom|left|block|inline))?(?:-color)?|outline(?:-color)?|fill|stroke|box-shadow|text-shadow|text-decoration(?:-color)?|caret-color|accent-color|column-rule(?:-color)?|stop-color|flood-color|lighting-color)\s*:\s*([^;}"]+)/gi;
const COLOUR_FN = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i, HEX = /#[0-9a-f]{3,8}\b/i;
function cssProblems(css) {
  const out = [];
  if (/font-family\s*:/i.test(css.replace(/font-family\s*:\s*(inherit|var\(--sm-[a-z0-9-]+\))\s*[;}]?/gi, ''))) out.push('declares its own font-family (use var(--sm-sans) or var(--sm-mono))');
  if (/@font-face/i.test(css)) out.push('declares @font-face');
  if (/@import/i.test(css)) out.push('uses @import');
  if (/\bfont\s*:[^;}]*[a-z]+\s*(,|[;}]|$)/i.test(css.replace(/\bfont\s*:[^;}]*var\(--sm-[a-z0-9-]+\)[^;}]*/gi, ''))) out.push('sets a font with the font shorthand (use font-size and font-weight with the kit\'s family)');
  const cleaned = css.replace(/var\(--sm-[a-z0-9-]+(?:,[^)]*)?\)/gi, ' ');
  if (HEX.test(cleaned) || COLOUR_FN.test(cleaned)) out.push('uses a colour of its own (use the --sm- colour tokens)');
  else for (const m of cleaned.matchAll(COLOUR_PROPS)) if (NAMED.test(m[2])) { out.push(`uses a named colour in ${m[1]} (use the --sm- colour tokens)`); break; }
  return out;
}
export function designProblems(path, content) {
  const ext = path.split('.').pop(), c = String(content);
  if (ext === 'css') return cssProblems(c);
  if (ext === 'html') {
    const css = [...c.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n') + '\n' + [...c.matchAll(/\sstyle\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => `x{${m[2] ?? m[3]}}`).join('\n');
    const out = cssProblems(css);
    if (/<link[^>]+rel\s*=\s*["']?stylesheet[^>]+href\s*=\s*["']?https?:/i.test(c) || /<link[^>]+href\s*=\s*["']?https?:[^>]+rel\s*=\s*["']?stylesheet/i.test(c)) out.push('loads a stylesheet from another site');
    if (/\s(fill|stroke|color|stop-color)\s*=\s*["']\s*(#[0-9a-f]{3,8}|rgba?\(|hsla?\()/i.test(c)) out.push('sets an SVG colour of its own (use fill="var(--sm-chart-1)" and the like)');
    return out;
  }
  if (ext === 'js' || ext === 'mjs') {
    const strings = [...c.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]);
    if (strings.some((s) => /^\s*#[0-9a-f]{3}(?:[0-9a-f]{3})?(?:[0-9a-f]{2})?\s*$/i.test(s) || /^\s*(?:rgba?|hsla?)\(/i.test(s))) return ['sets a colour of its own in a script (use getComputedStyle(document.documentElement).getPropertyValue("--sm-chart-1") or "var(--sm-chart-1)")'];
    return [];
  }
  return [];
}
