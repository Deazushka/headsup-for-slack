// Slack Web API client and pure helpers for HeadsUp for Slack.
//
// The token is sent in a form-encoded POST body. That keeps every request a
// CORS "simple request": Slack answers with `Access-Control-Allow-Origin: *`
// but does not allow the `Authorization` header in a preflight.

import { t } from './i18n.js';

export const SLACK_API = 'https://slack.com/api/';

const KNOWN_ERRORS = new Set([
  'not_authed', 'invalid_auth', 'token_revoked', 'token_expired', 'account_inactive',
  'not_allowed_token_type', 'missing_scope', 'ratelimited', 'team_access_not_granted',
]);

export class SlackError extends Error {
  constructor(code, message, { retryAfter = 0, needed = '' } = {}) {
    super(message);
    this.name = 'SlackError';
    this.code = code;
    this.retryAfter = retryAfter;
    this.needed = needed;
  }
}

export function describeSlackError(code, needed = '') {
  const base = KNOWN_ERRORS.has(code) ? t(`slack.${code}`) : t('slack.generic', { code });
  return code === 'missing_scope' && needed ? t('slack.needed', { base, needed }) : base;
}

export async function slackCall(method, token, params = {}, options = {}) {
  const { fetchImpl = globalThis.fetch, signal, timeoutMs = 12000 } = options;
  const body = new URLSearchParams();
  body.set('token', token);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) body.set(key, String(value));
  }

  // AbortSignal.any is missing on older iOS WebViews, so chain manually.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(SLACK_API + method, {
      method: 'POST',
      body,
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (controller.signal.aborted) throw new SlackError('timeout', t('slack.timeout'));
    throw new SlackError('network', t('slack.network'));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  const retryAfter = Number(response.headers?.get?.('retry-after')) || 0;
  if (response.status === 429) {
    throw new SlackError('ratelimited', describeSlackError('ratelimited'), { retryAfter: retryAfter || 30 });
  }
  if (!response.ok) {
    throw new SlackError(`http_${response.status}`, t('slack.http', { status: response.status }));
  }
  const data = await response.json();
  if (!data || data.ok !== true) {
    const code = data?.error || 'unknown_error';
    throw new SlackError(code, describeSlackError(code, data?.needed), {
      retryAfter,
      needed: data?.needed || '',
    });
  }
  return data;
}

// --- Slack timestamps -------------------------------------------------------
// Slack `ts` values like "1700000000.123456" exceed double precision, so
// compare them as integer + zero-padded fraction strings.

export function compareTs(a, b) {
  const [ai = '0', af = ''] = String(a || '0').split('.');
  const [bi = '0', bf = ''] = String(b || '0').split('.');
  const intDiff = Number(ai) - Number(bi);
  if (intDiff !== 0) return intDiff < 0 ? -1 : 1;
  const fa = af.padEnd(6, '0');
  const fb = bf.padEnd(6, '0');
  return fa === fb ? 0 : fa < fb ? -1 : 1;
}

export function tsFromMillis(ms) {
  const seconds = Math.floor(ms / 1000);
  return `${seconds}.${String((ms % 1000) * 1000).padStart(6, '0')}`;
}

export function tsToDate(ts) {
  return new Date(Number(String(ts).split('.')[0]) * 1000);
}

// --- Search query and filtering ---------------------------------------------

// `after:` is exclusive and uses the workspace's calendar date, so look back
// two days and rely on the ts cursor for precise filtering.
export function buildSearchQuery(nowMs) {
  const date = new Date(nowMs - 2 * 24 * 3600 * 1000);
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `after:${yyyy}-${mm}-${dd}`;
}

export const DEFAULT_PREFS = Object.freeze({
  dm: true,
  mentions: true,
  broadcast: false,
  allChannels: false,
  intervalSec: 30,
  showSec: 12,
  headWake: true,
  keepScreen: false,
  keepAlive: false,
});

