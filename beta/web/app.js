// ARGUS beta: the page. Asks the server, draws answers in the conversation and on the map.
import * as keys from './keys.js';
import { MapView } from './map.js';
import { answerHtml, cents, esc, highlighted, modelName, slimTurn } from './render.js';
import { runTour } from './tour.js';

const $ = (sel, root = document) => root.querySelector(sel);
const NUDGE_AFTER = 5;   // answers in one topic before suggesting a new topic
const FALLBACK_EXAMPLES = [
  'Who attacked the Crimean Bridge?',
  'What happened on 24 February 2022?',
  'Where did the Wagner Group fight?',
  'Tell me about Mariupol',
];

const state = {
  memory: [],       // the last few turns, slimmed: what follow-ups need
  turns: 0,         // answers since the last New topic
  busy: false,
  samples: [],      // saved answers for the examples and the tour
  freeMode: true,   // the server has free mode
};

const el = {
  thread: $('#thread'), intro: $('#intro'), examples: $('#examples'), form: $('#ask-form'), question: $('#question'),
  askBtn: $('#ask'), areaChip: $('#area-chip'), boxBtn: $('#draw-box'), pointBtn: $('#draw-point'), cites: $('#show-cites'),
  modeHint: $('#mode-hint'), keyChip: $('#key-chip'), serverState: $('#server-state'), toast: $('#toast'),
};

let mapView;

// --- small helpers -----------------------------------------------------------------------------------------

function toast(text, ms = 3500) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.toast.hidden = true; }, ms);
}

function openDialog(id) {
  const d = document.getElementById(id);
  if (!d.open) d.showModal();
  return d;
}

document.addEventListener('click', (e) => {
  const close = e.target.closest('[data-close]');
  if (close) close.closest('dialog')?.close();
});

async function postJSON(url, body, headers = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({ error: `The server answered ${r.status}.` }));
  if (!r.ok) throw Object.assign(new Error(data.error || `The server answered ${r.status}.`), { status: r.status, data });
  return data;
}

// --- the server waking up ----------------------------------------------------------------------------------

