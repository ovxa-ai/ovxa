import * as k from '/key.js';
import { words } from '/words.js';

let lang = localStorage.getItem('lang') || (/^(he|iw)\b/i.test(navigator.language) ? 'he' : 'en');
let t, me, site = localStorage.getItem('site') || '', list, view, shown = '';
const $ = (id) => document.getElementById(id);
const dlg = $('dlg'), app = $('app');

// Every text on this page goes through el(), which never reads HTML. Names and
// paths come from strangers.
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [key, v] of Object.entries(props || {})) {
    if (key === 'class') e.className = v; else if (key.startsWith('on')) e.addEventListener(key.slice(2), v); else if (v !== false && v !== undefined) e.setAttribute(key, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}
const btn = (label, fn, cls) => el('button', { class: cls || '', type: 'button', onclick: async (ev) => {
  const b = ev.currentTarget; b.disabled = true;
  try { await fn(b); } catch (e) { problem(e); } finally { b.disabled = false; }
} }, label);
const ltr = (s) => el('bdi', { dir: 'ltr' }, s);

function ago(iso) {
  const m = Math.max(0, (new Date(view.now) - new Date(iso)) / 6e4);
  return m < 1 ? t.now : m < 60 ? t.min(Math.floor(m)) : m < 1440 ? t.hour(Math.floor(m / 60)) : t.day(Math.floor(m / 1440));
}
function problem(e) {
  const w = t.errs[e.code] || (e instanceof TypeError ? t.errs.offline : t.err);
  let p = document.querySelector(dlg.open ? '#dlg .err' : '#app .err');
  if (!p) { p = el('p', { class: 'err', role: 'alert' }); (dlg.open ? dlg : app).prepend(p); }
  p.textContent = w;
}
async function call(body) {
  const raw = JSON.stringify(body), { nonce } = await k.post('/nonce');
  return k.post('/api', raw, { 'X-Owner': me.id, 'X-Nonce': nonce, 'X-Sig': await k.sign(me, 'api', me.id, nonce, await k.sha(raw)) });
}
const act = async (body) => { const r = await call({ site, ...body }); await refresh(true); return r; };

function ask(title, text, kids, go, fn, cls) {
  dlg.replaceChildren(el('h1', {}, title), text ? el('p', { class: 'soft' }, text) : null, ...[kids].flat().filter(Boolean),
    el('div', { class: 'acts' }, fn && btn(go, fn, cls || 'main'), btn(fn ? t.cancel : t.done, () => dlg.close(), fn ? '' : 'main')));
  if (!dlg.open) dlg.showModal();
}
const copyBox = (text) => el('div', {}, el('div', { class: 'codebox', dir: 'ltr' }, text), el('div', { class: 'acts' }, btn(t.copy, async (b) => { await navigator.clipboard.writeText(text); b.textContent = t.copied; })));

const nameOf = (d) => d.label === '?' ? t.noname : d.label;
function deviceText(d, notes) {
  return el('span', { class: 'grow' }, el('bdi', {}, nameOf(d)), d.hasSeal && el('span', { class: 'tag' }, t.sealed),
    notes && d.notes.map((n) => el('span', { class: 'tag warn' }, t.notes[n] || n)),
    el('small', {}, ltr(d.browser), ' · ', t.how[d.how] || d.how, ' · ', ltr(d.lastIP), ' · ', ago(d.lastSeen)));
}
const ul = (items) => items.length ? el('ul', {}, items) : el('p', { class: 'soft' }, t.none);
const section = (title, text, ...kids) => el('section', {}, el('h2', {}, title), text && el('p', { class: 'soft' }, text), ...kids);

function lockDialog() {
  const boxes = view.devices.map((d) => [d, el('input', { type: 'checkbox', checked: true })]);
  const go = t.lockGo, count = () => boxes.filter(([, b]) => b.checked).length;
  ask(t.lockT, t.lockP, [view.machines.length ? el('p', { class: 'note' }, t.machinesWarn) : null,
    el('ul', {}, boxes.map(([d, b]) => el('li', {}, el('label', {}, b, deviceText(d, true)))))],
  go(count()), async () => { await act({ do: 'lock', ids: boxes.filter(([, b]) => !b.checked).map(([d]) => d.id) }); dlg.close(); });
  const main = dlg.querySelector('.acts .main');
  for (const [, b] of boxes) b.addEventListener('change', () => { main.textContent = go(count()); main.disabled = !count(); });
  main.disabled = !count();
}
function inviteDialog() {
  const n = el('input', { type: 'text', id: 'f1', maxlength: 80 });
  ask(t.inviteT, '', [el('label', { for: 'f1' }, t.inviteName), n], t.inviteGo, async () => {
    const r = await act({ do: 'invite', name: n.value });
    ask(n.value, t.inviteP, [copyBox(r.link), el('p', { class: 'soft' }, t.orCode), el('div', { class: 'codebox', dir: 'ltr' }, r.code)]);
  });
}
function windowDialog(path, from, note) {
  const p = el('input', { type: 'text', id: 'f1', dir: 'ltr', value: path || '' }), f = el('input', { type: 'text', id: 'f2', dir: 'ltr', value: from || '' });
  ask(t.windowAdd, t.windowsP, [el('label', { for: 'f1' }, t.windowPath), p, el('label', { for: 'f2' }, t.windowFrom), f],
    t.windowGo, async () => { await act({ do: 'window-add', path: p.value.trim(), from: f.value.trim(), name: note || '' }); dlg.close(); });
}

function draw() {
  const v = view, learning = v.mode === 'learning', quiet = Math.floor((new Date(v.now) - new Date(v.newestDeviceAt)) / 864e5);
  const num = (n, w) => el('div', {}, el('b', {}, n.toLocaleString(lang)), el('span', {}, w));
  app.replaceChildren(
    el('div', { class: `state ${v.mode}` },
      el('h1', {}, learning ? t.learningT : t.lockedT), el('p', {}, learning ? t.learningP : t.lockedP),
      el('div', { class: 'nums' }, num(v.devices.length, t.known), learning ? num(v.strangers, t.wouldBlock) : num(v.blocked, t.blocked), num(v.attacking, t.attacking)),
      learning && v.devices.length ? el('p', { class: 'soft' }, quiet >= 3 ? t.quiet(quiet) : t.early) : null,
      learning ? el('div', { class: 'acts' }, el('button', { class: 'main', type: 'button', disabled: !v.devices.length, onclick: lockDialog }, t.lockNow))
        : el('div', { class: 'acts' }, btn(t.learnAgain, () => ask(t.learnT, t.learnP, null, t.learnGo, async () => { await act({ do: 'learn' }); dlg.close(); })))),
    !v.directClosed ? el('div', { class: 'note' }, el('strong', {}, t.directT), el('p', {}, t.directP), btn(t.directGo, () => act({ do: 'direct-closed', yes: true }))) : '',
    v.requests.length ? section(t.requests, t.requestsP, ul(v.requests.map((q) => el('li', {}, el('span', { class: 'grow' }, el('bdi', {}, q.name), el('span', { class: 'tag' }, ltr(q.match)), el('small', {}, ltr(q.browser), ' · ', ltr(q.ip), ' · ', ago(q.at))),
      btn(t.approve, () => act({ do: 'approve', id: q.id }), 'main'), btn(t.deny, () => act({ do: 'deny', id: q.id })))))) : '',
    section(t.devices, '', ul(v.devices.map((d) => el('li', {}, deviceText(d, learning),
      btn(t.rename, () => { const n = el('input', { type: 'text', id: 'f1', maxlength: 80, value: d.label === '?' ? '' : d.label }); ask(t.rename, '', [el('label', { for: 'f1' }, t.inviteName), n], t.renameGo, async () => { await act({ do: 'rename', id: d.id, name: n.value }); dlg.close(); }); }, 'quiet'),
      btn(t.remove, () => ask(t.removeT(nameOf(d)), t.removeP, null, t.remove, async () => { await act({ do: 'remove', id: d.id }); dlg.close(); }), 'quiet bad')))),
    btn(t.invite, inviteDialog)),
    section(t.visitors, learning ? t.visitorsL : t.visitorsP, ul(v.visitors.slice(0, 25).map((x) => el('li', {}, el('span', { class: 'grow' }, ltr(x.ip), x.attack && el('span', { class: 'tag bad' }, t.attack[x.attack] || x.attack),
      el('small', {}, t.times(x.count), ' · ', ago(x.last), ' · ', ltr(x.paths.slice(-2).join('  ·  ')))))))),
    section(t.windows, t.windowsP, ul(v.windows.map((x) => el('li', {}, el('span', { class: 'grow' }, ltr(x.path), x.from ? el('small', {}, t.from, ltr(x.from)) : el('span', { class: 'tag bad' }, t.everyone)), btn(t.remove, () => act({ do: 'window-remove', id: x.id }), 'quiet bad')))),
      btn(t.windowAdd, () => windowDialog()),
      v.machines.length ? el('div', {}, el('h2', {}, t.suggest), ul(v.machines.slice(0, 15).map((m) => el('li', {}, el('span', { class: 'grow' }, ltr(m.path), el('small', {}, ltr(m.ip), ' · ', ltr(m.agent || '—'), ' · ', t.times(m.count))), btn(t.open, () => windowDialog(m.path, m.ip, m.agent)))))) : ''),
    v.ports ? section(t.ports, t.portsP, ul(v.ports.map((p) => el('li', {}, ltr(`${p.listen} → ${p.to}`))))) : '',
    section(t.events, '', ul(v.events.slice(0, 30).map((e) => el('li', {}, el('span', { class: 'grow' }, t.ev[e.what] || e.what, e.who ? ': ' : '', e.who ? el('bdi', {}, e.who === '?' ? t.noname : e.who) : '', /^copied/.test(e.what) && el('span', { class: 'tag bad' }, '!'),
      el('small', {}, ago(e.at), e.more ? ' · ' : '', e.more ? ltr(e.more.replace(/ \([a-z-]+\)$/, '')) : '', e.by ? ` · ${t.by} ` : '', e.by ? el('bdi', {}, e.by) : '')))))),
    section(t.owners, t.ownersP, ul(list.owners.map((o) => el('li', {}, el('span', { class: 'grow' }, el('bdi', {}, o.name), o.id === list.me && el('span', { class: 'tag' }, t.you), el('small', {}, ltr(o.browser))),
      list.owners.length > 1 && btn(t.remove, () => ask(t.removeT(o.name), '', null, t.remove, async () => { await act({ do: 'owner-remove', id: o.id }); dlg.close(); }), 'quiet bad')))),
    btn(t.ownerAdd, async () => { const r = await call({ do: 'owner-invite' }); ask(t.ownerAdd, t.ownerP, copyBox(`${location.origin}/#${r.code}`)); })),
  );
}

async function refresh(force) {
  list = await call({ do: 'sites' });
  if (!list.sites.some((s) => s.host === site)) site = list.sites[0].host;
  const next = await call({ do: 'view', site });
  view = next;
  const sel = $('site');
  sel.hidden = list.sites.length < 2;
  sel.replaceChildren(...list.sites.map((s) => el('option', { value: s.host, selected: s.host === site }, s.host + (s.requests ? ` (${s.requests})` : ''))));
  const sig = JSON.stringify([{ ...view, now: 0 }, list.owners.map((o) => o.id), lang, Math.floor(Date.now() / 6e4)]);
  if (force || sig !== shown) { shown = sig; draw(); }
}
function outside() {
  app.replaceChildren(el('h1', {}, t.outT), el('p', { class: 'soft' }, t.outP), el('div', { class: 'codebox', dir: 'ltr' }, 'ovxa-gate owner'));
}
function setLang() {
  t = words[lang]; document.documentElement.lang = lang; document.documentElement.dir = lang === 'he' ? 'rtl' : 'ltr'; $('lang').textContent = t.other;
}
$('lang').addEventListener('click', () => { lang = lang === 'he' ? 'en' : 'he'; localStorage.setItem('lang', lang); setLang(); if (view) draw(); else outside(); });
$('site').addEventListener('change', (e) => { site = e.target.value; localStorage.setItem('site', site); refresh(true).catch(problem); });

function become(code) {
  const n = el('input', { type: 'text', id: 'f1', maxlength: 60, autocomplete: 'name' });
  app.replaceChildren(el('h1', {}, t.ownT), el('label', { for: 'f1' }, t.ownName), n, el('div', { class: 'acts' }, btn(t.ownGo, async () => {
    const key = await k.create(), { nonce } = await k.post('/nonce');
    try {
      const { id } = await k.post('/own', { key: key.pub, nonce, sig: await k.sign(key, 'own', '', nonce, code), code, name: n.value });
      me = { ...key, id }; await k.store(me);
    } catch (e) { if (e.code === 'bad-code') { problem(e); document.querySelector('.err').textContent = t.badCode; return; } throw e; }
    history.replaceState(null, '', '/'); await refresh(true);
  }, 'main')));
}

(async () => {
  setLang();
  setInterval(() => { if (view && !document.hidden && !dlg.open) refresh().catch(() => {}); }, 5000);
  me = await k.load().catch(() => null);
  const code = location.hash.slice(1);
  if (code && !me) return become(code);
  if (!me) return outside();
  try { await refresh(true); } catch (e) {
    if (e.code !== 'not-owner') return problem(e);
    if (code) return become(code);
    return outside();
  }
})();
