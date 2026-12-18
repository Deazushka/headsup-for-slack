// Unit tests for plugin/mac.js. Run from the repository root:
// node --test tests/plugin/
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLanguage } from '../../plugin/i18n.js';
import { MacError, applyRelayResponse, macCall, normalizeAddress, relayItemToNotification } from '../../plugin/mac.js';

setLanguage('ru'); // assertions below use the Russian strings

test('normalizeAddress accepts common forms and adds the default port', () => {
  assert.equal(normalizeAddress('192.168.1.5'), '192.168.1.5:8787');
  assert.equal(normalizeAddress(' http://192.168.1.5:9000/ '), '192.168.1.5:9000');
  assert.equal(normalizeAddress('my-mac.local:8787'), 'my-mac.local:8787');
  assert.equal(normalizeAddress(''), '');
  assert.equal(normalizeAddress('bad host'), '');
  assert.equal(normalizeAddress('1.2.3.4:70000'), '');
});

test('applyRelayResponse starts at latest, then returns only newer items', () => {
  const first = applyRelayResponse({ instance: 'A', latest: 5, notifications: [{ id: 5 }] }, null);
  assert.deepEqual(first, { items: [], cursor: { instance: 'A', id: 5 }, reset: false });
  const next = applyRelayResponse({ instance: 'A', latest: 7, notifications: [{ id: 7 }, { id: 5 }, { id: 6 }] }, first.cursor);
  assert.deepEqual(next.items.map((i) => i.id), [6, 7]);
  assert.deepEqual(next.cursor, { instance: 'A', id: 7 });
});

test('applyRelayResponse resets the cursor after a relay restart', () => {
  const restarted = applyRelayResponse({ instance: 'B', latest: 2, notifications: [{ id: 1 }, { id: 2 }] }, { instance: 'A', id: 40 });
  assert.deepEqual(restarted, { items: [], cursor: { instance: 'B', id: 0 }, reset: true });
  const caughtUp = applyRelayResponse({ instance: 'B', latest: 2, notifications: [{ id: 1 }, { id: 2 }] }, restarted.cursor);
  assert.deepEqual(caughtUp.items.map((i) => i.id), [1, 2]);
});

test('relayItemToNotification maps title/body with fallbacks', () => {
  const note = relayItemToNotification({ id: 3, title: 'Аня', body: 'привет\n  как дела', time: 1000 }, 'A');
  assert.deepEqual(note, { key: 'mac:A:3', kind: 'mac', source: 'Mac', sender: 'Аня', text: 'привет как дела', timeMs: 1000 });
  assert.equal(relayItemToNotification({ id: 4 }, 'A').sender, 'Slack');
});

test('macCall builds the URL and maps errors', async () => {
  let seen = '';
  const ok = async (url) => { seen = url; return { status: 200, ok: true, json: async () => ({ ok: true, latest: 0 }) }; };
  await macCall('10.0.0.2:8787', 'k 1', '/api/notifications', { after: 3 }, { fetchImpl: ok });
  assert.equal(seen, 'http://10.0.0.2:8787/api/notifications?key=k+1&after=3');
  await assert.rejects(macCall('h:1', 'k', '/x', {}, { fetchImpl: async () => ({ status: 403, ok: false }) }),
    (e) => e instanceof MacError && e.code === 'bad_key');
  await assert.rejects(macCall('h:1', 'k', '/x', {}, { fetchImpl: async () => { throw new TypeError('Load failed'); } }),
    (e) => e.code === 'network');
});
