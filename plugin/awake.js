// Experimental helpers that try to keep the plugin running on iOS.
//
// - Screen wake lock keeps the display on while the plugin is visible.
// - A looping silent audio track may keep the WebView alive on the lock
//   screen if the host App has the iOS background-audio mode. Neither is
//   guaranteed by the MemoMind host; both must be verified on the phone.

import { t } from './i18n.js';

let wakeLock = null;
let wantWakeLock = false;

export function wakeLockSupported() {
  return typeof navigator !== 'undefined' && Boolean(navigator.wakeLock?.request);
}

/** Returns '' on success or a human-readable reason. */
export async function setScreenWakeLock(enabled) {
  wantWakeLock = enabled;
  if (!enabled) {
    await wakeLock?.release().catch(() => {});
    wakeLock = null;
    return '';
  }
  if (!wakeLockSupported()) return t('awake.unsupported');
  if (wakeLock) return '';
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
    return '';
  } catch (error) {
    return t('awake.failed', { error: error?.message || error });
  }
}

// The system drops the lock when the page is hidden; take it again on return.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (wantWakeLock && document.visibilityState === 'visible') void setScreenWakeLock(true);
  });
}

let audio = null;

function silentWavUrl(seconds = 2, sampleRate = 8000) {
  const samples = seconds * sampleRate;
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const text = (offset, value) => { for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples * 2, true);
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

export function backgroundAudioActive() {
  return Boolean(audio && !audio.paused);
}

/** Returns '' on success or a reason. Must be called from a user gesture the first time. */
export async function setBackgroundAudio(enabled) {
  if (!enabled) {
    audio?.pause();
    return '';
  }
  if (!audio) {
    audio = new Audio(silentWavUrl());
    audio.loop = true;
    audio.setAttribute('playsinline', '');
  }
  try {
    await audio.play();
    return '';
  } catch (error) {
    return error?.name === 'NotAllowedError'
      ? t('awake.tap')
      : t('awake.audioFailed', { error: error?.message || error });
  }
}
