// Client for the Slack Mac relay (HeadsUp relay (relay.py)).
//
// The relay reads Slack Desktop notifications on the Mac and serves them over
// plain HTTP on the LAN, protected by a short pairing key.

import { t } from './i18n.js';

export const DEFAULT_RELAY_PORT = 8787;

export class MacError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MacError';
    this.code = code;
  }
}

/** Accepts "192.168.1.5", "192.168.1.5:8787" or "http://host:port/"; returns "host:port" or "". */
export function normalizeAddress(input) {
  let value = String(input || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  if (!value) return '';
  const match = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(value);
  if (!match) return '';
  const port = match[2] ? Number(match[2]) : DEFAULT_RELAY_PORT;
  if (port < 1 || port > 65535) return '';
  value = `${match[1]}:${port}`;
  return value;
}

export async function macCall(address, key, path, params = {}, options = {}) {
  const { fetchImpl = globalThis.fetch, signal, timeoutMs = 6000 } = options;
  const url = new URL(`http://${address}${path}`);
  url.searchParams.set('key', key);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(url.toString(), { method: 'GET', signal: controller.signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new MacError('network', t('mac.network', { address }));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  if (response.status === 403) throw new MacError('bad_key', t('mac.badKey'));
  if (!response.ok) throw new MacError(`http_${response.status}`, t('mac.http', { status: response.status }));
  let data;
  try {
    data = await response.json();
  } catch {
    throw new MacError('bad_response', t('mac.badResponse'));
  }
  if (!data || data.ok !== true) throw new MacError(data?.error || 'bad_response', t('mac.error', { error: data?.error || t('mac.unknown') }));
  return data;
}

/**
 * Applies a relay response to the cursor `{ instance, id }`.
 * A relay restart (new instance) resets ids, so the cursor restarts at 0 and
 * the next poll picks up everything buffered since the restart.
 */
export function applyRelayResponse(data, cursor) {
  const instance = typeof data.instance === 'string' ? data.instance : '';
  if (!cursor || cursor.instance !== instance) {
    return { items: [], cursor: { instance, id: cursor?.instance ? 0 : Number(data.latest) || 0 }, reset: Boolean(cursor?.instance) };
  }
  const items = (Array.isArray(data.notifications) ? data.notifications : [])
    .filter((item) => item && Number.isSafeInteger(item.id) && item.id > cursor.id)
    .sort((a, b) => a.id - b.id);
  const id = items.reduce((max, item) => Math.max(max, item.id), cursor.id);
  return { items, cursor: { instance, id }, reset: false };
}

export function relayItemToNotification(item, instance) {
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  const subtitle = typeof item.subtitle === 'string' ? item.subtitle.trim() : '';
  const body = typeof item.body === 'string' ? item.body.replace(/\s+/g, ' ').trim() : '';
  return {
    key: `mac:${instance}:${item.id}`,
    kind: 'mac',
    source: subtitle || 'Mac',
    sender: title || 'Slack',
    text: body || t('slack.empty'),
    timeMs: Number.isFinite(item.time) ? item.time : Date.now(),
  };
}