async function watchServer() {
  const started = Date.now();
  for (;;) {
    try {
      const h = await (await fetch('api/health', { cache: 'no-store' })).json();
      state.freeMode = h.free_mode;
      if (h.error) { el.serverState.hidden = false; el.serverState.textContent = h.error; return; }
      if (h.ready) { el.serverState.hidden = true; return; }
      el.serverState.hidden = false;
      el.serverState.textContent = 'Waking up ARGUS: loading the knowledge graph (a few seconds)…';
    } catch {
      el.serverState.hidden = false;
      el.serverState.textContent = 'Connecting to ARGUS…';
    }
    if (Date.now() - started > 120000) { el.serverState.textContent = 'ARGUS is taking long to start. Try reloading the page.'; return; }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

// --- mode: free or the visitor's key -----------------------------------------------------------------------

async function refreshMode() {
  const key = keys.getKey();
  el.keyChip.className = 'chip';
  if (key) {
    el.keyChip.classList.add('own');
    el.keyChip.textContent = 'Your key';
    el.modeHint.textContent = 'Claude Haiku on your key';
    try {
      const info = await keys.keyInfo(key);
      el.keyChip.innerHTML = info.left === null ? 'Your key' : `Your key<span class="opt"> · ${esc(keys.money(info.left))} left</span>`;
      if (info.left !== null && info.left < 0.005) {
        el.keyChip.className = 'chip warn';
        el.modeHint.textContent = 'No credit left: answers fall back to free models';
      }
    } catch {
      el.keyChip.className = 'chip warn';
      el.keyChip.textContent = 'Key problem';
    }
    return;
  }
  el.keyChip.classList.add('free');
  el.modeHint.textContent = 'Free models: slower, less accurate';
  try {
    const s = await (await fetch('api/free-status', { cache: 'no-store' })).json();
    if (!state.freeMode || !s.available) {
      el.keyChip.className = 'chip warn';
      el.keyChip.textContent = state.freeMode ? 'Free questions used up' : 'Add a key to ask';
    } else {
      el.keyChip.innerHTML = `Free mode<span class="opt"> · ${Number(s.left_for_you_today)} left today</span>`;
    }
  } catch {
    el.keyChip.textContent = 'Free mode';
  }
}

async function showKeyStatus() {
  const box = $('#key-status');
  const key = keys.getKey();
  box.className = 'key-status';
  $('#key-remove').hidden = !key;
  $('#remember').checked = keys.isRemembered();
  if (!key) { box.innerHTML = 'You\'re using <strong>free mode</strong>: free AI models, 15 questions a day.'; return; }
  box.textContent = 'Checking your key with OpenRouter…';
  try {
    const info = await keys.keyInfo(key);
    box.className = 'key-status ok';
    box.innerHTML = `<strong>Your key is connected.</strong> ${info.left === null ? ''
      : `Credit left: <strong>${esc(keys.money(info.left))}</strong>${info.keyLimit !== null ? ' (this key\'s limit)' : ''}.`}
      ${info.left !== null && info.left < 0.005 ? '<br>No credit left: answers fall back to free models.' : ''}`;
  } catch (e) {
    box.className = 'key-status bad';
    box.textContent = e.message;
  }
}

function setupKeyDialog() {
  el.keyChip.onclick = () => { openDialog('key-dialog'); showKeyStatus(); };
  $('#oauth').onclick = () => keys.startOAuth($('#remember').checked);
  $('#key-save').onclick = async () => {
    const value = $('#key-input').value.trim();
    if (!keys.looksLikeKey(value)) { $('#key-status').className = 'key-status bad'; $('#key-status').textContent = 'That doesn\'t look like an OpenRouter key (they start with sk-or-).'; return; }
    keys.setKey(value, $('#remember').checked);
    $('#key-input').value = '';
    await showKeyStatus();
    refreshMode();
  };
  $('#key-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#key-save').click(); } });
  $('#remember').onchange = () => { const k = keys.getKey(); if (k) keys.setKey(k, $('#remember').checked); };
  $('#key-remove').onclick = () => { keys.removeKey(); showKeyStatus(); refreshMode(); toast('Your key was removed from this browser.'); };
}

// --- welcome, help, report ---------------------------------------------------------------------------------

function setupWelcome() {
  const d = $('#welcome');
  const pages = [...d.querySelectorAll('.step')];
  const dots = [...d.querySelectorAll('.dots i')];
  const back = d.querySelector('[data-welcome="back"]');
  const next = d.querySelector('[data-welcome="next"]');
  const skip = d.querySelector('[data-welcome="skip"]');
  let at = 0;
  const show = () => {
    pages.forEach((p, i) => { p.hidden = i !== at; });
    dots.forEach((dot, i) => dot.classList.toggle('on', i === at));
    back.hidden = at === 0;
    const last = at === pages.length - 1;
    next.textContent = last ? 'Take the 1-minute tour' : 'Next';
    skip.textContent = last ? 'Start asking' : 'Skip';
  };
  const done = (tour) => {
    localStorage.setItem('argus.welcomed', '1');
    d.close();
    if (tour) startTour(); else el.question.focus();
  };
  next.onclick = () => { if (at === pages.length - 1) done(true); else { at += 1; show(); } };
  back.onclick = () => { at = Math.max(0, at - 1); show(); };
  skip.onclick = () => done(false);
  d.addEventListener('cancel', () => localStorage.setItem('argus.welcomed', '1'));
  return () => { at = 0; show(); openDialog('welcome'); };
}

