// Renders Slack notification cards into GRAY_4 bitmaps for the Web Bridge.
//
// Text is drawn on a Canvas instead of using display.updateText so Cyrillic,
// emoji, and any other script render with the phone's fonts regardless of the
// fonts built into the glasses firmware.

// 576×280 GRAY_4 = 80,640 bytes, which fits a single Channel 6/7 payload
// (limit 81,891 raw / 81,901 decoded bytes) on the 600×350 display.
import { t } from './i18n.js';

export const CARD = Object.freeze({ x: 12, y: 35, width: 576, height: 280 });

const PAD = 22;
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';

export function renderCard(notification, { position = 1, total = 1 } = {}) {
  const { width, height } = CARD;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error(t('glasses.noCanvas'));

  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = 'alphabetic';

  // Header: source on the left, time and position in the history on the right.
  ctx.fillStyle = '#9a9a9a';
  ctx.font = `600 18px ${FONT}`;
  const right = [notification.time, total > 1 ? `${position}/${total}` : ''].filter(Boolean).join('  ·  ');
  ctx.textAlign = 'right';
  ctx.fillText(right, width - PAD, 32);
  const rightWidth = right ? ctx.measureText(right).width + 16 : 0;
  ctx.textAlign = 'left';
  ctx.fillText(ellipsize(ctx, `SLACK  ·  ${notification.source}`, width - PAD * 2 - rightWidth), PAD, 32);

  ctx.strokeStyle = '#444';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(PAD, 46);
  ctx.lineTo(width - PAD, 46);
  ctx.stroke();

  ctx.fillStyle = '#fff';
  ctx.font = `700 30px ${FONT}`;
  ctx.fillText(ellipsize(ctx, notification.sender, width - PAD * 2), PAD, 86);

  ctx.fillStyle = '#e6e6e6';
  ctx.font = `400 25px ${FONT}`;
  const lines = wrapText(ctx, notification.text, width - PAD * 2, 5);
  lines.forEach((line, i) => ctx.fillText(line, PAD, 128 + i * 32));

  return toGray4(ctx, width, height);
}

export function renderBlank() {
  const stride = CARD.width / 2;
  return { ...CARD, stride, pixels: new Uint8Array(stride * CARD.height) };
}

/** Sends a rendered frame through the SDK, preferring LZ4 when it helps. */
export async function pushFrame(gm, frame) {
  const geometry = { x: CARD.x, y: CARD.y, width: CARD.width, height: CARD.height, stride: frame.stride };
  const compressed = compressLz4(frame.pixels);
  if (compressed.length + 14 < frame.pixels.length + 10) {
    await gm.display.updateImageLz4({
      ...geometry,
      decodedSize: frame.pixels.length,
      dataBase64: toBase64(compressed),
    });
  } else {
    await gm.display.updateImage({ ...geometry, dataBase64: toBase64(frame.pixels) });
  }
}

// --- Text layout ---------------------------------------------------------------

function ellipsize(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = Array.from(text);
  while (chars.length && ctx.measureText(`${chars.join('')}…`).width > maxWidth) chars.pop();
  return `${chars.join('')}…`;
}

export function wrapText(ctx, text, maxWidth, maxLines) {
  const lines = [];
  let current = '';
  for (const word of String(text).split(' ').filter(Boolean)) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    // Hard-break words wider than a full line (URLs, long tokens).
    const rest = Array.from(word);
    current = '';
    while (rest.length) {
      if (ctx.measureText(current + rest[0]).width > maxWidth && current) {
        lines.push(current);
        current = '';
      }
      current += rest.shift();
    }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = ellipsize(ctx, `${lines[maxLines - 1]}…`, maxWidth);
  }
  return lines;
}

// --- GRAY_4 + LZ4 (same encoding as the weather example) -----------------------

function toGray4(ctx, width, height) {
  const image = ctx.getImageData(0, 0, width, height).data;
  const stride = width / 2;
  const pixels = new Uint8Array(stride * height);
  for (let i = 0; i < image.length; i += 8) {
    pixels[i / 8] = (nibble(image, i) << 4) | nibble(image, i + 4);
  }
  return { ...CARD, stride, pixels };
}

function nibble(image, offset) {
  const luminance = image[offset] * 0.299 + image[offset + 1] * 0.587 + image[offset + 2] * 0.114;
  return Math.max(0, Math.min(15, Math.round(luminance / 17)));
}

function toBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(binary);
}

export function compressLz4(input) {
  const output = [];
  const dictionary = new Int32Array(65536).fill(-1);
  let anchor = 0;
  let position = 0;
  const hash = (offset) => {
    const value = (input[offset] | input[offset + 1] << 8 | input[offset + 2] << 16 | input[offset + 3] << 24) >>> 0;
    return (Math.imul(value, 2654435761) >>> 16) & 65535;
  };
  const writeLength = (length) => {
    while (length >= 255) { output.push(255); length -= 255; }
    output.push(length);
  };
  while (position + 12 <= input.length) {
    const slot = hash(position);
    const match = dictionary[slot];
    dictionary[slot] = position;
    if (
      match < 0 || position - match > 65535
      || input[match] !== input[position] || input[match + 1] !== input[position + 1]
      || input[match + 2] !== input[position + 2] || input[match + 3] !== input[position + 3]
    ) {
      position += 1;
      continue;
    }
    let matchLength = 4;
    while (position + matchLength < input.length - 5 && input[match + matchLength] === input[position + matchLength]) {
      matchLength += 1;
    }
    const literalLength = position - anchor;
    const encodedMatchLength = matchLength - 4;
    output.push(Math.min(literalLength, 15) << 4 | Math.min(encodedMatchLength, 15));
    if (literalLength >= 15) writeLength(literalLength - 15);
    for (let i = anchor; i < position; i += 1) output.push(input[i]);
    const distance = position - match;
    output.push(distance & 255, distance >>> 8);
    if (encodedMatchLength >= 15) writeLength(encodedMatchLength - 15);
    position += matchLength;
    anchor = position;
  }
  const remaining = input.length - anchor;
  output.push(Math.min(remaining, 15) << 4);
  if (remaining >= 15) writeLength(remaining - 15);
  for (let i = anchor; i < input.length; i += 1) output.push(input[i]);
  return Uint8Array.from(output);
}
