// End-to-end tests: fake usernoted database → real relay.py → plugin in PhoneSDK
// Browser Studio (headless Chrome). Exercises positive and negative paths.
//
// Usage (from the repository root, needs Google Chrome):
//   node tests/e2e/e2e.mjs --relay relay/relay.py --phone-sdk <PhoneSDK> --plugin plugin --mode slack
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, value, i, all) => (
  value.startsWith('--') ? [...acc, [value.slice(2), all[i + 1]]] : acc), []));
const MODE = args.mode || 'mac';
const RELAY = resolve(args.relay);
const PHONE_SDK = resolve(args['phone-sdk']);
const PLUGIN = resolve(args.plugin);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const RELAY_PORT = 8799;
const STUDIO_PORT = 4199;
const CDP_PORT = 9339;
const KEY = 'e2ekey01';
const MAC_EPOCH = 978307200;
const TG = 'ru.keepcoder.telegram';
const MAIL = 'com.apple.mail';
const SLACK = 'com.tinyspeck.slackmacgap';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = mkdtempSync(join(tmpdir(), 'headsup-e2e-'));
const dbPath = join(tmp, 'db');
writeFileSync(join(tmp, 'config.json'), JSON.stringify({ key: KEY }));
const children = [];
let relayChild = null;
const results = [];

// --- Fake notification database (same schema as usernoted) ------------------------
const db = new DatabaseSync(dbPath);
db.exec(`CREATE TABLE app (app_id INTEGER PRIMARY KEY, identifier TEXT, badge INTEGER);
CREATE TABLE record (rec_id INTEGER PRIMARY KEY, app_id INTEGER, uuid BLOB, data BLOB, request_date REAL,
  request_last_date REAL, delivered_date REAL, presented Bool, style INTEGER, snooze_fire_date REAL);`);
const appIds = new Map();
function appId(identifier) {
  if (!appIds.has(identifier)) {
    appIds.set(identifier, Number(db.prepare('INSERT INTO app (identifier, badge) VALUES (?, 0)').run(identifier).lastInsertRowid));
  }
  return appIds.get(identifier);
}
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
function post(identifier, title, body = 'body', ageSeconds = 0) {
  const when = Date.now() / 1000 - ageSeconds - MAC_EPOCH;
  const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>date</key><real>${when}</real>`
    + `<key>req</key><dict><key>titl</key><string>${esc(title)}</string><key>body</key><string>${esc(body)}</string></dict></dict></plist>`;
  return Number(db.prepare('INSERT INTO record (app_id, uuid, data, delivered_date) VALUES (?, ?, ?, ?)')
    .run(appId(identifier), randomBytes(16), Buffer.from(plist), when).lastInsertRowid);
}
const remove = (recId) => db.prepare('DELETE FROM record WHERE rec_id = ?').run(recId);

// --- Processes ----------------------------------------------------------------------
function startRelay() {
  const child = spawn('/usr/bin/python3', ['-u', RELAY, '--port', String(RELAY_PORT), '--db', dbPath,
    '--config', join(tmp, 'config.json'), '--quiet'], { stdio: 'ignore' });
  children.push(child);
  relayChild = child;
  return child;
}
async function stopRelay() {
  const child = relayChild;
  if (!child || child.exitCode !== null) return;
  await new Promise((r) => { child.once('exit', r); child.kill(); });
}
async function waitHttp(url, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { await fetch(url); return; } catch { await sleep(150); }
  }
  throw new Error(`not reachable: ${url}`);
}

// --- Chrome DevTools ------------------------------------------------------------------
let ws; let msgId = 0; const pending = new Map();
const send = (method, params = {}) => new Promise((resolveSend, rejectSend) => {
  const i = ++msgId;
  const timer = setTimeout(() => { pending.delete(i); rejectSend(new Error(`CDP ${method} timed out`)); }, 15000);
  pending.set(i, (d) => { clearTimeout(timer); resolveSend(d); });
  ws.send(JSON.stringify({ id: i, method, params }));
});
const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
const F = `document.getElementById('plugin-frame').contentDocument`;
const pluginJs = (body) => evaluate(`(() => { const d = ${F}; if (!d) return null; ${body} })()`);
const senders = () => pluginJs(`return [...d.querySelectorAll('#history li .sender')].map((n) => n.textContent);`);
const statusText = () => pluginJs(`return d.getElementById('status')?.textContent || '';`);
const badgeText = () => pluginJs(`return d.getElementById('badge')?.textContent || '';`);
const click = (id) => pluginJs(`const e = d.getElementById(${JSON.stringify(id)}); if (!e) return false; e.click(); return true;`);
const setValue = (id, value) => pluginJs(`d.getElementById(${JSON.stringify(id)}).value = ${JSON.stringify(value)}; return true;`);
const visible = (id) => pluginJs(`const e = d.getElementById(${JSON.stringify(id)}); return Boolean(e) && !e.hidden;`);
const appChecked = (app) => pluginJs(`const e = d.querySelector('input[data-app=${JSON.stringify(app)}]'); return e ? e.checked : null;`);
const toggleApp = (app) => pluginJs(`const e = d.querySelector('input[data-app=${JSON.stringify(app)}]'); if (!e) return false; e.click(); return true;`);

async function grantAndStart() {
  await sleep(1500);
  await evaluate(`[...document.querySelectorAll('input[type=checkbox]')].filter((x) => x.offsetParent && !x.checked).forEach((x) => x.click())`);
  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '按所选权限启动')?.click()`);
  await sleep(1500);
}
async function waitFor(fn, ms = 8000, step = 200) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(step);
  }
  return false;
}
const has = (name) => async () => (await senders())?.includes(name);

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  — ${detail}`}`);
}