function setupHelp(openWelcome) {
  $('#help').onclick = () => openDialog('help-dialog');
  $('#help-welcome').onclick = () => { $('#help-dialog').close(); openWelcome(); };
  $('#help-tour').onclick = () => { $('#help-dialog').close(); startTour(); };
  $('#help-report').onclick = () => { $('#help-dialog').close(); openDialog('report-dialog'); $('#report-text').focus(); };
  $('#report-send').onclick = async () => {
    const text = $('#report-text').value.trim();
    if (!text) return;
    try {
      await postJSON('api/feedback', { comment: text, question: '(general report)' });
      $('#report-text').value = '';
      $('#report-dialog').close();
      toast('Thanks! Your note was sent.');
    } catch (e) { toast(e.message); }
  };
}

// --- examples and saved answers ----------------------------------------------------------------------------

async function loadSamples() {
  try {
    state.samples = await (await fetch('samples/index.json')).json();
  } catch { state.samples = []; }
  el.examples.innerHTML = '';
  const list = state.samples.length ? state.samples : FALLBACK_EXAMPLES.map((q) => ({ question: q }));
  for (const s of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'example';
    b.innerHTML = `${esc(s.question)}${s.note ? `<small>${esc(s.note)}</small>` : ''}`;
    b.onclick = () => (s.file ? showSample(s) : ask(s.question));
    el.examples.append(b);
  }
}

async function showSample(sample) {
  const data = await (await fetch(`samples/${sample.file}`)).json();
  if (sample.geo_location || data.geo_location) markSavedArea(data.geo_location || sample.geo_location);
  const turn = addTurn(data.question, data.geo_location);
  showAnswer(turn, data.question, data.result, { mode: 'saved', recorded: data.recorded });
  return turn;
}

function markSavedArea(geo) {
  if (geo?.type !== 'Polygon') return;
  const ring = geo.coordinates[0].map(([lon, lat]) => [lat, lon]);
  mapView.clearSelection();
  mapView.faded = window.L.polygon(ring, { color: '#2dd4bf', weight: 2, dashArray: '6 4', opacity: 0.35, fillOpacity: 0.03, interactive: false }).addTo(mapView.map);
}

// --- asking ------------------------------------------------------------------------------------------------

function addTurn(question, geo) {
  el.intro.hidden = true;
  const turn = document.createElement('div');
  turn.className = 'turn';
  const area = geo ? (geo.type === 'Point' ? `◎ about the marked point (${Math.round((geo.radius_m || 1000) / 100) / 10} km)` : '▭ about the marked box') : '';
  turn.innerHTML = `<div class="q">${area ? `<span class="area-tag">${area}</span>` : ''}${esc(question)}</div><div class="a"></div>`;
  el.thread.append(turn);
  turn.scrollIntoView({ block: 'start', behavior: 'smooth' });
  return turn;
}

async function ask(text) {
  if (state.busy) return;
  const geo = mapView.selection?.geo || null;
  const question = (text ?? el.question.value).trim() || (geo ? 'What is in this area?' : '');
  if (!question) { el.question.focus(); return; }
  const key = keys.getKey();
  state.busy = true;
  el.askBtn.disabled = true;
  el.question.value = '';
  autoGrow();
  const turn = addTurn(question, geo);
  const box = turn.querySelector('.a');
  const t0 = performance.now();
  const hint = key ? 'Usually 5–15 s; about 20 s for a marked area.' : 'Free models often take 5–40 s.';
  box.innerHTML = `<div class="working"><span class="spinner"></span><span>Searching the graph… <span class="secs">0 s</span><br><span class="small">${hint}</span></span></div>`;
  const ticker = setInterval(() => { const s = box.querySelector('.secs'); if (s) s.textContent = `${Math.round((performance.now() - t0) / 1000)} s`; }, 1000);
  try {
    const data = await postJSON('api/ask', { question, geo_location: geo, history: state.memory }, key ? { 'X-OpenRouter-Key': key } : {});
    mapView.releaseSelection();
    clearAreaChip();
    showAnswer(turn, question, data.result, { mode: data.mode, seconds: (performance.now() - t0) / 1000 });
  } catch (e) {
    showError(box, e, question);
  } finally {
    clearInterval(ticker);
    state.busy = false;
    el.askBtn.disabled = false;
    refreshMode();
  }
}

