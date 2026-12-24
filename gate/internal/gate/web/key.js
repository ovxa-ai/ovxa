// The browser's own key. It is created here, marked non-extractable, and kept
// in the browser's storage: scripts can sign with it but can't read it.
const DB = 'ovxa-gate';
const enc = new TextEncoder();
export const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function open() {
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('k');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((ok, no) => {
      const t = db.transaction('k', mode);
      const r = fn(t.objectStore('k'));
      t.oncomplete = () => ok(r.result);
      t.onerror = t.onabort = () => no(t.error);
    });
  } finally { db.close(); }
}
export const load = () => tx('readonly', (s) => s.get('me'));
export const store = (v) => tx('readwrite', (s) => s.put(v, 'me'));
export const forget = () => tx('readwrite', (s) => s.delete('me'));

export async function create() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { priv: pair.privateKey, pub: b64(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}
export async function sign(key, purpose, id, nonce, detail) {
  const msg = enc.encode(['OVXA-GATE-1', purpose, location.host, id, nonce, detail].join('\n'));
  return b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.priv, msg));
}
export async function sha(text) { return b64(await crypto.subtle.digest('SHA-256', enc.encode(text))); }
export async function post(url, body, headers) {
  const r = await fetch(url, { method: 'POST', body: body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body), headers: headers || {}, credentials: 'same-origin', cache: 'no-store' });
  let j = {};
  try { j = await r.json(); } catch { /* an empty answer is an error below */ }
  if (!r.ok) throw Object.assign(new Error(j.error || 'failed'), { code: j.error || 'failed', status: r.status });
  return j;
}