/** Returns 'dm' | 'mention' | 'channel' | null for one search match. */
export function classifyMatch(match, userId, prefs) {
  if (!match || typeof match.ts !== 'string') return null;
  if (userId && match.user === userId) return null;
  const channel = match.channel || {};
  const isDm = channel.is_im === true || channel.is_mpim === true || /^D/.test(channel.id || '');
  if (isDm) return prefs.dm ? 'dm' : null;

  const text = typeof match.text === 'string' ? match.text : '';
  const direct = Boolean(userId) && text.includes(`<@${userId}`);
  const broadcast = /<!(here|channel|everyone)\b/.test(text);
  if (prefs.mentions && (direct || (prefs.broadcast && broadcast))) return 'mention';
  if (prefs.allChannels) return 'channel';
  return null;
}

/**
 * Picks matches newer than `cursorTs`, oldest first, and returns the advanced
 * cursor. The cursor advances past every newer match, including filtered ones,
 * so they are not re-examined on the next poll.
 */
export function selectNewMatches(matches, cursorTs, userId, prefs) {
  let nextCursor = cursorTs;
  const seen = new Set();
  const picked = [];
  for (const match of Array.isArray(matches) ? matches : []) {
    if (!match || typeof match.ts !== 'string') continue;
    if (compareTs(match.ts, cursorTs) <= 0) continue;
    if (compareTs(match.ts, nextCursor) > 0) nextCursor = match.ts;
    const key = `${match.channel?.id || ''}:${match.ts}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const kind = classifyMatch(match, userId, prefs);
    if (kind) picked.push({ match, kind });
  }
  picked.sort((a, b) => compareTs(a.match.ts, b.match.ts));
  return { picked, nextCursor };
}

// --- Text formatting ---------------------------------------------------------

function decodeEntities(text) {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Converts Slack mrkdwn into plain readable text for the glasses. */
export function formatSlackText(raw, resolveUser = () => '') {
  let text = typeof raw === 'string' ? raw : '';
  text = text.replace(/<([^<>]+)>/g, (_, inner) => {
    const [target, label] = inner.split('|');
    if (target.startsWith('@')) {
      const id = target.slice(1);
      return `@${label || resolveUser(id) || id}`;
    }
    if (target.startsWith('#')) return `#${label || target.slice(1)}`;
    if (target.startsWith('!subteam^')) return label || t('slack.group');
    if (target.startsWith('!date^')) return label || '';
    if (target.startsWith('!')) return `@${target.slice(1)}`;
    if (label) return label;
    return target.replace(/^mailto:/, '').replace(/^https?:\/\//, '');
  });
  text = decodeEntities(text)
    .replace(/```/g, '')
    .replace(/(^|[\s(])[*_~]+(?=\S)/g, '$1')
    .replace(/(\S)[*_~]+(?=[\s.,!?:;)]|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

/** Body text for a match whose `text` may be empty (files, attachments). */
export function matchBody(match) {
  if (typeof match.text === 'string' && match.text.trim()) return match.text;
  const attachment = Array.isArray(match.attachments) ? match.attachments[0] : null;
  if (attachment) return attachment.fallback || attachment.text || attachment.title || t('slack.attachment');
  if (Array.isArray(match.files) && match.files.length) {
    return `${t('slack.file')} ${match.files.map((file) => file.name || file.title || '').filter(Boolean).join(', ')}`.trim();
  }
  return t('slack.empty');
}

export function sourceLabel(match, kind) {
  const channel = match.channel || {};
  if (kind === 'dm') return channel.is_mpim ? t('slack.groupDm') : t('slack.dm');
  const name = channel.name || channel.id || t('slack.channel');
  return kind === 'mention' ? t('slack.mention', { name }) : `#${name}`;
}

/** Builds the notification object used by the UI and the glasses renderer. */
export function toNotification(entry, resolveUser = () => '') {
  const { match, kind } = entry;
  const sender = resolveUser(match.user) || match.username || match.user || 'Slack';
  return {
    key: `${match.channel?.id || ''}:${match.ts}`,
    ts: match.ts,
    kind,
    source: sourceLabel(match, kind),
    sender,
    text: formatSlackText(matchBody(match), resolveUser) || t('slack.empty'),
    permalink: typeof match.permalink === 'string' ? match.permalink : '',
  };
}
