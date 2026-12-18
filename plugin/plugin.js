import { createGMPlugin } from './vendor/gm-plugin-web-sdk.esm.js';
import {
  DEFAULT_PREFS, SlackError, buildSearchQuery, compareTs, selectNewMatches,
  slackCall, toNotification, tsFromMillis, tsToDate,
} from './slack.js';
import {
  MacError, applyRelayResponse, macCall, normalizeAddress, relayItemToNotification,
} from './mac.js';
import { pushFrame, renderBlank, renderCard } from './glasses.js';
import { backgroundAudioActive, setBackgroundAudio, setScreenWakeLock } from './awake.js';
import { getLanguage, localizePage, t } from './i18n.js';

const gm = createGMPlugin();
const KEY = (name) => `io.github.deazushka.headsup-slack.${name}`;
const MAX_HISTORY = 30;
const MAX_BACKOFF_MS = { api: 5 * 60 * 1000, mac: 30 * 1000 };
// Errors that will not fix themselves by retrying: stop polling until the user acts.
const FATAL_SLACK = new Set([
  'not_authed', 'invalid_auth', 'token_revoked', 'token_expired', 'account_inactive',
  'not_allowed_token_type', 'missing_scope', 'team_access_not_granted',
]);
const FATAL_MAC = new Set(['bad_key']);

const $ = (id) => document.getElementById(id);
const el = {
  badge: $('badge'), status: $('status'),
  connectCard: $('connect-card'), tabMac: $('tab-mac'), tabApi: $('tab-api'),
  paneMac: $('pane-mac'), paneApi: $('pane-api'),
  macAddress: $('mac-address'), macKey: $('mac-key'), connectMac: $('connect-mac'),
  token: $('token'), connect: $('connect'),
  accountCard: $('account-card'), account: $('account'), disconnect: $('disconnect'),
  settingsCard: $('settings-card'), pollNow: $('poll-now'), test: $('test'),
  macActions: $('mac-actions'), testMac: $('test-mac'),
  apiFilters: $('api-filters'), macFiltersNote: $('mac-filters-note'),
  prefDm: $('pref-dm'), prefMentions: $('pref-mentions'), prefBroadcast: $('pref-broadcast'),
  prefAll: $('pref-all'), prefInterval: $('pref-interval'), prefShow: $('pref-show'),
  prefHeadWake: $('pref-head-wake'), prefKeepScreen: $('pref-keep-screen'), prefKeepAlive: $('pref-keep-alive'),
  historyCard: $('history-card'), history: $('history'), historyEmpty: $('history-empty'),
};

const state = {
  source: '', // '' (not connected) | 'api' | 'mac'
  tab: 'mac',
  // Slack API source
  token: '',
  me: null, // { userId, user, team }
  cursor: '',
  // Mac relay source
  mac: null, // { address, key }
  macCursor: null, // { instance, id }
  lastAddress: '',
  prefs: { ...DEFAULT_PREFS },
  history: [],
  active: true,
  closed: false,
  generation: 0, // bumps on every connect/disconnect
};

// --- Storage -----------------------------------------------------------------

