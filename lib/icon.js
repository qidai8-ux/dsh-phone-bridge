// Console artwork, rendered in-process so the bundle ships no binary assets.
//
// The glyph is the same one as the plugin icon: a phone outline with a home
// indicator. It is rasterized here for `apple-touch-icon.png` (iOS ignores SVG
// touch icons) and served as SVG for the browser tab.

import { encodePng } from './png.js';

export const ACCENT = [79, 140, 255]; // #4f8cff

/** Filled rounded rectangle into an RGBA buffer, alpha-blended. */
function fillRoundRect(buf, size, x0, y0, x1, y1, radius, color) {
  const [r, g, b] = color;
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(size, Math.ceil(y1)); y++) {
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(size, Math.ceil(x1)); x++) {
      const cx = Math.min(Math.max(x + 0.5, x0 + radius), x1 - radius);
      const cy = Math.min(Math.max(y + 0.5, y0 + radius), y1 - radius);
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const dist = Math.hypot(dx, dy);
      // 1px analytic edge so the shape stays smooth at 180px.
      const alpha = Math.max(0, Math.min(1, radius - dist + 0.5));
      if (alpha <= 0) continue;
      const i = (y * size + x) * 4;
      const a = alpha;
      buf[i] = Math.round(buf[i] * (1 - a) + r * a);
      buf[i + 1] = Math.round(buf[i + 1] * (1 - a) + g * a);
      buf[i + 2] = Math.round(buf[i + 2] * (1 - a) + b * a);
      buf[i + 3] = Math.round(buf[i + 3] * (1 - a) + 255 * a);
    }
  }
}

function fillCircle(buf, size, cx, cy, radius, color) {
  fillRoundRect(buf, size, cx - radius, cy - radius, cx + radius, cy + radius, radius, color);
}

/**
 * 180x180 (or any square) PNG: white phone outline on a blue rounded tile, so
 * it reads on a home screen as well as in a browser tab.
 */
export function renderIconPng(size = 180) {
  const data = Buffer.alloc(size * size * 4, 0);
  const u = size / 180; // design units
  fillRoundRect(data, size, 10 * u, 10 * u, 170 * u, 170 * u, 40 * u, ACCENT);
  // Phone body: white rounded rect outline drawn as an outer + inner pair.
  const bodyX0 = 60 * u;
  const bodyY0 = 34 * u;
  const bodyX1 = 120 * u;
  const bodyY1 = 146 * u;
  const stroke = 7 * u;
  const white = [255, 255, 255];
  fillRoundRect(data, size, bodyX0, bodyY0, bodyX1, bodyY1, 13 * u, white);
  // Punch the interior back out (transparent reveal of the blue tile).
  fillRoundRect(
    data,
    size,
    bodyX0 + stroke,
    bodyY0 + stroke,
    bodyX1 - stroke,
    bodyY1 - stroke,
    7 * u,
    ACCENT,
  );
  fillCircle(data, size, 90 * u, 128 * u, 5 * u, white);
  fillRoundRect(data, size, 80 * u, 44 * u, 100 * u, 48 * u, 2 * u, white);
  return encodePng({ width: size, height: size, channels: 4, data });
}

export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180" width="180" height="180">
  <rect x="10" y="10" width="160" height="160" rx="40" fill="#4f8cff"/>
  <rect x="60" y="34" width="60" height="112" rx="13" fill="none" stroke="#fff" stroke-width="7"/>
  <circle cx="90" cy="128" r="5" fill="#fff"/>
  <rect x="80" y="44" width="20" height="4" rx="2" fill="#fff"/>
</svg>`;

export const MANIFEST = {
  name: '手机投屏控制台',
  short_name: '手机控制台',
  description: '在浏览器里触屏操控已连接的 Android 手机。',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#0e1116',
  theme_color: '#0e1116',
  icons: [
    { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
  ],
};

let cachedIcon;
/** Rendered once per process; the bytes never change. */
export function iconPng() {
  if (!cachedIcon) cachedIcon = renderIconPng(180);
  return cachedIcon;
}