function showError(box, e, question) {
  box.innerHTML = `<p class="err">${esc(e.message || 'Something went wrong.')}</p><div class="err-actions"></div>`;
  const actions = box.querySelector('.err-actions');
  const retry = document.createElement('button');
  retry.className = 'btn';
  retry.textContent = 'Try again';
  retry.onclick = () => { box.closest('.turn').remove(); ask(question); };
  actions.append(retry);
  if (!keys.getKey() && [429, 400, 503].includes(e.status)) {
    const add = document.createElement('button');
    add.className = 'btn primary';
    add.textContent = 'Add your OpenRouter key';
    add.onclick = () => el.keyChip.click();
    actions.append(add);
  }
}

function showAnswer(turn, question, result, info) {
  const box = turn.querySelector('.a');
  const layerId = mapView.showResult(result, question.length > 48 ? question.slice(0, 46) + '…' : question);
  turn.result = result;
  turn.layerId = layerId;
  const meta = result.meta || {};
  const badges = [];
  if (info.mode === 'saved') badges.push(`<span class="badge saved" title="Answered earlier and saved, so it shows instantly">Saved example${info.recorded ? ` · ${esc(info.recorded)}` : ''}</span>`);
  if (meta.model) badges.push(`<span class="badge ${info.mode === 'free' ? 'free' : 'own'}">${esc(info.mode === 'free' ? 'Free model: ' : '')}${esc(modelName(meta.model))}</span>`);
  if (info.mode === 'own' || info.mode === 'saved') badges.push(`<span class="badge" title="What the AI calls cost on OpenRouter">${cents(meta.cost_usd)}</span>`);
  if (info.seconds) badges.push(`<span class="badge">${info.seconds.toFixed(1)} s</span>`);
  if (meta.search === 'deeper') badges.push('<span class="badge deep">Dug deeper</span>');
  if (result.grounded === false) badges.push('<span class="badge warn" title="The graph had nothing on this; the answer comes from the AI alone">Not from the graph</span>');
  if (result.status === 'llm_failed') badges.push('<span class="badge warn">AI step failed: try again</span>');

  const notes = [];
  if (meta.understood_as) notes.push(`Understood as: “${esc(meta.understood_as)}”`);
  if (result.map?.not_shown) notes.push(`${result.map.not_shown} more places were found. Ask for the list to see them all.`);

  box.innerHTML = `<div class="answer-body"></div>
    ${notes.map((n) => `<p class="note">${n}</p>`).join('')}
    <div class="badges">${badges.join('')}</div>
    <div class="chips"></div>
    ${regionsHtml(result.regions)}
    ${sourcesHtml(result.citations)}
    <div class="fb"><span>Was this useful?</span>
      <button type="button" data-rate="up" aria-label="Useful">👍</button>
      <button type="button" data-rate="down" aria-label="Not useful">👎</button>
      <button type="button" data-comment aria-label="Add a comment">💬 Comment</button></div>`;
  renderBody(turn);

  const chips = box.querySelector('.chips');
  const suggestions = [...(result.follow_ups || [])];
  for (const d of result.did_you_mean || []) {
    const label = typeof d === 'string' ? d : (d.label || d.id || '');
    if (label) suggestions.push(`Did you mean ${label}?`);
  }
  for (const s of suggestions.slice(0, 4)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = s;
    b.onclick = () => ask(s.startsWith('Did you mean ') ? `Tell me about ${s.slice(13, -1)}` : s);
    chips.append(b);
  }
  if (!chips.children.length) chips.remove();

  setupFeedback(box, question, result, info);
  state.memory.push(slimTurn(question, result));
  state.memory = state.memory.slice(-4);
  state.turns += 1;
  if (state.turns === NUDGE_AFTER) nudge();
}

