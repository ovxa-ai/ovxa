// Runs inside pages of the protected system. Every few minutes, and whenever
// the computer wakes up or changes networks, it proves the browser's key again.
(async () => {
  const k = await import('/.ovxa/key.js');
  let last = Date.now(), busy = false;
  async function renew(force) {
    if (busy || document.visibilityState !== 'visible' && !force) return;
    if (Date.now() - last < (force ? 5e3 : 24e4)) return;
    busy = true;
    try {
      const me = await k.load();
      if (me && me.id) {
        const { nonce } = await k.post('/.ovxa/nonce');
        await k.post('/.ovxa/prove', { id: me.id, nonce, sig: await k.sign(me, 'prove', me.id, nonce, '') });
        last = Date.now();
      }
    } catch { /* the next page load will handle it */ } finally { busy = false; }
  }
  setInterval(renew, 3e4);
  document.addEventListener('visibilitychange', () => renew());
  addEventListener('online', () => renew(true));
})();