async function load(name, fallback) {
  try {
    const { value } = await gm.storage.get(KEY(name));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

async function save(name, value) {
  try {
    await gm.storage.set(KEY(name), value);
  } catch (error) {
    setStatus(t('status.saveFailed', { name, error: errorText(error) }));
  }
}

// --- UI helpers ----------------------------------------------------------------

function errorText(error) {
  return error?.message || String(error);
}

function setStatus(text) {
  el.status.textContent = text;
}

function setBadge(text, kind = 'idle') {
  el.badge.textContent = text;
  el.badge.className = `badge badge-${kind}`;
}

function clock(date) {
  return date.toLocaleTimeString(getLanguage() === 'ru' ? 'ru-RU' : 'en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function renderScreens() {
  const connected = Boolean(state.source);
  el.connectCard.hidden = connected;
  el.accountCard.hidden = !connected;
  el.settingsCard.hidden = !connected;
  el.historyCard.hidden = !connected;
  el.tabMac.setAttribute('aria-selected', String(state.tab === 'mac'));
  el.tabApi.setAttribute('aria-selected', String(state.tab === 'api'));
  el.paneMac.hidden = state.tab !== 'mac';
  el.paneApi.hidden = state.tab !== 'api';
  el.apiFilters.hidden = state.source !== 'api';
  el.macFiltersNote.hidden = state.source !== 'mac';
  el.macActions.hidden = state.source !== 'mac';
  if (state.source === 'api') el.account.textContent = t('account.api', { user: state.me.user, team: state.me.team });
  if (state.source === 'mac') el.account.textContent = t('account.mac', { address: state.mac.address });
  if (!el.macAddress.value && state.lastAddress) el.macAddress.value = state.lastAddress;
}

function renderPrefs() {
  el.prefDm.checked = state.prefs.dm;
  el.prefMentions.checked = state.prefs.mentions;
  el.prefBroadcast.checked = state.prefs.broadcast;
  el.prefAll.checked = state.prefs.allChannels;
  el.prefInterval.value = String(state.prefs.intervalSec);
  el.prefShow.value = String(state.prefs.showSec);
  el.prefHeadWake.checked = state.prefs.headWake;
  el.prefKeepScreen.checked = state.prefs.keepScreen;
  el.prefKeepAlive.checked = state.prefs.keepAlive;
}

function renderHistory() {
  el.history.replaceChildren(...state.history.map((note) => {
    const item = document.createElement('li');
    const meta = document.createElement('div');
    meta.className = 'meta';
    const source = document.createElement('span');
    source.textContent = note.source;
    const time = document.createElement('span');
    time.textContent = note.time;
    meta.append(source, time);
    const sender = document.createElement('div');
    sender.className = 'sender';
    sender.textContent = note.sender;
    const text = document.createElement('div');
    text.className = 'text';
    text.textContent = note.text;
    item.append(meta, sender, text);
    return item;
  }));
  el.historyEmpty.hidden = state.history.length > 0;
}

// --- Glasses display: browse the history ----------------------------------------
// state.history is newest-first. index -1 = nothing shown, 0 = newest.
// New notifications jump to the newest; the glasses button walks back.

const display = {
  index: -1,
  timer: null,
  pageReady: false,
  chain: Promise.resolve(),
};

function showAt(index) {
  clearTimeout(display.timer);
  display.timer = null;
  display.index = index >= 0 && index < state.history.length ? index : -1;
  draw();
  if (display.index >= 0 && state.prefs.showSec > 0) {
    display.timer = setTimeout(hideCard, state.prefs.showSec * 1000);
  }
}

function hideCard() {
  showAt(-1);
}

function showNewest() {
  showAt(0);
}

function showOlder() {
  if (display.index < 0) return showNewest(); // hidden: wake up with the newest
  if (display.index + 1 >= state.history.length) {
    setStatus(t('status.oldest'));
    return showAt(display.index); // stay and restart the hide timer
  }
  return showAt(display.index + 1);
}

function showNewer() {
  if (display.index < 0) return showNewest();
  if (display.index === 0) {
    setStatus(t('status.newest'));
    return showAt(0); // stay and restart the hide timer
  }
  return showAt(display.index - 1);
}

function toggleCard() {
  if (display.index < 0) showNewest();
  else hideCard();
}

// Display commands are serialized so frames never interleave.
function draw() {
  display.chain = display.chain.then(async () => {
    if (!state.active || state.closed) return;
    if (!display.pageReady) {
      await gm.display.createPage();
      display.pageReady = true;
    }
    const note = state.history[display.index];
    const frame = note
      ? renderCard(note, { position: display.index + 1, total: state.history.length })
      : renderBlank();
    await pushFrame(gm, frame);
  }).catch((error) => {
    display.pageReady = false;
    setStatus(t('status.glasses', { error: `${error.code ? `${error.code}: ` : ''}${errorText(error)}` }));
  });
  return display.chain;
}

// Time from the notification on the Mac / in Slack to its arrival here.
function lagText(notes) {
  const newest = Math.max(...notes.map((note) => note.timeMs || 0));
  if (!newest) return '';
  const seconds = Math.max(0, Math.round((Date.now() - newest) / 1000));
  return t('status.lag', { n: seconds });
}

function deliver(notes) {
  if (!notes.length) return;
  state.history = [...notes.slice().reverse(), ...state.history].slice(0, MAX_HISTORY);
  renderHistory();
  void save('history', state.history);
  showNewest();
}

// --- Slack users (API source) -------------------------------------------------------

const users = new Map();
let usersScopeOk = true;

function userName(id) {
  return users.get(id) || '';
}

async function resolveUsers(entries) {
  if (!usersScopeOk) return;
  const ids = new Set();
  for (const { match } of entries) {
    if (match.user) ids.add(match.user);
    for (const [, id] of String(match.text || '').matchAll(/<@([UW][A-Z0-9]+)>/g)) ids.add(id);
  }
  const missing = [...ids].filter((id) => !users.has(id)).slice(0, 10);
  for (const id of missing) {
    try {
      const { user } = await slackCall('users.info', state.token, { user: id });
      const name = user?.profile?.display_name || user?.real_name || user?.name;
      if (name) users.set(id, name);
    } catch (error) {
      if (error instanceof SlackError && error.code === 'missing_scope') {
        usersScopeOk = false; // fall back to search usernames
        return;
      }
      if (error instanceof SlackError && error.code === 'ratelimited') return;
    }
  }
}

// --- Sources ------------------------------------------------------------------------
// Each returns { notes, again, warning }; `again` requests an immediate re-poll.

async function pollSlackApi(signal) {
  const data = await slackCall('search.messages', state.token, {
    query: buildSearchQuery(Date.now()),
    sort: 'timestamp',
    sort_dir: 'desc',
    count: 50,
    highlight: false,
  }, { signal });
  const matches = data.messages?.matches || [];
  const { picked, nextCursor } = selectNewMatches(matches, state.cursor, state.me?.userId, state.prefs);
  if (compareTs(nextCursor, state.cursor) > 0) {
    state.cursor = nextCursor;
    void save('cursor', state.cursor);
  }
  if (picked.length) await resolveUsers(picked);
  const notes = picked.map((entry) => {
    const date = tsToDate(entry.match.ts);
    return { ...toNotification(entry, userName), time: clock(date), timeMs: date.getTime() };
  });
  return { notes, again: false, warning: '' };
}

async function pollMac(signal) {
  const { address, key } = state.mac;
  const startedAt = Date.now();
  const quick = !poller.confirmed;
  // Long poll: the relay answers as soon as a notification arrives (≤ 25 s).
  const data = await macCall(address, key, '/api/notifications', {
    after: state.macCursor?.id ?? 0,
    wait: quick ? 0 : 25,
    instance: state.macCursor?.instance ?? '',
  }, { signal, timeoutMs: 35000 });
  const { items, cursor, reset } = applyRelayResponse(data, state.macCursor);
  state.macCursor = cursor;
  void save('macCursor', state.macCursor);
  const warning = data.source?.status === 'error'
    ? t('mac.noAccess', { error: data.source.error || t('mac.noAccessDefault') })
    : '';
  const notes = items.map((item) => {
    const note = relayItemToNotification(item, cursor.instance);
    return { ...note, time: clock(new Date(note.timeMs)) };
  });
  // Re-poll at once after a long poll; fall back to the interval for an old
  // relay without long polling (or one answering instantly) to avoid a busy loop.
  const longPolled = data.longPoll === true && (notes.length > 0 || Date.now() - startedAt >= 1000);
  return { notes, again: reset || longPolled || (quick && data.longPoll === true), warning };
}

// --- Polling ---------------------------------------------------------------------

// `confirmed` is false until the relay answered once since (re)connecting, a
// reload, resume or error: that first request does not wait, so the badge and
// errors update at once instead of after a 25 s long poll.
const poller = { timer: null, controller: null, running: false, failures: 0, confirmed: false };

function schedule(delayMs) {
  clearTimeout(poller.timer);
  poller.timer = null;
  if (!state.active || state.closed || !state.source) return;
  poller.timer = setTimeout(poll, delayMs);
}

function stopPolling() {
  poller.confirmed = false;
  clearTimeout(poller.timer);
  poller.timer = null;
  poller.controller?.abort();
}

async function poll() {
  clearTimeout(poller.timer);
  poller.timer = null;
  if (!state.active || state.closed || !state.source || poller.running) return;
  poller.running = true;
  const controller = new AbortController();
  poller.controller = controller;
  const generation = state.generation;
  const source = state.source;

  try {
    const { notes, again, warning } = source === 'mac'
      ? await pollMac(controller.signal)
      : await pollSlackApi(controller.signal);
    if (generation !== state.generation) return; // reconnected meanwhile; see finally
    poller.confirmed = true;
    deliver(notes);
    poller.failures = 0;
    if (warning) {
      setBadge(t('badge.macNoAccess'), 'error');
      setStatus(warning);
    } else {
      setBadge(t('badge.online', { time: clock(new Date()) }), 'ok');
      setStatus(notes.length ? `${t('status.new', { n: notes.length })} · ${lagText(notes)}` : t('status.noNew'));
    }
    schedule(again ? 0 : state.prefs.intervalSec * 1000);
  } catch (error) {
    if (controller.signal.aborted || generation !== state.generation) return;
    const fatal = (error instanceof SlackError && FATAL_SLACK.has(error.code))
      || (error instanceof MacError && FATAL_MAC.has(error.code));
    if (fatal) {
      setBadge(t('badge.error'), 'error');
      setStatus(errorText(error));
      return; // wait for the user to reconnect
    }
    poller.failures += 1;
    poller.confirmed = false;
    const backoff = Math.min(state.prefs.intervalSec * 1000 * 2 ** (poller.failures - 1), MAX_BACKOFF_MS[source]);
    const delay = error.retryAfter ? error.retryAfter * 1000 : backoff;
    setBadge(t('badge.offline'), 'error');
    setStatus(t('status.retry', { error: errorText(error), n: Math.round(delay / 1000) }));
    schedule(delay);
  } finally {
    poller.running = false;
    if (poller.controller === controller) poller.controller = null;
    // A reconnect during this request could not start its own poll.
    if (generation !== state.generation && !poller.timer) schedule(0);
  }
}

// --- Connect / disconnect ----------------------------------------------------------

function beginConnection(source) {
  stopPolling();
  state.generation += 1;
  state.source = source;
  poller.failures = 0;
  void save('source', source);
  renderScreens();
}

async function connectApi() {
  const token = el.token.value.trim();
  if (!token) {
    setStatus(t('status.pasteToken'));
    return;
  }
  if (token.startsWith('xoxb-')) {
    setStatus(t('status.botToken'));
    return;
  }
  el.connect.disabled = true;
  setStatus(t('status.checkingToken'));
  try {
    const auth = await slackCall('auth.test', token);
    // Probe the search scope up front so a missing scope is reported now.
    await slackCall('search.messages', token, { query: buildSearchQuery(Date.now()), count: 1 });
    state.token = token;
    state.me = { userId: auth.user_id, user: auth.user, team: auth.team };
    state.cursor = tsFromMillis(Date.now()); // only messages from now on
    usersScopeOk = true;
    await Promise.all([save('token', state.token), save('me', state.me), save('cursor', state.cursor)]);
    el.token.value = '';
    beginConnection('api');
    setStatus(t('status.connectedApi'));
    schedule(0);
  } catch (error) {
    setBadge(t('badge.error'), 'error');
    setStatus(errorText(error));
  } finally {
    el.connect.disabled = false;
  }
}

async function connectMac() {
  const address = normalizeAddress(el.macAddress.value);
  const key = el.macKey.value.trim();
  if (!address) {
    setStatus(t('status.enterAddress'));
    return;
  }
  if (!key) {
    setStatus(t('status.enterKey'));
    return;
  }
  el.connectMac.disabled = true;
  setStatus(t('status.connectingTo', { address }));
  try {
    const data = await macCall(address, key, '/api/notifications', { after: 0 });
    state.mac = { address, key };
    state.lastAddress = address;
    // Start from the relay's latest id: only notifications from now on.
    state.macCursor = { instance: data.instance, id: Number(data.latest) || 0 };
    await Promise.all([save('mac', state.mac), save('macCursor', state.macCursor), save('lastAddress', address)]);
    if (state.prefs.intervalSec > 15) {
      // LAN polling is cheap; the API-oriented default of 30 s feels laggy here.
      state.prefs = { ...state.prefs, intervalSec: 5 };
      renderPrefs();
      void save('prefs', state.prefs);
    }
    beginConnection('mac');
    setStatus(data.source?.status === 'error'
      ? t('status.connectedButWarn', { warning: data.source.error })
      : t('status.connectedMac'));
    schedule(0);
  } catch (error) {
    setBadge(t('badge.error'), 'error');
    setStatus(errorText(error));
  } finally {
    el.connectMac.disabled = false;
  }
}

async function disconnect() {
  stopPolling();
  state.generation += 1;
  const previous = state.source;
  state.source = '';
  state.token = '';
  state.me = null;
  state.cursor = '';
  state.mac = null;
  state.macCursor = null;
  state.history = [];
  state.tab = previous || state.tab;
  users.clear();
  hideCard();
  await Promise.all(['source', 'token', 'me', 'cursor', 'mac', 'macCursor', 'history']
    .map((name) => gm.storage.remove(KEY(name)).catch(() => {})));
  renderHistory();
  renderScreens();
  setBadge(t('badge.notConnected'));
  setStatus(previous === 'api' ? t('status.tokenRemoved') : t('status.macDisconnected'));
}

// --- Settings ----------------------------------------------------------------------

function readPrefs() {
  state.prefs = {
    dm: el.prefDm.checked,
    mentions: el.prefMentions.checked,
    broadcast: el.prefBroadcast.checked,
    allChannels: el.prefAll.checked,
    intervalSec: Number(el.prefInterval.value) || DEFAULT_PREFS.intervalSec,
    showSec: Number(el.prefShow.value),
    headWake: el.prefHeadWake.checked,
    keepScreen: el.prefKeepScreen.checked,
    keepAlive: el.prefKeepAlive.checked,
  };
  void save('prefs', state.prefs);
}

async function applyAwakePrefs() {
  const problems = [
    await setScreenWakeLock(state.prefs.keepScreen),
    await setBackgroundAudio(state.prefs.keepAlive),
  ].filter(Boolean);
  if (problems.length) setStatus(problems.join(' '));
}

for (const input of [el.prefDm, el.prefMentions, el.prefBroadcast, el.prefAll, el.prefShow, el.prefHeadWake]) {
  input.addEventListener('change', readPrefs);
}
// Toggling a checkbox is a user gesture, which iOS requires to start audio.
for (const input of [el.prefKeepScreen, el.prefKeepAlive]) {
  input.addEventListener('change', () => {
    readPrefs();
    void applyAwakePrefs();
  });
}
// After a reload, audio may only start after the next tap on the page.
document.addEventListener('pointerdown', () => {
  if (state.prefs.keepAlive && !backgroundAudioActive()) void setBackgroundAudio(true);
}, { passive: true });
el.prefInterval.addEventListener('change', () => {
  readPrefs();
  if (!poller.running) schedule(state.prefs.intervalSec * 1000);
});

el.tabMac.addEventListener('click', () => { state.tab = 'mac'; renderScreens(); });
el.tabApi.addEventListener('click', () => { state.tab = 'api'; renderScreens(); });
el.connect.addEventListener('click', () => void connectApi());
el.token.addEventListener('keydown', (event) => { if (event.key === 'Enter') void connectApi(); });
el.connectMac.addEventListener('click', () => void connectMac());
el.macKey.addEventListener('keydown', (event) => { if (event.key === 'Enter') void connectMac(); });
el.disconnect.addEventListener('click', () => void disconnect());
el.pollNow.addEventListener('click', () => void poll());
el.test.addEventListener('click', () => {
  deliver([{
    key: `test:${Date.now()}`,
    source: t('test.source'),
    sender: 'HeadsUp for Slack',
    text: t('test.text'),
    time: clock(new Date()),
    timeMs: Date.now(),
  }]);
  setStatus(t('status.testSent'));
});
el.testMac.addEventListener('click', async () => {
  if (state.source !== 'mac') return;
  try {
    await macCall(state.mac.address, state.mac.key, '/api/test');
    setStatus(t('status.testMac'));
    void poll();
  } catch (error) {
    setStatus(errorText(error));
  }
});

// --- Glasses input --------------------------------------------------------------------

const BUTTON_LABELS = { single: 'button.single', double: 'button.double', long: 'button.long' };

async function subscribeGlassesInput() {
  gm.device.onButton((event) => {
    const action = event?.action;
    if (action === 'single') showOlder();
    else if (action === 'double') showNewer();
    else if (action === 'long') toggleCard();
    setStatus(t('status.button', { action: BUTTON_LABELS[action] ? t(BUTTON_LABELS[action]) : (action || t('button.unknown')) }));
  });
  // Only raising/lowering the head is used, like the glasses' own display
  // wake; turns, nods and shakes are ignored so small movements do nothing.
  gm.device.onGesture((event) => {
    if (!state.prefs.headWake || event?.active === false) return;
    if (event?.gesture === 'headRaise') showNewest();
    else if (event?.gesture === 'headLower') hideCard();
  });
  try {
    await gm.device.subscribeEvents(['button', 'imuGesture']);
  } catch {
    try {
      await gm.device.subscribeEvents(['button']);
    } catch (error) {
      setStatus(t('status.buttonUnavailable', { error: error.code || errorText(error) }));
    }
  }
}

// --- Lifecycle ---------------------------------------------------------------------

function onLifecycle(lifecycle) {
  const wasActive = state.active;
  // With background audio playing the page may stay alive on the lock screen;
  // keep polling and try to draw. The host may still reject display calls.
  const keepRunning = lifecycle === 'suspended' && state.prefs.keepAlive && backgroundAudioActive();
  state.active = lifecycle === 'running' || keepRunning;
  if (keepRunning) setBadge(t('badge.background'), 'paused');
  if (!state.active) {
    stopPolling();
    clearTimeout(display.timer);
    display.pageReady = false;
    if (lifecycle === 'suspended') setBadge(t('badge.paused'), 'paused');
    return;
  }
  if (!wasActive) {
    // Back in the foreground: redraw and catch up on missed messages.
    showAt(display.index);
    schedule(0);
  }
}

async function start() {
  localizePage();
  setBadge(t('badge.starting'));
  try {
    await gm.ready();
    gm.on('runtime.lifecycleChanged', (data) => onLifecycle(data?.state));

    const [source, token, me, prefs, cursor, mac, macCursor, lastAddress, history] = await Promise.all([
      load('source', ''), load('token', ''), load('me', null), load('prefs', null), load('cursor', ''),
      load('mac', null), load('macCursor', null), load('lastAddress', ''), load('history', []),
    ]);
    state.prefs = { ...DEFAULT_PREFS, ...(prefs && typeof prefs === 'object' ? prefs : {}) };
    state.history = Array.isArray(history) ? history.slice(0, MAX_HISTORY) : [];
    state.lastAddress = typeof lastAddress === 'string' ? lastAddress : '';
    // Version 0.1.0 stored only a token, without `source`.
    const savedSource = source || (token ? 'api' : '');
    if (savedSource === 'api' && typeof token === 'string' && token && me?.userId) {
      state.source = 'api';
      state.tab = 'api';
      state.token = token;
      state.me = me;
      state.cursor = typeof cursor === 'string' && cursor ? cursor : tsFromMillis(Date.now());
    } else if (savedSource === 'mac' && mac?.address && mac?.key) {
      state.source = 'mac';
      state.mac = { address: mac.address, key: mac.key };
      state.macCursor = macCursor && typeof macCursor.instance === 'string' ? macCursor : null;
    }
    renderPrefs();
    renderHistory();
    renderScreens();

    await subscribeGlassesInput();
    if (state.prefs.keepScreen || state.prefs.keepAlive) void applyAwakePrefs();

    if (state.source) {
      setBadge(t('badge.connecting'));
      schedule(0);
    } else {
      setBadge(t('badge.notConnected'));
      setStatus(t('status.chooseSource'));
    }
  } catch (error) {
    setBadge(t('badge.error'), 'error');
    setStatus(t('status.startFailed', { error: `${error.code || 'ERROR'}: ${errorText(error)}` }));
  }
}

window.addEventListener('pagehide', () => {
  state.closed = true;
  stopPolling();
  clearTimeout(display.timer);
  gm.close();
});

void start();
