// The visitor's OpenRouter key. It lives only in this browser: in sessionStorage (gone when the tab closes), or in
// localStorage if the visitor ticks "Remember on this device". It is sent to the ARGUS server only inside a
// question (the X-OpenRouter-Key header), and the server never stores or logs it. Credit checks go from the
// browser straight to OpenRouter, so they don't pass through ARGUS at all.

const KEY = 'argus.key';
const OPENROUTER = 'https://openrouter.ai/api/v1';

export function getKey() {
  return sessionStorage.getItem(KEY) || localStorage.getItem(KEY) || '';
}

export function setKey(key, remember) {
  removeKey();
  (remember ? localStorage : sessionStorage).setItem(KEY, key.trim());
}

export function removeKey() {
  sessionStorage.removeItem(KEY);
  localStorage.removeItem(KEY);
}

export function isRemembered() {
  return Boolean(localStorage.getItem(KEY));
}

export function looksLikeKey(key) {
  return /^sk-or-[A-Za-z0-9_-]{10,200}$/.test(key.trim());
}

/** What OpenRouter says about this key: its credit limit and what's left of it. */
export async function keyInfo(key) {
  const r = await fetch(`${OPENROUTER}/key`, { headers: { Authorization: `Bearer ${key}` } });
  if (r.status === 401 || r.status === 403) throw new Error('OpenRouter did not accept this key.');
  if (!r.ok) throw new Error(`OpenRouter answered ${r.status}; try again in a moment.`);
  const data = (await r.json()).data || {};
  let accountLeft = null;
  try {   // the account's balance; some keys can't read it, which is fine
    const c = await fetch(`${OPENROUTER}/credits`, { headers: { Authorization: `Bearer ${key}` } });
    if (c.ok) {
      const d = (await c.json()).data || {};
      if (typeof d.total_credits === 'number') accountLeft = d.total_credits - (d.total_usage || 0);
    }
  } catch { /* not needed */ }
  const keyLeft = typeof data.limit_remaining === 'number' ? data.limit_remaining : null;
  const left = keyLeft !== null && accountLeft !== null ? Math.min(keyLeft, accountLeft) : (keyLeft ?? accountLeft);
  return { left, keyLimit: data.limit ?? null, freeTier: Boolean(data.is_free_tier) };
}

export function money(usd) {
  if (usd === null || usd === undefined) return '';
  return usd >= 1 ? `$${usd.toFixed(2)}` : usd >= 0.01 ? `$${usd.toFixed(2)}` : `${(usd * 100).toFixed(2)}¢`;
}

// --- "Connect with OpenRouter" (OAuth with PKCE: no password or secret ever reaches ARGUS) -----------------

function b64url(bytes) {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function startOAuth(remember) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  sessionStorage.setItem('argus.pkce', verifier);
  sessionStorage.setItem('argus.remember', remember ? '1' : '0');
  const callback = location.origin + location.pathname;
  // the new key is suggested a $2 credit limit and a name; the visitor can change both on OpenRouter's page
  location.href = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callback)}`
    + `&code_challenge=${b64url(new Uint8Array(digest))}&code_challenge_method=S256`
    + '&limit=2&key_label=ARGUS%20beta';
}

/** After OpenRouter sends the visitor back with ?code=..., trade the code for the visitor's new key. */
export async function finishOAuth() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  if (!code) return null;
  history.replaceState(null, '', location.pathname);
  const verifier = sessionStorage.getItem('argus.pkce');
  const remember = sessionStorage.getItem('argus.remember') === '1';
  sessionStorage.removeItem('argus.pkce');
  sessionStorage.removeItem('argus.remember');
  if (!verifier) throw new Error('The OpenRouter sign-in expired. Please connect again.');
  const r = await fetch(`${OPENROUTER}/auth/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
  });
  if (!r.ok) throw new Error('OpenRouter sign-in failed. Please connect again.');
  const { key } = await r.json();
  if (!key) throw new Error('OpenRouter sent no key. Please connect again.');
  setKey(key, remember);
  return key;
}
