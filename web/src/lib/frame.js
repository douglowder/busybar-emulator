/* Frame drawing shared by the browser renderer and server.js: turns a draw's
   elements into a 72×16 RGB buffer (raw colors, before gamma and brightness).
   Images and animations need decoders that only the browser has, so the caller
   passes them in as hooks; without hooks those elements stay blank. */
import { rasterize, spaceWidth } from "./atlas.js";

export const W = 72, H = 16;

export function parseColor(c) {
  if (c == null) return [255, 255, 255, 1];
  const s = String(c).trim().replace(/^0x/i, "").replace(/^#/, "");
  let r = 255, g = 255, b = 255, a = 255;
  if (s.length >= 6) { r = parseInt(s.slice(0, 2), 16); g = parseInt(s.slice(2, 4), 16); b = parseInt(s.slice(4, 6), 16); }
  if (s.length >= 8) a = parseInt(s.slice(6, 8), 16);
  return [r, g, b, a / 255];
}

const ALIGN = { top_left: [0, 0], top_mid: [0.5, 0], top_right: [1, 0], mid_left: [0, 0.5], center: [0.5, 0.5], mid_right: [1, 0.5], bottom_left: [0, 1], bottom_mid: [0.5, 1], bottom_right: [1, 1] };
export function anchor(el, w, h) { const a = ALIGN[el.align] || ALIGN.top_left; return [(el.x | 0) - Math.round(w * a[0]), (el.y | 0) - Math.round(h * a[1])]; }

export const ICONS = {
  sun: ["...#...", ".#.#.#.", "..###..", "###.###", "..###..", ".#.#.#.", "...#..."],
  cloud: ["..###..", ".#####.", "#######", "#######", "..###..", ".......", "......."],
  heart: [".##.##.", "#######", "#######", ".#####.", "..###..", "...#...", "......."],
  check: ["......#", ".....#.", "#...#..", ".#.#...", "..#....", ".......", "......."],
  bolt: ["...##..", "..##...", ".####..", "...##..", "..##...", "..#....", ".#....."],
};

const XPM_NAMED = { black: "#000000", white: "#FFFFFF", red: "#FF0000", green: "#00FF00", blue: "#0000FF", yellow: "#FFFF00", cyan: "#00FFFF", magenta: "#FF00FF", gray: "#808080", grey: "#808080" };
// Hex of 3, 6, 9 or 12 digits → [r, g, b] (top 8 bits of each channel).
function xpmHex(v) {
  const s = v.slice(1), n = s.length / 3;
  if (![1, 2, 3, 4].includes(n) || !/^[0-9a-f]+$/i.test(s)) return null;
  const ch = (i) => { const part = s.slice(i * n, (i + 1) * n); return n === 1 ? parseInt(part + part, 16) : parseInt(part.slice(0, 2), 16); };
  return [ch(0), ch(1), ch(2)];
}
const xpmCache = new Map();
// XPM2 text → { w, h, px: Array<[r,g,b] | null> }, or null when malformed.
export function parseXpm2(data) {
  if (typeof data !== "string") return null;
  const hit = xpmCache.get(data); if (hit !== undefined) return hit;
  let out = null;
  const lines = data.split(/\r?\n/);
  if (/^!\s*XPM2/.test(lines[0] || "")) {
    const [w, h, nc, cpp] = (lines[1] || "").trim().split(/\s+/).map(Number);
    if (w > 0 && h > 0 && nc > 0 && cpp > 0 && lines.length >= 2 + nc + h) {
      const colors = new Map();
      for (let i = 0; i < nc; i++) {
        const line = lines[2 + i], key = line.slice(0, cpp), words = line.slice(cpp).trim().split(/\s+/);
        let rgb = null;
        for (const visual of ["c", "g", "g4", "m"]) {
          const at = words.indexOf(visual); if (at < 0 || at + 1 >= words.length) continue;
          const v = words[at + 1].toLowerCase();
          rgb = v === "none" ? null : v.startsWith("#") ? xpmHex(v) : (XPM_NAMED[v] ? xpmHex(XPM_NAMED[v]) : null);
          break;
        }
        colors.set(key, rgb);
      }
      const px = new Array(w * h).fill(null);
      for (let y = 0; y < h; y++) { const row = lines[2 + nc + y]; for (let x = 0; x < w; x++) px[y * w + x] = colors.get(row.slice(x * cpp, (x + 1) * cpp)) || null; }
      out = { w, h, px };
    }
  }
  if (xpmCache.size > 64) xpmCache.clear();
  xpmCache.set(data, out);
  return out;
}

export function createFrame() {
  const buf = new Float32Array(W * H * 3);
  let clip = null;
  function px(x, y, r, g, b) { x |= 0; y |= 0; if (x < 0 || x >= W || y < 0 || y >= H) return; if (clip && (x < clip[0] || x > clip[1])) return; const i = (y * W + x) * 3; buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; }
  function pxa(x, y, r, g, b, a) { if (a >= 1) return px(x, y, r, g, b); x |= 0; y |= 0; if (x < 0 || x >= W || y < 0 || y >= H) return; if (clip && (x < clip[0] || x > clip[1])) return; const i = (y * W + x) * 3; buf[i] = buf[i] * (1 - a) + r * a; buf[i + 1] = buf[i + 1] * (1 - a) + g * a; buf[i + 2] = buf[i + 2] * (1 - a) + b * a; }
  function blitMask(m, ox, oy, r, g, b) { for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.mask[y * m.w + x]) px(ox + x, oy + y, r, g, b); }
  function drawMonoIcon(name, x, y, r, g, b) { const ic = ICONS[name]; if (!ic) return false; for (let ry = 0; ry < ic.length; ry++) for (let rx = 0; rx < ic[ry].length; rx++) if (ic[ry][rx] === "#") px(x + rx, y + ry, r, g, b); return true; }

  function lerpC(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t]; }
  function drawRect(el) {
    const w = el.width | 0, h = el.height | 0; if (w <= 0 || h <= 0) return;
    const [dx, dy] = anchor(el, w, h); const fill = el.fill || "none";
    const fc = (el.fill_colors && el.fill_colors[0]) ? parseColor(el.fill_colors[0]) : null;
    const fc2 = (el.fill_colors && el.fill_colors[1]) ? parseColor(el.fill_colors[1]) : fc;
    if (fill !== "none" && fc) for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) { let c = fc; if (fill === "gradient_h") c = lerpC(fc, fc2, w > 1 ? xx / (w - 1) : 0); else if (fill === "gradient_v") c = lerpC(fc, fc2, h > 1 ? yy / (h - 1) : 0); pxa(dx + xx, dy + yy, c[0], c[1], c[2], c[3]); }
    const bw = el.border_width == null ? 1 : el.border_width | 0;
    if (bw > 0) { const [br, bg, bb, ba] = el.border_color ? parseColor(el.border_color) : [255, 255, 255, 1]; for (let k = 0; k < bw; k++) for (let xx = 0; xx < w; xx++) { pxa(dx + xx, dy + k, br, bg, bb, ba); pxa(dx + xx, dy + h - 1 - k, br, bg, bb, ba); } for (let k = 0; k < bw; k++) for (let yy = 0; yy < h; yy++) { pxa(dx + k, dy + yy, br, bg, bb, ba); pxa(dx + w - 1 - k, dy + yy, br, bg, bb, ba); } }
  }
  function drawCountdown(el, nowUnix) {
    const ts = parseInt(el.timestamp, 10) || 0; let sec = el.direction === "time_since" ? nowUnix - ts : ts - nowUnix; if (sec < 0) sec = 0;
    const hh = Math.floor(sec / 3600), mm = Math.floor(sec % 3600 / 60), ss = Math.floor(sec % 60);
    const showH = el.show_hours === "always" || hh > 0;
    const str = (showH ? String(hh).padStart(2, "0") + ":" : "") + String(mm).padStart(2, "0") + ":" + String(ss).padStart(2, "0");
    const [r, g, b] = parseColor(el.color || "#FFFFFFFF"); const m = rasterize(str, "bold"); if (!m) return;
    const [dx, dy] = anchor(el, m.w, m.h); blitMask(m, dx, dy, r, g, b);
  }
  function drawXpm(el, op) {
    const img = parseXpm2(el.data); if (!img) return;
    const [dx, dy] = anchor(el, img.w, img.h);
    for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) { const c = img.px[y * img.w + x]; if (c) pxa(dx + x, dy + y, c[0], c[1], c[2], op); }
  }

  const scrollState = new Map();
  function drawText(el, idx, t, dt, appName, seen) {
    const [r, g, b] = parseColor(el.color || "#FFFFFFFF");
    const txt = String(el.text == null ? "" : el.text);
    const m = rasterize(txt, el.font); if (!m) return;
    if (el.scroll_rate > 0) {
      const a = ALIGN[el.align] || ALIGN.top_left;
      const boxW = el.width ? el.width : (W - (el.x | 0));
      const bx = (el.x | 0) - Math.round(boxW * a[0]); const by = (el.y | 0) - Math.round(m.h * a[1]);
      if (m.w <= boxW) { clip = [bx, bx + boxW - 1]; blitMask(m, bx, by, r, g, b); clip = null; return; }
      const gap = Math.max(3, spaceWidth(el.font) * 3), fullW = m.w + gap, pxPerSec = el.scroll_rate / 60;
      const key = (appName || "") + "|" + (el.id != null ? el.id : "#" + idx) + "|" + txt + "|" + boxW; seen.add(key);
      let st = scrollState.get(key); if (!st) { st = { off: 0, born: t, pauseUntil: 0 }; scrollState.set(key, st); }
      const startDelay = (el.scroll_start_delay || 0) / 1000, repeatDelay = (el.scroll_repeat_delay || 0) / 1000;
      if (t - st.born >= startDelay && t >= st.pauseUntil) { st.off += pxPerSec * dt; if (st.off >= fullW) { st.off -= fullW; if (repeatDelay > 0) st.pauseUntil = t + repeatDelay; } }
      const o = Math.floor(st.off); clip = [bx, bx + boxW - 1]; blitMask(m, bx - o, by, r, g, b); blitMask(m, bx - o + fullW, by, r, g, b); clip = null;
      return;
    }
    const [dx, dy] = anchor(el, m.w, m.h);
    if (el.width) { clip = [dx, dx + el.width - 1]; blitMask(m, dx, dy, r, g, b); clip = null; } else blitMask(m, dx, dy, r, g, b);
  }

  // opts: { t, dt, stamp, appName, nowUnix, hooks: { animation(el, op), image(el, op) } }.
  // A hook returns true when it drew (or owns) the element.
  function drawFrame(elements, opts) {
    const { t, dt = 0, stamp = t, appName = null, nowUnix = Date.now() / 1000, hooks = {} } = opts;
    const age = t - stamp, seen = new Set();
    for (let idx = 0; idx < elements.length; idx++) {
      const el = elements[idx]; if (!el || typeof el !== "object") continue;
      if (el.display === "back") continue;
      if (el.timeout && age > el.timeout) continue;
      if (el.display_until && nowUnix > +el.display_until) continue;
      const op = el.opacity == null ? 1 : Math.max(0, Math.min(1, el.opacity / 100));
      if (el.type === "animation") { if (hooks.animation) hooks.animation(el, op); continue; }
      if (el.type === "rectangle") { drawRect(el); continue; }
      if (el.type === "countdown") { drawCountdown(el, nowUnix); continue; }
      if (el.type === "xpmbitmap") { drawXpm(el, op); continue; }
      if (el.type === "image" || el.path || el.stock_path) {
        if (hooks.image && hooks.image(el, op)) continue;
        const [r, g, b] = parseColor(el.color || "#FFFFFFFF");
        const name = el.stock_path || el.path;
        if (name) drawMonoIcon(name, el.x | 0, el.y | 0, r, g, b);
        continue;
      }
      drawText(el, idx, t, dt, appName, seen);
    }
    if (scrollState.size > 40) for (const k of scrollState.keys()) if (!seen.has(k)) scrollState.delete(k);
  }

  return { buf, px, pxa, blitMask, clear() { buf.fill(0); }, drawFrame };
}
