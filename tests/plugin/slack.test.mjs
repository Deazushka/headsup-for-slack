// Unit tests for plugin/slack.js. Kept outside the plugin
// directory so they are not packaged into the .mmpkg.
// Run from the repository root: node --test tests/plugin/
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLanguage } from '../../plugin/i18n.js';
import {
  DEFAULT_PREFS, SlackError, buildSearchQuery, classifyMatch, compareTs,
  formatSlackText, selectNewMatches, slackCall, toNotification, tsFromMillis,
} from '../../plugin/slack.js';

setLanguage('ru'); // assertions below use the Russian strings

const ME = 'U0ME';
const dm = (ts, text = 'привет', user = 'U1') => ({ ts, text, user, username: 'bob', channel: { id: 'D1', is_im: true } });
const chan = (ts, text, user = 'U1') => ({ ts, text, user, username: 'bob', channel: { id: 'C1', name: 'general' } });

test('compareTs handles precision beyond doubles', () => {
  assert.equal(compareTs('1700000000.000001', '1700000000.000002'), -1);
  assert.equal(compareTs('1700000000.1', '1700000000.100000'), 0);
  assert.equal(compareTs('1700000001.0', '1700000000.999999'), 1);
  assert.equal(compareTs('', '1'), -1);
  assert.equal(tsFromMillis(1700000000123), '1700000000.123000');
});

test('classifyMatch respects preferences and ignores own messages', () => {
  assert.equal(classifyMatch(dm('1.0'), ME, DEFAULT_PREFS), 'dm');
  assert.equal(classifyMatch(dm('1.0', 'x', ME), ME, DEFAULT_PREFS), null);
  assert.equal(classifyMatch(dm('1.0'), ME, { ...DEFAULT_PREFS, dm: false }), null);
  assert.equal(classifyMatch({ ...dm('1.0'), channel: { id: 'G1', is_mpim: true } }, ME, DEFAULT_PREFS), 'dm');
  assert.equal(classifyMatch(chan('1.0', `hi <@${ME}>`), ME, DEFAULT_PREFS), 'mention');
  assert.equal(classifyMatch(chan('1.0', `hi <@${ME}|me>`), ME, DEFAULT_PREFS), 'mention');
  assert.equal(classifyMatch(chan('1.0', 'random'), ME, DEFAULT_PREFS), null);
  assert.equal(classifyMatch(chan('1.0', '<!here> standup'), ME, DEFAULT_PREFS), null);
  assert.equal(classifyMatch(chan('1.0', '<!here> standup'), ME, { ...DEFAULT_PREFS, broadcast: true }), 'mention');
  assert.equal(classifyMatch(chan('1.0', 'random'), ME, { ...DEFAULT_PREFS, allChannels: true }), 'channel');
});

test('selectNewMatches returns new matches oldest-first and advances cursor past filtered ones', () => {
  const matches = [chan('1700000005.000000', 'noise'), dm('1700000004.000000'), dm('1700000003.000000'), dm('1700000003.000000'), dm('1700000001.000000')];
  const { picked, nextCursor } = selectNewMatches(matches, '1700000002.000000', ME, DEFAULT_PREFS);
  assert.deepEqual(picked.map((p) => p.match.ts), ['1700000003.000000', '1700000004.000000']);
  assert.equal(nextCursor, '1700000005.000000');
  assert.deepEqual(selectNewMatches(matches, nextCursor, ME, DEFAULT_PREFS).picked, []);
});

test('formatSlackText converts mrkdwn to plain text', () => {
  const names = { U1: 'Аня' };
  const out = formatSlackText('*Привет* <@U1>, глянь <#C1|general> и <https://ex.com/a|ссылку> &amp; <https://ex.com/b> <!here> <!subteam^S1|@devs>', (id) => names[id]);
  assert.equal(out, 'Привет @Аня, глянь #general и ссылку & ex.com/b @here @devs');
  assert.equal(formatSlackText('<@U9>'), '@U9');
  assert.equal(formatSlackText('a\n\n  b'), 'a b');
  assert.equal(formatSlackText('snake_case_name stays'), 'snake_case_name stays');
});

test('toNotification fills sender, source and fallbacks', () => {
  const note = toNotification({ match: { ...chan('1.0', ''), files: [{ name: 'plan.pdf' }] }, kind: 'mention' }, () => '');
  assert.equal(note.sender, 'bob');
  assert.equal(note.source, 'Упоминание · #general');
  assert.equal(note.text, '[файл] plan.pdf');
  assert.equal(toNotification({ match: dm('1.0'), kind: 'dm' }, (id) => (id === 'U1' ? 'Боб' : '')).sender, 'Боб');
});

test('buildSearchQuery looks back two days', () => {
  assert.equal(buildSearchQuery(Date.UTC(2026, 11, 17, 10)), 'after:2026-12-15');
});

function fakeFetch(status, body, headers = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return { status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k] ?? null }, json: async () => body };
  };
  return { impl, calls };
}

test('slackCall sends a form-encoded simple request with the token in the body', async () => {
  const { impl, calls } = fakeFetch(200, { ok: true, user_id: 'U1' });
  const data = await slackCall('auth.test', 'xoxp-1', { count: 5, skip: undefined }, { fetchImpl: impl });
  assert.equal(data.user_id, 'U1');
  assert.equal(calls[0].url, 'https://slack.com/api/auth.test');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers, undefined);
  assert.equal(calls[0].init.body.toString(), 'token=xoxp-1&count=5');
});

test('slackCall maps API errors, missing scopes and rate limits', async () => {
  await assert.rejects(
    slackCall('search.messages', 't', {}, { fetchImpl: fakeFetch(200, { ok: false, error: 'missing_scope', needed: 'search:read' }).impl }),
    (error) => error instanceof SlackError && error.code === 'missing_scope' && /search:read/.test(error.message),
  );
  await assert.rejects(
    slackCall('search.messages', 't', {}, { fetchImpl: fakeFetch(429, {}, { 'retry-after': '7' }).impl }),
    (error) => error.code === 'ratelimited' && error.retryAfter === 7,
  );
  await assert.rejects(
    slackCall('x', 't', {}, { fetchImpl: async () => { throw new TypeError('Failed to fetch'); } }),
    (error) => error.code === 'network',
  );
});
