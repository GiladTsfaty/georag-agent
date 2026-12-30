// Turning an agent result into HTML. All text from the answer is escaped first; the only HTML added is our own.

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// [3], [S2], [L1], or several in one: [1, S4, S13]
const MARKS = /\[((?:\s*(?:\d+|[SL]\d+)\s*,?)+)\]/g;

function inline(line, withMarks) {
  const html = esc(line).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  if (!withMarks) return html;
  return html.replace(MARKS, (_, inner) => '<span class="marks">' + inner.split(',').map((t) => t.trim()).filter(Boolean)
    .map((t) => (/^\d+$/.test(t)
      ? `<button type="button" class="mark pin-mark" data-pin="${t}" title="Show place ${t} on the map">${t}</button>`
      : `<button type="button" class="mark src-mark" data-cite="${t}" title="Read source ${t}">${t}</button>`))
    .join('') + '</span>');
}

/** Paragraphs and simple bullet lists; citation marks become buttons when withMarks is on. */
export function answerHtml(text, withMarks) {
  return String(text || '').trim().split(/\n{2,}/).map((block) => {
    const lines = block.split('\n').filter((l) => l.trim());
    if (lines.length && lines.every((l) => /^\s*[-•*]\s+/.test(l))) {
      return '<ul>' + lines.map((l) => `<li>${inline(l.replace(/^\s*[-•*]\s+/, ''), withMarks)}</li>`).join('') + '</ul>';
    }
    return `<p>${lines.map((l) => inline(l, withMarks)).join('<br>')}</p>`;
  }).join('');
}

export function modelName(id) {
  if (!id) return '';
  if (id.startsWith('anthropic/claude-haiku')) return 'Claude Haiku';
  if (id.startsWith('anthropic/claude-sonnet')) return 'Claude Sonnet';
  const name = id.split('/').pop().replace(/:free$/, '');
  return name.length > 28 ? name.slice(0, 26) + '…' : name;
}

export function cents(usd) {
  if (!usd) return '0¢';
  const c = usd * 100;
  return c < 0.01 ? '<0.01¢' : `${c < 1 ? c.toFixed(2) : c.toFixed(1)}¢`;
}

/** Paragraph text with the names the answer is about highlighted ([start, end] spans). */
export function highlighted(text, spans) {
  const s = String(text || '');
  const parts = [];
  let at = 0;
  for (const [a, b] of [...(spans || [])].filter((x) => Array.isArray(x) && x.length === 2).sort((x, y) => x[0] - y[0])) {
    if (a < at || b > s.length || a >= b) continue;
    parts.push(esc(s.slice(at, a)), `<mark>${esc(s.slice(a, b))}</mark>`);
    at = b;
  }
  parts.push(esc(s.slice(at)));
  return parts.join('');
}

/** Of an answer, only what a follow-up question needs (the server keeps nothing between questions). */
export function slimTurn(question, result) {
  const meta = result?.meta || {};
  return {
    query: question,
    response: {
      status: result?.status,
      meta: Object.fromEntries(['area', 'understood_as', 'search'].filter((k) => k in meta).map((k) => [k, meta[k]])),
      geo_locations: (result?.geo_locations || []).slice(0, 400).map((g) => ({ number: g.number, id: g.id, label: g.label })),
    },
  };
}