/** Posts `allowed` and `blocked` together; `blocked` is judged only after `allowed` arrived. */
async function expectFiltered(label, allowed, blocked) {
  const okAllowed = await waitFor(has(allowed[1]));
  const list = await senders();
  check(`${label}: control "${allowed[1]}" delivered`, okAllowed, JSON.stringify(list));
  check(`${label}: "${blocked}" not delivered`, okAllowed && !list.includes(blocked), JSON.stringify(list));
}

async function connect(key = KEY) {
  if (MODE === 'slack') await click('tab-mac');
  await setValue('mac-address', `127.0.0.1:${RELAY_PORT}`);
  await setValue('mac-key', key);
  await click('connect-mac');
}

// --- Scenarios ---------------------------------------------------------------------------
async function macScenarios() {
  await connect('wrong-key');
  const wrong = await waitFor(async () => /key/i.test(await statusText()));
  check('wrong key is rejected with a clear message', wrong, await statusText());
  check('wrong key keeps the connect screen', await visible('connect-card'));

  await connect();
  check('connects with the right key and shows Online within 4 s', await waitFor(async () => /Online/.test(await badgeText()), 4000), await badgeText());

  post(TG, 'tg-1');
  check('Telegram notification delivered', await waitFor(has('tg-1')), JSON.stringify(await senders()));
  check('Telegram appears in the app list, enabled', await waitFor(async () => (await appChecked(TG)) === true));

  check('untick Telegram', await toggleApp(TG));
  check('Telegram checkbox is now off', (await appChecked(TG)) === false);
  post(TG, 'tg-muted'); post(MAIL, 'mail-1');
  await expectFiltered('Telegram muted', [MAIL, 'mail-1'], 'tg-muted');

  check('tick Telegram again', await toggleApp(TG));
  check('Telegram checkbox is on again', (await appChecked(TG)) === true);
  const tgRec = post(TG, 'tg-2');
  check('REGRESSION: Telegram delivered again after re-enabling', await waitFor(has('tg-2')), JSON.stringify(await senders()));

  remove(tgRec); // Telegram deletes the read notification...
  const reused = post(TG, 'tg-3'); // ...and SQLite hands its rec_id to the next one
  check('precondition: rec_id was reused', reused === tgRec, `${tgRec} vs ${reused}`);
  check('REGRESSION: notification with a reused rec_id delivered', await waitFor(has('tg-3')), JSON.stringify(await senders()));

  post(MAIL, 'stale-mail', 'old', 600);
  post(TG, 'tg-4');
  await expectFiltered('stale record', [TG, 'tg-4'], 'stale-mail');

  await click('apps-none');
  check('None unticks every app', (await appChecked(TG)) === false && (await appChecked(MAIL)) === false);
  post(TG, 'tg-none'); post(MAIL, 'mail-none');
  await sleep(3000);
  const afterNone = await senders();
  check('None: nothing delivered', !afterNone.includes('tg-none') && !afterNone.includes('mail-none'), JSON.stringify(afterNone));
  await click('apps-all');
  check('All ticks every app again', (await appChecked(TG)) === true && (await appChecked(MAIL)) === true);
  post(MAIL, 'mail-all');
  check('All: delivery resumes', await waitFor(has('mail-all')), JSON.stringify(await senders()));

  await click('apps-refresh');
  await sleep(1000);
  check('Refresh keeps the mute state (all on)', (await appChecked(TG)) === true && (await appChecked(MAIL)) === true);
  await toggleApp(MAIL);
  await click('apps-refresh');
  await sleep(1000);
  check('Refresh keeps a muted app muted', (await appChecked(MAIL)) === false);

  // Reload the plugin: mute state and connection must survive.
  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Reload')?.click()`);
  await grantAndStart();
  check('after reload: shows Online within 6 s', await waitFor(async () => /Online/.test(await badgeText()), 6000), await badgeText());
  check('after reload: Mail still muted', (await waitFor(async () => (await appChecked(MAIL)) === false)) === true);
  check('after reload: Telegram still enabled', (await appChecked(TG)) === true);
  post(MAIL, 'mail-after-reload'); post(TG, 'tg-after-reload');
  await expectFiltered('after reload', [TG, 'tg-after-reload'], 'mail-after-reload');
  await toggleApp(MAIL);
  post(MAIL, 'mail-unmuted');
  check('after reload: unmuting Mail works', await waitFor(has('mail-unmuted')), JSON.stringify(await senders()));

  // Relay restart: new instance, the plugin must resync.
  await stopRelay();
  startRelay();
  await waitHttp(`http://127.0.0.1:${RELAY_PORT}/api/apps?key=${KEY}`);
  await sleep(800);
  post(TG, 'tg-after-restart');
  check('relay restart: delivery resumes', await waitFor(has('tg-after-restart'), 15000), JSON.stringify(await senders()));

  // Relay down, then back.
  await stopRelay();
  check('relay down: plugin shows no connection', await waitFor(async () => /No connection/.test(await badgeText()), 40000), await badgeText());
  startRelay();
  await waitHttp(`http://127.0.0.1:${RELAY_PORT}/api/apps?key=${KEY}`);
  await sleep(800);
  post(TG, 'tg-after-outage');
  check('relay back: delivery resumes after backoff', await waitFor(has('tg-after-outage'), 45000), JSON.stringify(await senders()));

  // Disconnect clears the connection and history.
  await click('disconnect');
  check('disconnect shows the connect screen', await waitFor(() => visible('connect-card')));
  post(TG, 'tg-after-disconnect');
  await sleep(2500);
  check('disconnect: nothing delivered', !(await senders()).includes('tg-after-disconnect'));
}

