// S-kit · the product's room page, redrawn once in its own light look for all three style samples.
// Source of truth: the captures in films/B/captures/zh (3a-room, 3b-picker, 3b-shared, 4a-invite, 4a-copied,
// 5a-phone-play) and the product's palette and icons. Every label comes from STRINGS.ui (src/client/locales/zh.ts).
// Simplified on purpose: one room, its left panel, its stage with the shares, its couch strip; no chat history.
// Plain HTML (crisp text) and SVG; every animated value is set by the film from film time.
import { h, s } from '../../engine/core.js';
import { clamp, lerp, E } from './kit.js';

export const UI = {
  primary: '#2765CE', primaryD: '#1D4E9E', ink: '#29374A', paper: '#FFFEFB', wall: '#F3F5F8', line: '#D4D6D8',
  muted: '#5F6976', selected: '#E5EFFF', rowSel: '#E9ECF0', pill: '#E3E6EA', live: '#2FA66A', stop: '#D93A3A',
  couch: '#E8AC62', couchD: '#CF8A3E', dark: '#1B1D22',
};
/** The product's people colours as the product draws them (flat), keyed by the film's cast. */
export const PAWN = { tuan: '#3CC47C', yuan: '#3FA9FF', dian: '#A77CF2', cong: '#FF9440' };

const f2 = v => (+v).toFixed(2);
// product icons, 24-unit view box, stroke 2, round caps (src/client/ui/icons.tsx, engine/icons.js)
const IC = {
  cast: '<path d="M4 16a4 4 0 0 1 4 4M4 12a8 8 0 0 1 8 8"/><circle cx="4" cy="20" r="1.2" fill="currentColor" stroke="none"/><path d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  check: '<path d="M4 12.5 9.5 18 20 6.5"/>',
  couch: '<path d="M5 12V8a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v4M6 19v2m12-2v2"/><path d="M5 15h14v-3a2 2 0 0 1 4 0v5a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2v-5a2 2 0 0 1 4 0Z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  mic: '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/>',
  headphones: '<path d="M3 14v-2a9 9 0 0 1 18 0v2"/><rect x="3" y="12" width="5" height="9" rx="2"/><rect x="16" y="12" width="5" height="9" rx="2"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  display: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4m-4 0h8"/>',
  window: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 9h20M6 6.5h.01M9 6.5h.01"/>',
  camera: '<rect x="2" y="6" width="14" height="12" rx="3"/><path d="m16 10 6-3v10l-6-3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.9 5.6 3.9 9s-1.4 6.4-3.9 9c-2.5-2.6-3.9-5.6-3.9-9S9.5 5.6 12 3Z"/>',
  speaker: '<path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16 9a4.2 4.2 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
  people: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.6 2.7-6 6-6s6 2.4 6 6"/><circle cx="17" cy="9" r="2.6"/><path d="M16.5 14c2.8.2 4.5 2.4 4.5 5.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  send: '<path d="M4 12 20 4l-4 16-4-6.5Z"/><path d="M12 13.5 20 4"/>',
  door: '<path d="M6 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17M3 21h18"/><circle cx="14.5" cy="12" r=".9" fill="currentColor" stroke="none"/>',
  grid: '<rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/>',
  focus: '<rect x="3" y="3" width="18" height="12" rx="2"/><rect x="3" y="18" width="7" height="3" rx="1"/><rect x="14" y="18" width="7" height="3" rx="1"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  chat: '<path d="M5 4h14a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3v-4a3 3 0 0 1-2-3V7a3 3 0 0 1 3-3Z"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
};
/** The product's mark: the television with antenna, eye, wink and legs (32-unit view box, stroked). */
export const MARK = '<path d="M10.4 3.6 16 7.8 21.6 3.6"/><rect x="3.6" y="7.8" width="24.8" height="18.2" rx="5.4"/><circle cx="11.4" cy="17.5" r="1.85" fill="currentColor" stroke="none"/><path d="M18.4 17.9c1.3-1.85 3.5-1.85 4.8 0M9.8 29.2 12 26m10.2 3.2L20 26"/>';

