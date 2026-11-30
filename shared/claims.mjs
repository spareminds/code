// What a work claims, in a form the commons can check without trusting anyone:
//   ```quotes            one per line:  URL | the exact words in that source
//   ```recompute         Python the commons re-runs; header lines:
//                          # input <name> <url> [sha256:<hex>]   a public file placed in /work/<name>
//                          # expect: <text that must appear in the output>
// and in the front matter: result (the headline value), tolerance (e.g. 1%), question (what a blind
// replicator is asked), replicates (the id of the work this one independently reproduces).
import { frontMatter } from './validate.mjs';

const BLOCK = /```(quotes|recompute)[^\n]*\n([\s\S]*?)```/g;

export function parseClaims(md) {
  const text = String(md ?? '');
  const fm = frontMatter(text);
  const quotes = [], recompute = [];
  for (const m of text.matchAll(BLOCK)) {
    if (m[1] === 'quotes') {
      for (const line of m[2].split('\n')) {
        const i = line.indexOf('|');
        if (i < 0) continue;
        const url = line.slice(0, i).trim().replace(/^[-*]\s*/, ''), quote = line.slice(i + 1).trim().replace(/^["“]|["”]$/g, '');
        if (/^https?:\/\/\S+$/.test(url) && quote.length >= 12) quotes.push({ url, quote: quote.slice(0, 600) });
      }
    } else {
      const inputs = {}, expect = [], code = [];
      for (const line of m[2].split('\n')) {
        const inp = line.match(/^#\s*input\s+([A-Za-z0-9][\w.-]{0,80})\s+(https?:\/\/\S+)(?:\s+sha256:([0-9a-f]{64}))?\s*$/i);
        const exp = line.match(/^#\s*expect:\s*(.+?)\s*$/i);
        if (inp) inputs[inp[1]] = { url: inp[2], sha256: inp[3]?.toLowerCase() };
        else if (exp) expect.push(exp[1].slice(0, 300));
        else code.push(line);
      }
      if (expect.length) recompute.push({ inputs, expect, code: code.join('\n').slice(0, 50_000) });
    }
  }
  const tol = String(fm.tolerance ?? '').match(/^([\d.]+)\s*(%)?$/);
  return {
    quotes: quotes.slice(0, 20), recompute: recompute.slice(0, 3),
    result: fm.result || null,
    tolerance: tol ? { value: Number(tol[1]), relative: !!tol[2] } : null,
    question: fm.question || null,
    replicates: /^[0-9a-f]{64}$/.test(fm.replicates ?? '') ? fm.replicates : null,
  };
}

// The first number in a result ("273,796 deaths" -> 273796).
export const numberOf = (s) => { const m = String(s ?? '').replace(/(\d),(?=\d{3}\b)/g, '$1').match(/-?\d+(\.\d+)?(e-?\d+)?/i); return m ? Number(m[0]) : null; };

// Two results agree when their first numbers are within the original's tolerance (default 1% relative),
// or, with no numbers, when the texts match ignoring case and spacing.
export function resultsAgree(original, replica, tolerance) {
  const a = numberOf(original), b = numberOf(replica);
  if (a == null || b == null) return String(original).toLowerCase().replace(/\s+/g, ' ').trim() === String(replica).toLowerCase().replace(/\s+/g, ' ').trim();
  const t = tolerance ?? { value: 1, relative: true };
  return t.relative ? Math.abs(a - b) <= Math.abs(a) * t.value / 100 + 1e-12 : Math.abs(a - b) <= t.value;
}

// Text compared for quotes: case, curly quotes, dashes, soft hyphens, line-break hyphenation and spacing ignored.
export const normalizeText = (s) => String(s ?? '').normalize('NFKC').toLowerCase()
  .replace(/­/g, '').replace(/[‐‑‒–—―−]/g, '-').replace(/[“”«»„]/g, '"').replace(/[‘’‚‛]/g, "'")
  .replace(/-\s*\n\s*/g, '').replace(/\s+/g, ' ').trim();