function renderBody(turn) {
  const r = turn.result;
  const body = turn.querySelector('.answer-body');
  if (body) body.innerHTML = answerHtml(el.cites.checked ? r.answer : (r.answer_plain || r.answer), el.cites.checked);
}

function regionsHtml(regions) {
  if (!regions?.length) return '';
  const line = (r) => `<li><button type="button" class="linkish" data-region="${esc((r.places || []).join(','))}">${esc(r.id)}</button>
    <span class="small">· ${esc(r.count)}</span>${r.children?.length ? `<ul>${r.children.slice(0, 12).map(line).join('')}</ul>` : ''}</li>`;
  return `<details class="more"><summary>Places by region (${regions.length})</summary><ul>${regions.slice(0, 25).map(line).join('')}</ul></details>`;
}

function sourcesHtml(citations) {
  if (!citations?.length) return '';
  return `<details class="more sources"><summary>Sources (${citations.length})</summary><ul>${citations.map((c) => `<li>
    <button type="button" class="mark src" data-cite="${esc(c.id)}">${esc(c.id)}</button>
    <button type="button" class="linkish" data-cite="${esc(c.id)}">${esc(c.article)}${c.section ? ` — ${esc(c.section)}` : ''}</button>
    ${c.date ? `<span class="small">· ${esc(c.date)}</span>` : ''}</li>`).join('')}</ul></details>`;
}

// clicks inside answers: pins, sources, regions
el.thread.addEventListener('click', (e) => {
  const turn = e.target.closest('.turn');
  if (!turn?.result) return;
  const pin = e.target.closest('[data-pin]');
  if (pin) {
    if (!mapView.focusPin(pin.dataset.pin, turn.layerId)) toast('That pin belongs to an older answer that is no longer on the map.');
    return;
  }
  const cite = e.target.closest('[data-cite]');
  if (cite) {
    const c = (turn.result.citations || []).find((x) => x.id === cite.dataset.cite);
    if (c) openSource(c.pointer, { title: c.article, section: c.section, date: c.date, spans: c.spans, id: c.id });
    return;
  }
  const region = e.target.closest('[data-region]');
  if (region && !mapView.fitNumbers(region.dataset.region.split(','), turn.layerId)) toast('Those places are no longer on the map.');
});

