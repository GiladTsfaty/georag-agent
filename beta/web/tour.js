// A short guided tour: dims the page, lights up one part at a time, and explains it.
// Each step: { target: () => Element | null, text, before?: async () => void }

export async function runTour(steps) {
  const root = document.getElementById('tour');
  const hole = root.querySelector('.tour-hole');
  const box = root.querySelector('.tour-box');
  const text = root.querySelector('.tour-text');
  const count = root.querySelector('.tour-count');
  const next = root.querySelector('[data-tour="next"]');
  const end = root.querySelector('[data-tour="end"]');
  let i = 0;
  let done = false;
  let current = null;

  const place = () => {
    const el = current;
    if (!el || !el.isConnected) {   // nothing to point at: center the box
      Object.assign(hole.style, { top: '50%', left: '50%', width: '0px', height: '0px' });
      Object.assign(box.style, { top: `${Math.max(12, innerHeight / 2 - 80)}px`, left: `${Math.max(12, innerWidth / 2 - 170)}px` });
      return;
    }
    const r = el.getBoundingClientRect();
    const pad = 6;
    Object.assign(hole.style, { top: `${r.top - pad}px`, left: `${r.left - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
    const bw = box.offsetWidth || 340;
    const bh = box.offsetHeight || 140;
    let top = r.bottom + 14;
    if (top + bh > innerHeight - 12) top = r.top - bh - 14;
    if (top < 12) top = Math.min(innerHeight - bh - 12, Math.max(12, r.top + 12));
    const left = Math.min(innerWidth - bw - 12, Math.max(12, r.left + r.width / 2 - bw / 2));
    Object.assign(box.style, { top: `${top}px`, left: `${left}px` });
  };

  const finish = () => {
    done = true;
    root.hidden = true;
    removeEventListener('resize', place);
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') finish(); };

  const show = async () => {
    if (i >= steps.length) { finish(); return; }
    const step = steps[i];
    next.disabled = true;
    if (step.before) { try { await step.before(); } catch { /* keep touring */ } }
    if (done) return;
    current = step.target ? step.target() : null;
    current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    count.textContent = `Tour · ${i + 1} of ${steps.length}`;
    text.innerHTML = step.text;
    next.textContent = i === steps.length - 1 ? 'Finish' : 'Next';
    next.disabled = false;
    setTimeout(place, 320);   // after scrolling
    place();
    next.focus();
  };

  next.onclick = () => { i += 1; show(); };
  end.onclick = finish;
  addEventListener('resize', place);
  document.addEventListener('keydown', onKey);
  root.hidden = false;
  await show();
}