/** A product icon as an <svg>. */
export function ic(name, { size = 28, color = UI.ink, sw = 2 } = {}) {
  const el = s('svg', { viewBox: name === 'mark' ? '0 0 32 32' : '0 0 24 24', width: size, height: size, fill: 'none', stroke: color, 'stroke-width': sw, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  el.style.color = color;
  el.style.flex = 'none';
  el.style.display = 'block';
  el.innerHTML = name === 'mark' ? MARK : IC[name];
  return el;
}
let meter = null;
/** The width a line of text takes in a loaded face, `font` as CSS writes it (a canvas: a hidden page measures none). */
export function textW(text, font) {
  meter ??= document.createElement('canvas').getContext('2d');  // made on first use: importing needs no page
  meter.font = font;
  return meter.measureText(text).width;
}
/**
 * A label's font size: `size`, or smaller just as needed for its words to fit `room` px, for a language whose words
 * run longer than the ones a page was laid out for. `font(size)` is the CSS font at a size.
 */
export function fitSize(text, font, size, room) {
  const w = textW(text, font(size));
  return w > room ? Math.floor((size * room) / w * 10) / 10 : size;
}

/** An absolutely placed HTML box (border-box). */
export function box(parent, x, y, w, hh, style = {}, text) {
  const el = h('div', { class: 'abs', text }, parent);
  Object.assign(el.style, { left: x + 'px', top: y + 'px', width: w == null ? 'auto' : w + 'px', height: hh == null ? 'auto' : hh + 'px', boxSizing: 'border-box' }, style);
  return el;
}
const flexRow = (parent, style = {}) => { const el = h('div', {}, parent); Object.assign(el.style, { display: 'flex', alignItems: 'center', whiteSpace: 'nowrap', boxSizing: 'border-box' }, style); return el; };

/** The product's small pawn avatar (flat, no outline), as an <svg> `size` px tall. */
export function avatar(who, size = 40, { crown = false, phones = false, cast = false } = {}) {
  const el = s('svg', { viewBox: '-38 -134 76 138', width: size * 0.55, height: size });
  el.style.flex = 'none';
  el.style.display = 'block';
  el.style.overflow = 'visible';
  const c = PAWN[who] || '#999';
  s('path', { d: 'M-35-7c0-33 12.5-50 35-50s35 17 35 50q0 7-7.5 7h-55Q-35 0-35-7Z', fill: c }, el);
  s('circle', { cx: 0, cy: -90, r: 20, fill: c }, el);
  s('circle', { cx: -7, cy: -89, r: 3.2, fill: UI.ink }, el);
  s('circle', { cx: 7, cy: -89, r: 3.2, fill: UI.ink }, el);
  if (phones) {
    s('path', { d: 'M-22-88c0-30 44-30 44 0', fill: 'none', stroke: '#2B2840', 'stroke-width': 4 }, el);
    s('rect', { x: -27, y: -96, width: 9, height: 15, rx: 4.5, fill: '#2B2840' }, el);
    s('rect', { x: 18, y: -96, width: 9, height: 15, rx: 4.5, fill: '#2B2840' }, el);
  }
  if (crown) s('path', { d: 'M-14-112-18-126-6-120 0-129 6-120 18-126 14-112Z', fill: '#FFD23F' }, el);
  if (cast) { const g = s('g', { transform: 'translate(-13 -36) scale(1.1)', fill: 'none', stroke: '#fff', 'stroke-width': 2.4, 'stroke-linecap': 'round' }, el); g.innerHTML = IC.cast; }
  return el;
}

/** The product's switch. set(k): 0 off .. 1 on. */
export function toggle(parent, { x, y, w = 76, hh = 42 }) {
  const el = box(parent, x, y, w, hh, { borderRadius: '999px', background: UI.line });
  const knob = box(el, 4, 4, hh - 8, hh - 8, { borderRadius: '999px', background: '#FFFFFF', boxShadow: '0 2px 4px rgba(0,0,0,.2)' });
  return {
    el,
    set(k) {
      el.style.background = k > 0.5 ? UI.primary : UI.line;
      knob.style.transform = `translateX(${f2(k * (w - hh))}px) scale(${f2(1 + 0.18 * Math.sin(Math.PI * clamp(k)))})`;
    },
  };
}

/**
 * A share tile: a dark picture area and the title bar under it (sharer's avatar, title, the sound icon).
 * The picture is an <svg> the film draws into (pic, picW, picH).
 */
export function tile(parent, F, { w, hh, title, who }) {
  const el = box(parent, 0, 0, w, hh, { background: '#FFFFFF', borderRadius: '20px', overflow: 'hidden', border: `3px solid ${UI.ink}`, transformOrigin: '50% 50%' });
  const barH = 58, picW = w - 6, picH = hh - 6 - barH;
  const pic = s('svg', { width: picW, height: picH, viewBox: `0 0 ${picW} ${picH}`, style: 'position:absolute;left:0;top:0;display:block;background:#1B1D22;overflow:hidden' }, el);
  const bar = box(el, 0, picH, picW, barH, { display: 'flex', alignItems: 'center', gap: '12px', padding: '0 18px', font: `800 26px ${F.ui}`, color: UI.ink, whiteSpace: 'nowrap', background: '#FFFFFF' });
  bar.appendChild(avatar(who, 36));
  h('span', { text: title }, bar);
  const sp = h('div', {}, bar);
  Object.assign(sp.style, { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '6px' });
  const spk = ic('speaker', { size: 32, color: UI.ink, sw: 2.2 });
  sp.appendChild(spk);
  return { el, pic, picW, picH, bar, spk };
}

/**
 * The name tags on the strip (strip units): a pill at least `w` wide that grows with its name up to the seat's width,
 * as the product's does; the names share one size, the product's, or smaller as needed for the longest to fit.
 */
const TAG = { w: 52, max: 70, pad: 5, size: 14 };
/** The product couch strip with small pawns and their name tags (the room's own couch, as the page draws it). */
export function couchStrip(parent, F, { w = 760, names, who }) {
  const hh = w * 0.3;
  const el = s('svg', { width: w, height: hh, viewBox: '0 0 400 120', style: 'position:absolute;left:0;top:0;overflow:visible' }, parent);
  const tagFont = z => `800 ${z}px ${F.ui}`;
  const tagSize = Math.min(...who.map(wh => fitSize(names[wh], tagFont, TAG.size, TAG.max - 2 * TAG.pad)));
  s('rect', { x: 22, y: 40, width: 356, height: 62, rx: 24, fill: UI.couch }, el);
  s('rect', { x: 8, y: 62, width: 34, height: 46, rx: 14, fill: UI.couchD }, el);
  s('rect', { x: 358, y: 62, width: 34, height: 46, rx: 14, fill: UI.couchD }, el);
  s('rect', { x: 60, y: 102, width: 5, height: 9, rx: 2, fill: UI.ink }, el);
  s('rect', { x: 335, y: 102, width: 5, height: 9, rx: 2, fill: UI.ink }, el);
  const seats = who.map((wh, i) => {
    const cx = 92 + i * 72, c = PAWN[wh];
    const g = s('g', {}, el);
    s('path', { d: `M${cx - 16} 84c0-15 6-22 16-22s16 7 16 22z`, fill: c }, g);
    s('circle', { cx, cy: 50, r: 10, fill: c }, g);
    s('circle', { cx: cx - 3.6, cy: 50.5, r: 1.6, fill: UI.ink }, g);
    s('circle', { cx: cx + 3.6, cy: 50.5, r: 1.6, fill: UI.ink }, g);
    if (i === 0) {
      s('path', { d: `M${cx - 7} 40l-2-7 6 3 3-5 3 5 6-3-2 7z`, fill: '#FFD23F' }, g);
      s('path', { d: `M${cx - 6} 22h12l-6 8z`, fill: UI.live }, g);
    }
    const tw = Math.max(TAG.w, textW(names[wh], tagFont(tagSize)) + 2 * TAG.pad);
    s('rect', { x: cx - tw / 2, y: 86, width: tw, height: 22, rx: 11, fill: '#FFFFFF' }, g);
    s('text', { x: cx, y: 102, 'text-anchor': 'middle', 'font-family': F.ui, 'font-weight': 800, 'font-size': tagSize, fill: UI.ink, text: names[wh] }, g);
    return g;
  });
  return { el, seats, hh };
}

/**
 * The room page window, desktop layout, W × H UI px (the film scales it). Returns parts and set(st):
 *   st.present: 0..4 people present (the room row's dots and the couch strip seats)
 *   st.invite: 0..1 popover in, st.copied: bool, st.copyPress / st.linkPress / st.sharePress: 0..1 pressed depth
 *   st.picker: 0..1 picker in, st.sound: 0..1 sound switch, st.cardPress: 0..1, st.cardHover: bool
 *   st.shares: [{k (0..1 arrival), ...}] — layout handled by the film through tileSlot(n, i)
 *   st.strip: show the page's own couch strip
 */
export function roomPage(parent, F, L, { W = 1440, H = 860 } = {}) {
  const el = box(parent, 0, 0, W, H, { background: UI.paper, borderRadius: '28px', overflow: 'hidden', border: `3px solid ${UI.ink}`, transformOrigin: '50% 50%' });
  const TOP = 84, LEFT = 318;
  // top bar
  const top = box(el, 0, 0, W - 6, TOP, { borderBottom: `2px solid ${UI.line}`, background: UI.paper });
  const markBox = box(top, 26, 16, 52, 52, {});
  markBox.appendChild(ic('mark', { size: 52, color: UI.ink, sw: 2.2 }));
  const titleRow = flexRow(top, { position: 'absolute', left: (LEFT + 24) + 'px', top: '0', height: TOP + 'px', gap: '14px', font: `800 32px ${F.ui}`, color: UI.ink });
  titleRow.appendChild(ic('couch', { size: 34, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.lounge }, titleRow);
  // (the link button follows the room's name in the row; the invite popover hangs under it)
  const linkX = Math.round(LEFT + 24 + 34 + 14 + textW(L.ui.lounge, `800 32px ${F.ui}`) + 14);
  const linkBtn = box(top, 0, 14, 56, 56, { position: 'relative', borderRadius: '14px', display: 'flex', alignItems: 'center', justifyContent: 'center', transformOrigin: '50% 50%' });
  linkBtn.style.position = 'static';
  titleRow.appendChild(linkBtn);
  linkBtn.appendChild(ic('link', { size: 32, color: UI.ink, sw: 2.2 }));
  // right side: grid / focus (the product's 平铺 / 聚焦), people
  const seg = flexRow(top, { position: 'absolute', right: '96px', top: '16px', height: '52px', borderRadius: '14px', background: UI.wall, padding: '0 6px', gap: '4px', font: `700 24px ${F.ui}`, color: UI.ink });
  const segGrid = flexRow(seg, { height: '42px', padding: '0 14px', gap: '8px', borderRadius: '10px' });
  segGrid.appendChild(ic('grid', { size: 24, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.grid }, segGrid);
  const segFocus = flexRow(seg, { height: '42px', padding: '0 14px', gap: '8px', borderRadius: '10px' });
  segFocus.appendChild(ic('focus', { size: 24, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.focus }, segFocus);
  const ppl = box(top, W - 6 - 76, 16, 52, 52, { display: 'flex', alignItems: 'center', justifyContent: 'center' });
  ppl.appendChild(ic('people', { size: 32, color: UI.ink, sw: 2.2 }));
  // left panel
  const left = box(el, 0, TOP, LEFT, H - 6 - TOP, { borderRight: `2px solid ${UI.line}`, background: UI.wall });
  const hdr = flexRow(left, { position: 'absolute', left: '28px', top: '22px', gap: '12px', font: `800 24px ${F.ui}`, color: UI.muted });
  hdr.appendChild(ic('sidebar', { size: 26, color: UI.muted, sw: 2.2 }));
  h('span', { text: L.ui.rooms }, hdr);
  const roomRow = box(left, 16, 72, LEFT - 34, 96, { borderRadius: '18px', background: UI.rowSel });
  box(roomRow, -16, 24, 6, 48, { background: UI.primary, borderRadius: '0 4px 4px 0' });
  const rr1 = flexRow(roomRow, { position: 'absolute', left: '18px', top: '12px', gap: '12px', font: `800 28px ${F.ui}`, color: UI.ink });
  rr1.appendChild(ic('couch', { size: 30, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.lounge }, rr1);
  const dots = flexRow(roomRow, { position: 'absolute', left: '62px', top: '56px', gap: '5px' });
  dots.appendChild(ic('lock', { size: 22, color: UI.muted, sw: 2.2 }));
  const dotPawns = ['tuan', 'dian', 'yuan', 'cong'].map(wh => { const a = avatar(wh, 26); dots.appendChild(a); return a; });
  // voice controls and the share button at the bottom
  const vc = flexRow(left, { position: 'absolute', left: '28px', bottom: '214px', gap: '8px', font: `700 22px ${F.ui}`, color: UI.muted });
  h('span', { text: L.ui.voice }, vc);
  vc.appendChild(ic('chevron', { size: 22, color: UI.muted, sw: 2.4 }));
  const vRow = flexRow(left, { position: 'absolute', left: '28px', bottom: '138px', gap: '2px' });
  for (const n of ['mic', 'headphones']) {
    const b = flexRow(vRow, { width: '64px', height: '58px', justifyContent: 'center', background: UI.pill, borderRadius: n === 'mic' ? '16px 0 0 16px' : '0 16px 16px 0' });
    b.appendChild(ic(n, { size: 30, color: UI.ink, sw: 2.2 }));
  }
  const door = flexRow(vRow, { width: '58px', height: '58px', justifyContent: 'center', marginLeft: '14px' });
  door.appendChild(ic('door', { size: 30, color: UI.ink, sw: 2.2 }));
  const SB = { w: LEFT - 44, pad: 24, icon: 34, gap: 14, chev: 64, clear: 12 };
  const shareBtn = box(left, 22, H - 6 - TOP - 124, SB.w, 78, { display: 'flex', alignItems: 'center', background: UI.primary, borderRadius: '18px', color: '#fff', font: `800 30px ${F.ui}`, transformOrigin: '50% 50%', boxShadow: `0 5px 0 ${UI.primaryD}` });
  const sbMain = flexRow(shareBtn, { flex: '1', height: '100%', padding: `0 0 0 ${SB.pad}px`, gap: `${SB.gap}px` });
  sbMain.appendChild(ic('cast', { size: SB.icon, color: '#fff', sw: 2.4 }));
  // (the button is the panel's width: longer words take a smaller size, clear of the chevron's divider)
  const sbSize = fitSize(L.ui.startShare, z => `800 ${z}px ${F.ui}`, 30, SB.w - SB.chev - SB.pad - SB.icon - SB.gap - SB.clear);
  h('span', { text: L.ui.startShare, style: { fontSize: sbSize + 'px' } }, sbMain);
  const sbChev = flexRow(shareBtn, { width: `${SB.chev}px`, height: '100%', justifyContent: 'center', borderLeft: '2px solid rgba(255,255,255,.35)' });
  sbChev.appendChild(ic('chevron', { size: 28, color: '#fff', sw: 2.6 }));
  // stage
  const SX = LEFT, SY = TOP, SW = W - 6 - LEFT, SH = H - 6 - TOP;
  const stage = box(el, SX, SY, SW, SH, { overflow: 'hidden' });
  const comp = flexRow(stage, { position: 'absolute', left: '28px', right: '28px', bottom: '24px', height: '76px', border: `2px solid ${UI.line}`, borderRadius: '20px', background: '#fff', padding: '0 24px', gap: '20px', font: `500 28px ${F.ui}`, color: UI.muted });
  comp.appendChild(ic('plus', { size: 30, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.placeholder }, comp);
  const sendI = ic('send', { size: 30, color: UI.muted, sw: 2 });
  sendI.style.marginLeft = 'auto';
  comp.appendChild(sendI);
  // the room's heading, as the page shows it above the conversation while nothing is shared
  const head = flexRow(stage, { position: 'absolute', left: '30px', top: '24px', gap: '14px', font: `800 30px ${F.ui}`, color: UI.ink });
  head.appendChild(ic('couch', { size: 34, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.lounge }, head);
  const rule = box(stage, 30, 86, SW - 60, 2, { background: UI.line });
  const stripHost = box(stage, 0, 0, SW, SH, { pointerEvents: 'none' });
  const strip = couchStrip(stripHost, F, { w: 640, names: L.names, who: ['tuan', 'dian', 'yuan', 'cong'] });
  strip.el.style.left = f2((SW - 640) / 2) + 'px';
  strip.el.style.top = f2(SH - 24 - 76 - 24 - strip.hh) + 'px';
  const tiles = box(stage, 0, 0, SW, SH, {});
  // invite popover (anchored under the link button): its inset, border and copy button; at least 560 wide, and wider
  // when the copy button's words need it, as the product's grows with its full-width button
  const IV = { inset: 28, border: 3, pad: 30, icon: 30, gap: 12 };
  const copyW = IV.pad + IV.icon + IV.gap + textW(L.ui.copyLink, `800 28px ${F.ui}`) + IV.pad;
  const invW = Math.max(560, Math.ceil(2 * IV.inset + 2 * IV.border + copyW));
  const inv = box(el, linkX, TOP - 8, invW, 330, { background: '#fff', border: `${IV.border}px solid ${UI.ink}`, borderRadius: '24px', transformOrigin: '18% 0%', boxShadow: '0 18px 40px rgba(20,24,40,.18)' });
  const invT = flexRow(inv, { position: 'absolute', left: '28px', top: '22px', font: `800 30px ${F.ui}`, color: UI.ink, gap: '12px' });
  h('span', { text: L.ui.lounge }, invT);
  const invX = box(inv, invW - 6 - 64, 18, 44, 44, {});
  invX.appendChild(ic('x', { size: 30, color: UI.ink, sw: 2.2 }));
  box(inv, 28, 84, 500, 40, { font: `500 24px ${F.ui}`, color: UI.muted, whiteSpace: 'nowrap' }, L.ui.privateNote);
  const copyBtn = box(inv, IV.inset, 136, null, 72, { display: 'flex', alignItems: 'center', gap: `${IV.gap}px`, padding: `0 ${IV.pad}px`, background: UI.primary, color: '#fff', borderRadius: '999px', font: `800 28px ${F.ui}`, whiteSpace: 'nowrap', transformOrigin: '50% 50%', boxShadow: `0 5px 0 ${UI.primaryD}` });
  const copyI = ic('copy', { size: IV.icon, color: '#fff', sw: 2.4 });
  const checkI = ic('check', { size: 32, color: '#fff', sw: 3 });
  copyBtn.appendChild(copyI); copyBtn.appendChild(checkI);
  const copyL = h('span', { text: L.ui.copyLink }, copyBtn);
  const field = flexRow(inv, { position: 'absolute', left: '28px', top: '230px', width: `${invW - 2 * IV.inset - 2 * IV.border}px`, height: '68px', border: `2px solid ${UI.line}`, borderRadius: '16px', padding: '0 20px', gap: '10px' });
  field.appendChild(ic('link', { size: 26, color: UI.muted, sw: 2.2 }));
  for (const wv of [70, 40, 96, 54, 80]) box(field, 0, 0, wv, 14, { position: 'static', borderRadius: '7px', background: '#DCE1E8' });
  // the source picker (modal over the stage)
  const PW = 900, PH = 560;
  const pick = box(el, SX + (SW - PW) / 2, SY + 40, PW, PH, { background: UI.wall, border: `3px solid ${UI.ink}`, borderRadius: '28px', transformOrigin: '50% 40%', boxShadow: '0 24px 60px rgba(20,24,40,.22)' });
  const ph = flexRow(pick, { position: 'absolute', left: '28px', top: '24px', gap: '18px' });
  const phI = flexRow(ph, { width: '68px', height: '68px', justifyContent: 'center', borderRadius: '999px', border: `3px solid ${UI.primary}`, background: '#fff' });
  phI.appendChild(ic('window', { size: 34, color: UI.ink, sw: 2.2 }));
  const phT = h('div', {}, ph);
  h('div', { text: L.ui.pickerTitle, style: { font: `800 32px ${F.ui}`, color: UI.ink } }, phT);
  h('div', { text: L.ui.lounge, style: { font: `500 22px ${F.ui}`, color: UI.muted, marginTop: '2px' } }, phT);
  const pX = box(pick, PW - 6 - 70, 30, 44, 44, {});
  pX.appendChild(ic('x', { size: 30, color: UI.ink, sw: 2.2 }));
  const tabs = flexRow(pick, { position: 'absolute', left: '28px', top: '122px', width: `${PW - 6 - 56}px`, height: '76px', background: '#fff', border: `2px solid ${UI.line}`, borderRadius: '22px', padding: '0 8px', justifyContent: 'space-between' });
  const tabEls = [['globe', L.ui.tabBrowser], ['camera', L.ui.tabCamera], ['window', L.ui.tabWindow], ['display', L.ui.tabDisplay]].map(([icn, lb], i) => {
    const t = flexRow(tabs, { height: '60px', padding: '0 22px', gap: '10px', borderRadius: '16px', font: `700 24px ${F.ui}`, color: UI.ink, border: i === 2 ? `3px solid ${UI.primary}` : '3px solid transparent', background: i === 2 ? UI.selected : 'transparent' });
    t.appendChild(ic(icn, { size: 28, color: UI.ink, sw: 2.2 }));
    h('span', { text: lb }, t);
    return t;
  });
  const sndRow = flexRow(pick, { position: 'absolute', right: '34px', top: '222px', gap: '14px', font: `700 24px ${F.ui}`, color: UI.ink });
  sndRow.appendChild(ic('speaker', { size: 30, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.appSound }, sndRow);
  const swHost = box(sndRow, 0, 0, 76, 42, { position: 'relative' });
  const sw = toggle(swHost, { x: 0, y: 0 });
  const cards = [L.win.game, L.win.draw].map((lb, i) => {
    const c = box(pick, 28 + i * 432, 290, 408, 240, { background: '#fff', border: `3px solid ${i === 0 ? UI.primary : UI.line}`, borderRadius: '20px', overflow: 'hidden', transformOrigin: '50% 50%' });
    box(c, 18, 12, 360, 36, { font: `800 24px ${F.ui}`, color: UI.ink, whiteSpace: 'nowrap' }, lb);
    const th = s('svg', { width: 372, height: 170, viewBox: '0 0 372 170', style: 'position:absolute;left:15px;top:54px;border-radius:12px;overflow:hidden;display:block' }, c);
    return { c, th };
  });
  const parts = { el, top, left, stage, tiles, linkBtn, linkX, shareBtn, copyBtn, copyL, inv, pick, cards, sw, strip, dotPawns, seg, segGrid, segFocus, comp, SX, SY, SW, SH, W, H, TOP, LEFT };
  let lastCopied = null;
  parts.set = (st = {}) => {
    const n = st.present ?? 4;
    head.style.visibility = rule.style.visibility = st.heading === false ? 'hidden' : 'visible';
    dotPawns.forEach((a, i) => { a.style.display = i < n ? '' : 'none'; });
    strip.el.style.display = st.strip === false ? 'none' : '';
    strip.seats.forEach((g, i) => { g.style.display = i < n ? '' : 'none'; });
    linkBtn.style.background = st.linkPress > 0.01 || st.invite > 0.5 ? UI.selected : 'transparent';
    linkBtn.style.transform = `scale(${f2(1 - 0.16 * (st.linkPress || 0))})`;
    shareBtn.style.transform = `translateY(${f2(4 * (st.sharePress || 0))}px) scale(${f2(1 - 0.05 * (st.sharePress || 0))})`;
    shareBtn.style.boxShadow = `0 ${f2(5 - 4 * (st.sharePress || 0))}px 0 ${UI.primaryD}`;
    const iv = st.invite || 0;
    inv.style.display = iv > 0.001 ? '' : 'none';
    if (iv > 0.001) inv.style.transform = `scale(${f2(iv)})`, (inv.style.opacity = f2(clamp(iv * 3)));
    const cp = !!st.copied;
    if (cp !== lastCopied) {
      copyI.style.display = cp ? 'none' : '';
      checkI.style.display = cp ? '' : 'none';
      copyL.textContent = cp ? L.ui.copied : L.ui.copyLink;
      lastCopied = cp;
    }
    copyBtn.style.transform = `translateY(${f2(4 * (st.copyPress || 0))}px) scale(${f2((1 - 0.08 * (st.copyPress || 0)) * (st.copyPop || 1))})`;
    const pk = st.picker || 0;
    pick.style.display = pk > 0.001 ? '' : 'none';
    if (pk > 0.001) { pick.style.transform = `scale(${f2(pk)})`; pick.style.opacity = f2(clamp(pk * 3)); }
    sw.set(st.sound || 0);
    cards[0].c.style.transform = `scale(${f2(1 - 0.06 * (st.cardPress || 0))})`;
    cards[0].c.style.borderColor = UI.primary;
    const two = !!st.grid;
    segGrid.style.background = two ? '#fff' : 'transparent';
    segGrid.style.boxShadow = two ? `0 0 0 2px ${UI.primary}` : 'none';
    segFocus.style.background = 'transparent';
  };
  parts.set({});
  return parts;
}

/**
 * Where share tile i of n sits in the stage (UI px), leaving the composer free. One share: large, centred;
 * two (平铺): side by side, the second narrower (a phone's portrait picture).
 */
export function tileSlot(P, n, i) {
  const padT = 26, availH = P.SH - padT - 150;
  if (n <= 1) { const hh = availH, w = Math.min(P.SW - 56, (hh - 64) * 16 / 9 + 6); return { x: (P.SW - w) / 2, y: padT, w, h: hh }; }
  const hh = availH, wB = (hh - 64) * (9 / 16) + 6, wA = P.SW - 56 - 24 - wB;
  return i === 0 ? { x: 28, y: padT, w: wA, h: hh } : { x: 28 + wA + 24, y: padT, w: wB, h: hh };
}

/**
 * The phone page (the room on a phone; the Android App looks the same). w × h UI px.
 * set(st): st.share (0..1 the phone's own picture replacing the page), st.castPress, st.present.
 */
export function phonePage(parent, F, L, { w = 390, hh = 780, who = 'yuan' } = {}) {
  const el = box(parent, 0, 0, w, hh, { background: UI.paper, overflow: 'hidden' });
  const top = flexRow(el, { position: 'absolute', left: '0', top: '0', width: w + 'px', height: '74px', padding: '0 20px', gap: '12px', font: `800 28px ${F.ui}`, color: UI.ink, borderBottom: `2px solid ${UI.line}` });
  top.appendChild(ic('couch', { size: 30, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.lounge }, top);
  top.appendChild(ic('link', { size: 28, color: UI.ink, sw: 2.2 }));
  const strip = couchStrip(el, F, { w: w - 20, names: L.names, who: ['tuan', 'dian', 'yuan', 'cong'] });
  strip.el.style.left = '10px';
  strip.el.style.top = f2(hh * 0.36) + 'px';
  const comp = flexRow(el, { position: 'absolute', left: '16px', right: '16px', bottom: '112px', height: '64px', border: `2px solid ${UI.line}`, borderRadius: '18px', background: '#fff', padding: '0 18px', gap: '14px', font: `500 24px ${F.ui}`, color: UI.muted });
  comp.appendChild(ic('plus', { size: 26, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.placeholder }, comp);
  const dock = flexRow(el, { position: 'absolute', left: '0', bottom: '0', width: w + 'px', height: '96px', padding: '0 16px', gap: '10px', background: UI.wall });
  for (const n of ['mic', 'headphones']) {
    const b = flexRow(dock, { width: '62px', height: '62px', justifyContent: 'center', background: UI.pill, borderRadius: '16px' });
    b.appendChild(ic(n, { size: 28, color: UI.ink, sw: 2.2 }));
  }
  const cast = flexRow(dock, { marginLeft: 'auto', height: '64px', padding: '0 22px', gap: '10px', justifyContent: 'center', background: UI.primary, borderRadius: '18px', transformOrigin: '50% 50%', boxShadow: `0 4px 0 ${UI.primaryD}` });
  cast.appendChild(ic('cast', { size: 32, color: '#fff', sw: 2.4 }));
  cast.appendChild(ic('chevron', { size: 24, color: '#fff', sw: 2.6 }));
  const shareLayer = box(el, 0, 0, w, hh, { display: 'none' });
  const pic = s('svg', { width: w, height: hh, viewBox: `0 0 ${w} ${hh}`, style: 'position:absolute;left:0;top:0;display:block' }, shareLayer);
  // the sharing badge the phone shows over its own picture
  const badge = flexRow(shareLayer, { position: 'absolute', left: '14px', top: '14px', height: '44px', padding: '0 16px', gap: '8px', background: UI.primary, borderRadius: '999px', color: '#fff', font: `800 20px ${F.ui}` });
  badge.appendChild(ic('cast', { size: 24, color: '#fff', sw: 2.4 }));
  return {
    el, pic, w, hh, cast,
    set(st = {}) {
      cast.style.transform = `translateY(${f2(3 * (st.castPress || 0))}px) scale(${f2(1 - 0.08 * (st.castPress || 0))})`;
      const k = st.share || 0;
      shareLayer.style.display = k > 0.001 ? '' : 'none';
      if (k > 0.001) shareLayer.style.clipPath = `circle(${f2(lerp(0, 120, E.out3(clamp(k))))}% at 78% 94%)`;
      strip.seats.forEach((g, i) => { g.style.display = i < (st.present ?? 4) ? '' : 'none'; });
    },
  };
}

/** A small browser page loading the room (for the friends' devices): address pill, then the room page in small. */
export function browserBar(parent, F, w) {
  const bar = flexRow(parent, { position: 'absolute', left: '0', top: '0', width: w + 'px', height: '44px', padding: '0 12px', gap: '8px', background: '#E9ECF1' });
  // generic chrome: back and forward, an address pill with no readable address (no maker's look)
  const nav = s('svg', { width: 40, height: 20, viewBox: '0 0 40 20', fill: 'none', stroke: UI.muted, 'stroke-width': 2.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, bar);
  s('path', { d: 'M10 4 4 10l6 6M30 4l6 6-6 6' }, nav);
  const pill = flexRow(bar, { flex: '1', height: '28px', marginLeft: '6px', borderRadius: '999px', background: '#fff', padding: '0 12px', gap: '8px' });
  pill.appendChild(ic('link', { size: 18, color: UI.muted, sw: 2.4 }));
  for (const wv of [40, 26, 54]) box(pill, 0, 0, wv, 9, { position: 'static', borderRadius: '5px', background: '#DCE1E8', flex: 'none' });
  return bar;
}
