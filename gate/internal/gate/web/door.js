import * as k from '/.ovxa/key.js';

const he = /^(he|iw)\b/i.test(navigator.language || '');
const words = he ? {
  title: 'הדלת הזאת סגורה', text: 'היא נפתחת רק למכשירים מוכרים, והמכשיר הזה עוד לא אחד מהם.',
  codeLabel: 'יש לך קוד כניסה?', codeGo: 'כניסה', askTitle: 'אין לי קוד', askLabel: 'השם שלך, כדי שיזהו אותך', askGo: 'שליחת בקשה',
  askedTitle: 'הבקשה נשלחה', askedText: 'מי שמנהל את המערכת צריך לאשר אותה. המספר הזה יופיע גם אצלו. אפשר להשאיר את העמוד פתוח, והוא ייכנס לבד.',
  badCode: 'הקוד לא נכון, או שכבר השתמשו בו.', slow: 'יותר מדי ניסיונות. אפשר לנסות שוב בעוד דקה.', other: 'זה לא הצליח. אפשר לנסות שוב.',
  sealed: 'הדפדפן הזה מוכר, אבל לא מהרשת הזאת. צריך קוד חדש.', cookies: 'הדפדפן חוסם עוגיות, ובלעדיהן אי אפשר להיכנס.', old: 'הדפדפן הזה לא יכול לשמור מפתח. אפשר לנסות בחלון רגיל, לא פרטי, או בדפדפן מעודכן.',
} : {
  title: 'This door is closed', text: 'It opens only for devices it knows, and this one isn’t known yet.',
  codeLabel: 'Have an entry code?', codeGo: 'Enter', askTitle: 'I don’t have a code', askLabel: 'Your name, so they know it’s you', askGo: 'Ask to get in',
  askedTitle: 'Request sent', askedText: 'Whoever runs this system has to approve it. They will see this same number. You can leave this page open and it will let you in by itself.',
  badCode: 'That code is wrong or was already used.', slow: 'Too many tries. Try again in a minute.', other: 'That didn’t work. Try again.',
  sealed: 'This browser is known, but not from this network. You need a new code.', cookies: 'This browser blocks cookies, and the door needs one.', old: 'This browser can’t keep a key. Try a normal, non-private window or an up-to-date browser.',
};
document.documentElement.lang = he ? 'he' : 'en';
document.documentElement.dir = he ? 'rtl' : 'ltr';
document.title = words.title;
for (const e of document.querySelectorAll('[data-t]')) e.textContent = words[e.dataset.t];
const $ = (id) => document.getElementById(id);
const show = (id) => { for (const m of ['wait', 'door', 'asked']) $(m).hidden = m !== id; };
const say = (w) => { $('msg').textContent = w; $('msg').hidden = !w; };
const joining = location.pathname === '/.ovxa/join';

const nonce = async () => (await k.post('/.ovxa/nonce')).nonce;

function enter() {
  // Two quick returns to this page mean the browser didn't keep the cookie.
  const now = Date.now(), last = JSON.parse(sessionStorage.getItem('ovxa') || '[]').filter((t) => now - t < 1e4);
  if (last.length >= 3) { sessionStorage.removeItem('ovxa'); show('door'); say(words.cookies); return; }
  sessionStorage.setItem('ovxa', JSON.stringify([...last, now]));
  // Loading the address again, and not reload(), so a form isn't sent twice.
  if (joining) location.replace('/'); else if (location.hash) location.reload(); else location.replace(location.href);
}
async function prove(me) {
  const n = await nonce();
  await k.post('/.ovxa/prove', { id: me.id, nonce: n, sig: await k.sign(me, 'prove', me.id, n, '') });
}
// Before the door is locked nobody is kept out, even if keeping a key failed.
async function skipped() {
  try { await k.post('/.ovxa/skip'); location.reload(); return true; } catch { return false; }
}
async function wait(me) {
  $('match').textContent = me.match; show('asked');
  for (;;) {
    await new Promise((r) => setTimeout(r, 4000));
    try { await prove(me); return enter(); } catch (e) {
      if (e.code === 'unknown') { await k.forget(); show('door'); return; }
    }
  }
}
async function join(code) {
  say('');
  try {
    const key = await k.create(), n = await nonce();
    const { id } = await k.post('/.ovxa/join', { key: key.pub, nonce: n, sig: await k.sign(key, 'join', '', n, code), code });
    await k.store({ ...key, id });
    history.replaceState(null, '', location.pathname);
    enter();
  } catch (e) { show('door'); say(e.code === 'bad-code' ? words.badCode : e.code === 'slow-down' ? words.slow : words.other); }
}

$('code').addEventListener('submit', async (ev) => { ev.preventDefault(); const b = ev.submitter; b && (b.disabled = true); await join($('c').value.trim()); b && (b.disabled = false); });
$('ask').addEventListener('submit', async (ev) => {
  ev.preventDefault(); say('');
  try {
    const key = await k.create(), n = await nonce(), name = $('n').value;
    const r = await k.post('/.ovxa/request', { key: key.pub, nonce: n, sig: await k.sign(key, 'request', '', n, name), name });
    const me = { ...key, id: r.id, match: r.match };
    await k.store(me);
    wait(me);
  } catch (e) { say(e.code === 'slow-down' ? words.slow : words.other); }
});

(async () => {
  let me;
  try { me = await k.load(); } catch { if (!await skipped()) { show('door'); say(words.old); } return; }
  const code = joining && location.hash.slice(1);
  if (code) return join(code);
  let why = '';
  if (me) {
    try { await prove(me); return enter(); } catch (e) {
      if (e.code === 'waiting') return wait(me);
      why = e.code;
    }
  }
  if (why !== 'sealed') {
    // Works only while the gate is learning, right after signing in to the system.
    try {
      const key = await k.create(), n = await nonce();
      const { id } = await k.post('/.ovxa/enroll', { key: key.pub, nonce: n, sig: await k.sign(key, 'enroll', '', n, ''), page: location.pathname + location.search });
      await k.store({ ...key, id });
      return enter();
    } catch (e) { if (e.code === 'not-signed-in') return location.reload(); }
  }
  if (!joining && await skipped()) return;
  show('door');
  if (why === 'sealed') say(words.sealed);
})();