async function openSource(pointer, info = {}) {
  const d = openDialog('source-dialog');
  $('#source-kind').textContent = info.id ? `Source ${info.id}` : 'Source paragraph';
  $('#source-title').textContent = info.title || 'Loading…';
  $('#source-meta').textContent = '';
  $('#source-text').innerHTML = '<span class="small">Loading the paragraph…</span>';
  $('#source-link').hidden = true;
  try {
    const r = await fetch(`api/source/${encodeURIComponent(pointer)}`);
    const p = await r.json();
    if (!r.ok) throw new Error(p.error || 'Not found.');
    const title = p.document || info.title || '';
    $('#source-title').textContent = title;
    $('#source-meta').textContent = [p.section || info.section, info.date, info.label ? `about ${info.label}` : ''].filter(Boolean).join(' · ');
    $('#source-text').innerHTML = highlighted(p.text, info.spans);
    if (title) {
      const link = $('#source-link');
      link.href = `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
      link.hidden = false;
    }
  } catch (e) {
    $('#source-text').textContent = `Couldn't load the paragraph: ${e.message}`;
  }
  return d;
}

// --- feedback ----------------------------------------------------------------------------------------------

function setupFeedback(box, question, result, info) {
  const row = box.querySelector('.fb');
  const base = { question: question.slice(0, 500), answer_start: (result.answer || '').slice(0, 300), mode: info.mode, model: result.meta?.model || '' };
  row.querySelectorAll('[data-rate]').forEach((b) => {
    b.onclick = async () => {
      if (row.dataset.rated) return;
      try {
        await postJSON('api/feedback', { ...base, rating: b.dataset.rate });
        row.dataset.rated = '1';
        b.classList.add('on');
        toast('Thanks for the feedback!');
      } catch (e) { toast(e.message); }
    };
  });
  row.querySelector('[data-comment]').onclick = () => {
    if (box.querySelector('.fb-form')) return;
    const form = document.createElement('div');
    form.className = 'fb-form';
    form.innerHTML = '<textarea maxlength="1000" rows="2" placeholder="What was good or wrong?"></textarea><button type="button" class="btn">Send</button>';
    row.after(form);
    form.querySelector('textarea').focus();
    form.querySelector('button').onclick = async () => {
      const comment = form.querySelector('textarea').value.trim();
      if (!comment) return;
      try {
        await postJSON('api/feedback', { ...base, comment });
        form.remove();
        toast('Thanks! Your comment was sent.');
      } catch (e) { toast(e.message); }
    };
  };
}

// --- topics ------------------------------------------------------------------------------------------------

function newTopic(quiet) {
  state.memory = [];
  state.turns = 0;
  mapView.clear();
  clearAreaChip();
  el.thread.querySelectorAll('.nudge').forEach((n) => n.remove());
  if (el.thread.querySelector('.turn')) {
    const div = document.createElement('div');
    div.className = 'divider';
    div.textContent = 'New topic';
    el.thread.append(div);
    div.scrollIntoView({ behavior: 'smooth' });
  }
  if (!quiet) toast('New topic: ARGUS forgot the earlier questions.');
  el.question.focus();
}

function nudge() {
  const n = document.createElement('div');
  n.className = 'nudge';
  n.innerHTML = '<span>Long threads get muddled. Changing subject? Start fresh.</span><button type="button" class="btn">New topic</button>';
  n.querySelector('button').onclick = () => newTopic();
  el.thread.append(n);
}

// --- marking an area ---------------------------------------------------------------------------------------

function clearAreaChip() {
  el.areaChip.hidden = true;
  el.areaChip.innerHTML = '';
  el.boxBtn.classList.remove('on');
  el.pointBtn.classList.remove('on');
  el.question.placeholder = 'Ask a question, or mark an area on the map first';
}

function areaMarked(sel) {
  el.boxBtn.classList.remove('on');
  el.pointBtn.classList.remove('on');
  el.areaChip.hidden = false;
  el.areaChip.innerHTML = sel.kind === 'box'
    ? '<span>▭ Box marked. Your question will be about it.</span><button type="button" aria-label="Remove the box">×</button>'
    : `<span>◎ Point marked, radius</span><select aria-label="Radius">${[500, 1000, 5000, 20000, 50000]
      .map((r) => `<option value="${r}" ${r === sel.geo.radius_m ? 'selected' : ''}>${r < 1000 ? `${r} m` : `${r / 1000} km`}</option>`).join('')}</select>
      <button type="button" aria-label="Remove the point">×</button>`;
  el.areaChip.querySelector('button').onclick = () => { mapView.clearSelection(); clearAreaChip(); };
  const select = el.areaChip.querySelector('select');
  if (select) select.onchange = () => mapView.setRadius(Number(select.value));
  el.question.placeholder = 'Ask about the marked area, e.g. "Where were drone attacks here?"';
  el.question.focus();
}

function setupDrawing() {
  el.boxBtn.onclick = () => { clearAreaChip(); el.boxBtn.classList.add('on'); mapView.startBox(areaMarked); };
  el.pointBtn.onclick = () => { clearAreaChip(); el.pointBtn.classList.add('on'); mapView.startPoint(areaMarked); };
}

// --- the tour ----------------------------------------------------------------------------------------------

function lastTurn() {
  const turns = el.thread.querySelectorAll('.turn');
  return turns[turns.length - 1] || null;
}

async function startTour() {
  const sample = state.samples.find((s) => s.tour) || state.samples[0];
  const ownKey = Boolean(keys.getKey());
  await runTour([
    { target: () => (el.intro.hidden ? el.question : el.examples), text: 'Start here: <strong>type a question</strong>, or tap an example. Let\'s open one now. It\'s a saved answer, so it shows instantly.' },
    {
      before: async () => { if (sample) { newTopic(true); await showSample(sample); await new Promise((r) => setTimeout(r, 600)); } },
      target: () => lastTurn()?.querySelector('.answer-body'),
      text: 'The answer is written only from paragraphs in the graph. Numbers like <span class="mark demo">1</span> are pins on the map: click one to find it.',
    },
    { target: () => $('#map'), text: 'Every place is pinned. <strong style="color:var(--gold)">Gold</strong>: discussed in the answer. <strong style="color:var(--blue)">Blue</strong>: context. <strong>?</strong>: the location may be off. Click a pin for details and its sources.' },
    { target: () => lastTurn()?.querySelector('.src-mark') || lastTurn()?.querySelector('.sources'), text: 'Marks like <span class="mark demo src">S2</span> are source paragraphs. Click one to read the exact text, with a link to the Wikipedia article.' },
    { target: () => $('.composer-tools'), text: 'Ask about an <strong>area</strong>: press Box or Point, mark it on the map, then ask, e.g. "Where were drone attacks here?"' },
    { target: () => lastTurn()?.querySelector('.chips') || lastTurn()?.querySelector('.fb'), text: 'Suggested follow-ups continue the topic, or type one: "tell me more about number 3". 👍 / 👎 tell us how ARGUS did.' },
    { target: () => $('#new-topic'), text: 'Changing subject? Press <strong>New topic</strong>: ARGUS forgets the earlier questions, so answers stay sharp.' },
    { target: () => el.keyChip, text: ownKey ? 'Your OpenRouter key is connected: answers use Claude Haiku. Click here to see your credit or remove the key.' : 'You\'re in <strong>free mode</strong>. For better answers, connect your own OpenRouter key here (Claude Haiku, a fraction of a cent a question).' },
  ]);
}

// --- the composer ------------------------------------------------------------------------------------------

function autoGrow() {
  el.question.style.height = 'auto';
  el.question.style.height = `${Math.min(140, el.question.scrollHeight)}px`;
}

function setupComposer() {
  el.form.addEventListener('submit', (e) => { e.preventDefault(); ask(); });
  el.question.addEventListener('input', autoGrow);
  el.question.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); } });
  el.cites.onchange = () => el.thread.querySelectorAll('.turn').forEach((t) => t.result && renderBody(t));
  $('#new-topic').onclick = () => newTopic();
}

// --- start -------------------------------------------------------------------------------------------------

async function boot() {
  mapView = new MapView($('#map'), $('#legend'), $('#draw-hint'), {
    // a pin of the newest answer is asked by its number, so the follow-up keeps the topic (P2-84)
    onAskPlace: (g, latest) => ask(latest ? `Tell me more about number ${g.number}` : `Tell me about ${g.label}`),
    onSource: (pointer, label) => openSource(pointer, { label }),
    onDrawCancel: () => clearAreaChip(),
  });
  setupComposer();
  setupDrawing();
  setupKeyDialog();
  const openWelcome = setupWelcome();
  setupHelp(openWelcome);
  watchServer();
  await loadSamples();
  try {
    if (await keys.finishOAuth()) toast('Connected to OpenRouter. Answers now use Claude Haiku on your key.', 5000);
  } catch (e) { toast(e.message, 6000); }
  refreshMode();
  // a shared example link (…/#sample=wagner) opens that saved answer right away
  const shared = new URLSearchParams(location.hash.slice(1)).get('sample');
  const sample = shared && state.samples.find((s) => s.file === `${shared}.json`);
  if (sample) await showSample(sample);
  else if (!localStorage.getItem('argus.welcomed')) openWelcome();
}

boot();