async function slackScenarios() {
  await connect('wrong-key');
  check('wrong key is rejected with a clear message', await waitFor(async () => /key/i.test(await statusText())), await statusText());
  check('wrong key keeps the connect screen', await visible('connect-card'));
  await connect();
  check('connects with the right key and shows Online within 4 s', await waitFor(async () => /Online/.test(await badgeText()), 4000), await badgeText());
  post(SLACK, 'slack-1'); post(MAIL, 'mail-ignored');
  await expectFiltered('Slack plugin gets Slack only', [SLACK, 'slack-1'], 'mail-ignored');
  const rec = post(SLACK, 'slack-2');
  check('Slack delivered', await waitFor(has('slack-2')));
  remove(rec);
  const reused = post(SLACK, 'slack-3');
  check('precondition: rec_id was reused', reused === rec, `${rec} vs ${reused}`);
  check('REGRESSION: Slack notification with a reused rec_id delivered', await waitFor(has('slack-3')), JSON.stringify(await senders()));

  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Reload')?.click()`);
  await grantAndStart();
  check('after reload: shows Online within 6 s', await waitFor(async () => /Online/.test(await badgeText()), 6000), await badgeText());
  post(SLACK, 'slack-after-reload');
  check('after reload: Slack delivered', await waitFor(has('slack-after-reload')));

  await stopRelay();
  startRelay();
  await waitHttp(`http://127.0.0.1:${RELAY_PORT}/api/apps?key=${KEY}`);
  await sleep(800);
  post(SLACK, 'slack-after-restart');
  check('relay restart: delivery resumes', await waitFor(has('slack-after-restart'), 15000), JSON.stringify(await senders()));

  await stopRelay();
  check('relay down: plugin shows no connection', await waitFor(async () => /No connection/.test(await badgeText()), 40000), await badgeText());
  startRelay();
  await waitHttp(`http://127.0.0.1:${RELAY_PORT}/api/apps?key=${KEY}`);
  await sleep(800);
  post(SLACK, 'slack-after-outage');
  check('relay back: delivery resumes after backoff', await waitFor(has('slack-after-outage'), 45000), JSON.stringify(await senders()));
}

// --- Main -----------------------------------------------------------------------------
async function main() {
  startRelay();
  await waitHttp(`http://127.0.0.1:${RELAY_PORT}/api/apps?key=${KEY}`);
  children.push(spawn('node', [join(PHONE_SDK, 'tools/run-browser-studio.mjs'), '--plugin', PLUGIN, '--port', String(STUDIO_PORT)], { stdio: 'ignore' }));
  await waitHttp(`http://127.0.0.1:${STUDIO_PORT}`);
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${join(tmp, 'chrome')}`,
    '--window-size=1400,1000', '--lang=en-US', '--accept-lang=en-US', 'about:blank'], { stdio: 'ignore' });
  children.push(chrome);
  let targets;
  for (let i = 0; i < 60 && !targets; i += 1) {
    try { targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json(); } catch { await sleep(250); }
  }
  ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); pending.get(d.id)?.(d); pending.delete(d.id); });
  await send('Page.navigate', { url: `http://127.0.0.1:${STUDIO_PORT}` });
  await grantAndStart();
  if (MODE === 'slack') await slackScenarios();
  else await macScenarios();
}

try {
  await main();
} catch (error) {
  check('harness', false, error.stack);
} finally {
  await Promise.all(children.filter((c) => c.exitCode === null && c.signalCode === null)
    .map((c) => new Promise((r) => { c.once('exit', r); c.kill(); setTimeout(r, 3000); })));
  db.close();
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.log(`(cleanup skipped: ${error.code})`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
