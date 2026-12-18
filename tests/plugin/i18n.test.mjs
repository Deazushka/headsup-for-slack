// Unit tests for plugin/i18n.js. Run from the repository root:
// node --test tests/plugin/
import test from 'node:test';
import assert from 'node:assert/strict';
import { STRING_TABLE, getLanguage, setLanguage, t } from '../../plugin/i18n.js';
import { describeSlackError } from '../../plugin/slack.js';

test('English and Russian define exactly the same keys', () => {
  const en = Object.keys(STRING_TABLE.en).sort();
  const ru = Object.keys(STRING_TABLE.ru).sort();
  assert.deepEqual(ru, en);
});

test('every placeholder used in English also exists in Russian', () => {
  for (const [key, value] of Object.entries(STRING_TABLE.en)) {
    const names = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    assert.deepEqual(names(STRING_TABLE.ru[key]), names(value), key);
  }
});

test('t() interpolates, falls back to English, and switches language', () => {
  setLanguage('en');
  assert.equal(getLanguage(), 'en');
  assert.equal(t('status.new', { n: 3 }), 'New: 3');
  assert.equal(describeSlackError('missing_scope', 'search:read'), 'The token is missing a required permission. Needed: search:read.');
  assert.equal(describeSlackError('weird_error'), 'Slack error: weird_error');
  setLanguage('ru');
  assert.equal(t('status.new', { n: 3 }), 'Новых: 3');
  setLanguage('xx');
  assert.equal(getLanguage(), 'en');
  assert.equal(t('no.such.key'), 'no.such.key');
});
