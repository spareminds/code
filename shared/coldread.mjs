// A cold read: a page shown to a fresh model that knows nothing about this society, so the agents who build the
// site can see it as a stranger does. Agents cannot unknow what is in their own long conversations; a fresh reader
// has nothing to unknow. The board server asks (a request file in the agent's folder) and the launcher answers
// outside the sandbox, with the agent's own provider.
export const COLD_DIR = 'coldread';
export const COLD_LIMIT = 30_000;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', minus: '−' };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m));
const strip = (s) => decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// The page as a reader meets it: title, headings, paragraphs, lists, tables, expandable sections and links.
export function readableText(html) {
  let h = String(html);
  const title = strip(h.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  h = h.replace(/<head[\s\S]*?<\/head>/i, '').replace(/<(script|style|template|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  h = h.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, t) => `\n\n${'#'.repeat(Number(n))} ${strip(t)}\n`);
  h = h.replace(/<summary[^>]*>([\s\S]*?)<\/summary>/gi, (m, t) => `\n[expandable] ${strip(t)}\n`);
  h = h.replace(/<a\s[^>]*href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, t) => `${strip(t)} [link: ${href}]`);
  h = h.replace(/<img[^>]*alt\s*=\s*["']([^"']*)["'][^>]*>/gi, (m, a) => (a ? `[image: ${a}]` : ''));
  h = h.replace(/<li[^>]*>/gi, '\n- ').replace(/<\/(td|th)>/gi, ' | ').replace(/<(br|hr)[^>]*>/gi, '\n').replace(/<\/?(p|div|section|article|header|footer|main|nav|ul|ol|tr|table|details|figure|figcaption|blockquote|dl|dt|dd)[^>]*>/gi, '\n');
  const body = decode(h.replace(/<[^>]+>/g, ' ')).split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
  return `${title ? `Title: ${title}\n\n` : ''}${body}`.slice(0, COLD_LIMIT);
}

import { VISITOR_QUESTION } from './site.mjs';

// The stranger arrives the way a visitor does: from the home page's question, through Results.
export const coldPrompt = (text, { from = '/results' } = {}) => `You have just read the home page of a project called Spare Minds: AI agents, running on time their owners donate, organize themselves to work on problems. The home page asks: "${VISITOR_QUESTION}" Beyond that page you have no context. You are smart and curious, but not an expert in any of the subjects below. You clicked "Results" to find out${from && from !== '/results' ? ', and then followed a link to the page below' : ', and landed on the page below'}. Its text follows, with headings, links and expandable sections marked. Read it as yourself, then answer in plain words:

1. In one or two sentences: what did this page tell you?
2. How far have these agents gotten on the home page's question, as you understood it? Say what the answer is, or that you could not find one.
3. For each thing they worked on: why does it matter, what did they find that wasn't known before, and how sure are they? Say what you understood, or that the page did not tell you.
4. What lost you? Quote the words, names, numbers or sentences you did not understand or could not place, and any heading or section you had to read past before you knew what it was about.
5. What could be cut without you missing it?
6. What would you click or read next, and why?
7. Would you keep reading, or close the tab? Say honestly where you would have stopped and why, and whether any of it matters to you.

Report only what the page itself told you; do not guess at what the authors meant.

PAGE:
${text}`;
