// A real attack on real, outdated software, before and after locking the gate.
// Everything runs on this computer. The "attacker" is a container, so it comes
// from another network. Needs Docker, Go, openssl and Playwright.
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const here = path.dirname(fileURLToPath(import.meta.url)), work = path.join(here, '.work');
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
const sh = (cmd, ...args) => execFileSync(cmd, args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const A = 'https://erp.test:9443', HOLE = '/public/plugins/alertlist/../../../../../../../../etc/passwd';
const box = 'ovxa-e2e-grafana';
let failed = 0;
const check = (name, ok, more = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : more); if (!ok) failed++; };
const attack = (url, ...extra) => sh('docker', 'run', '--rm', '--add-host', 'erp.test:host-gateway', 'curlimages/curl', '-sk', '--path-as-is', '-m', '10', '-w', '\n%{http_code}', ...extra, url);

let gate, browser;
try {
  sh('go', 'build', '-o', path.join(work, 'gate'), path.join(here, '..', 'cmd', 'ovxa-gate'));
  sh('openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '2', '-subj', '/CN=erp.test', '-addext', 'subjectAltName=DNS:erp.test');
  try { sh('docker', 'rm', '-f', box); } catch { /* wasn't running */ }
  sh('docker', 'run', '-d', '--name', box, '-p', '127.0.0.1:3900:3000', '-e', 'GF_SECURITY_ADMIN_USER=dana', '-e', 'GF_SECURITY_ADMIN_PASSWORD=Dana-1234', 'grafana/grafana:8.3.0');
  for (let i = 0; ; i++) {
    try { if ((await fetch('http://127.0.0.1:3900/api/health')).ok) break; } catch { /* still starting */ }
    if (i > 60) throw new Error('Grafana did not start');
    await sleep(500);
  }
  let log = '';
  gate = spawn(path.join(work, 'gate'), ['run', '-site', 'erp.test:9443', '-to', 'http://127.0.0.1:3900', '-listen', ':9443', '-dashboard', ':9444', '-cert', 'c.pem', '-key', 'k.pem', '-data', 'data'], { cwd: work });
  gate.stderr.on('data', (d) => { log += d; });
  while (!/#\S+/.test(log)) await sleep(100);

  browser = await chromium.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP erp.test 127.0.0.1', '--ignore-certificate-errors'] });
  const person = async () => { const c = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'en-US' }); return [c, await c.newPage()]; };

  const [, boss] = await person();
  await boss.goto(log.match(/https:\S+#\S+/)[0]);
  await boss.fill('#f1', 'Ben');
  await boss.click('.main');
  await boss.waitForSelector('.state.learning');

  const [danaCtx, dana] = await person();
  await dana.goto(`${A}/login`);
  await dana.fill('input[name=user]', 'dana');
  await dana.fill('input[name=password]', 'Dana-1234');
  await dana.click('button[aria-label="Login button"]');
  await boss.waitForSelector('li:has-text("dana")', { timeout: 20000 });
  check('a normal sign-in is enough to become known', true);
  check('before locking, the hole works', attack(A + HOLE).includes('root:x:0:0'));

  await boss.click('.state .main');
  await boss.click('dialog .main');
  await boss.waitForSelector('.state.locked');
  let r = attack(A + HOLE);
  check('after locking, the hole can’t be reached', !r.includes('root:x') && r.endsWith('403'), r);
  r = attack(`${A}/api/user`, '-u', 'dana:Dana-1234');
  check('the right password is not enough', r.endsWith('403'), r);
  r = attack(`${A}/api/user`, '-H', `Cookie: ${(await danaCtx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ')}`);
  check('copied cookies don’t work on another network', r.endsWith('403'), r);
  await dana.goto(`${A}/profile`);
  await dana.waitForSelector('input[name=login]', { timeout: 15000 });
  check('dana works as before', true);

  const [, visitor] = await person();
  await visitor.goto(`${A}/login`);
  await visitor.waitForSelector('#door:not([hidden])');
  check('the door doesn’t say what is behind it', !/grafana/i.test(await visitor.content()));
  await visitor.click('summary');
  await visitor.fill('#n', 'Yossi');
  await visitor.click('#ask button');
  await visitor.waitForSelector('#asked:not([hidden])');
  const match = await visitor.textContent('#match');
  await boss.waitForSelector(`li:has-text("${match}")`, { timeout: 15000 });
  await boss.click(`li:has-text("${match}") .main`);
  await visitor.waitForSelector('input[name=user]', { timeout: 20000 });
  check('a new device gets in after approval', true);

  await boss.locator('li', { hasText: 'dana' }).getByRole('button', { name: 'Remove' }).first().click();
  await boss.click('dialog .main');
  await boss.waitForSelector('dialog', { state: 'hidden' });
  await dana.goto(A);
  await dana.waitForSelector('#door:not([hidden])');
  check('a removed device is out at once', true);
} catch (e) {
  check('the test itself', false, e.stack);
} finally {
  await browser?.close();
  gate?.kill();
  try { sh('docker', 'rm', '-f', box); } catch { /* wasn't running */ }
}
process.exit(failed ? 1 : 0);
