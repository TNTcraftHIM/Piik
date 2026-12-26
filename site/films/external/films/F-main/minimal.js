// F-main · the room page in the product's Minimal layout, its default, redrawn in the film's own
// hand and light look: the title bar (the mark, the side bar, 邀请, the room's name, the small window; more
// and the side panel), the stage (the empty TV, the room's greeting and 开始分享 at the centre of its screen; once shared, each
// share in its thin frame with its bar under the picture), the room's couch under it, the dock (who you are, the voice
// pair, 退出, the share button); 邀请朋友 under 邀请; and the phone's. Drawn from the product's screenshots
// (light) and its sources (ChannelPage's StageTv and greeting, PersonalDock, ChannelVoiceRooms,
// the share control, icons.tsx). Every label is the product's (zh.ts, en.ts) through L.ui; the side panel opens only in the list
// (no scene chats or sends a file in it). Plain HTML (crisp text) and SVG in UI px; the film sets every value.
import { h, s } from '../../engine/core.js';
import { clamp } from '../S-kit/kit.js';
import { box, couchStrip, avatar, textW, UI, MARK } from '../S-kit/ui.js';

const f2 = v => (+v).toFixed(2);
/**
 * The product's glyphs (src/client/ui/icons.tsx, 24-unit box, stroke 2, round caps; `settings` is the gear its
 * screenshots show; `next` is its chevron turned for a disclosure row) and the
 * connection's three rising bars as its screenshots show them.
 */
const GLYPH = {
  cast: '<path d="M3 8V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-3M3 12a8 8 0 0 1 8 8M3 16a4 4 0 0 1 4 4"/><circle cx="3" cy="20" r="1.35" fill="currentColor" stroke="none"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  check: '<path d="M4 12.5 9.5 18 20 6.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  next: '<path d="m9 6 6 6-6 6"/>',
  door: '<path d="M4 21V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v16"/><path d="M2 21h20"/><path d="M12.5 12h.01"/>',
  mic: '<path d="M12 2a3 3 0 0 1 3 3v7a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3Z"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/>',
  headphones: '<path d="M3 16v-4a9 9 0 0 1 18 0v4"/><path d="M3 14a2 2 0 0 1 2-2h1.5a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H6a3 3 0 0 1-3-3Z"/><path d="M21 14a2 2 0 0 0-2-2h-1.5a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h.5a3 3 0 0 0 3-3Z"/>',
  sidebar: '<rect x="2.5" y="3.5" width="19" height="17" rx="3.25"/><path d="M9 4v16M5.8 8h.01m0 4h.01m0 4h.01"/>',
  pip: '<rect x="2" y="4" width="20" height="16" rx="2"/><rect x="12" y="12" width="7" height="5" rx="1"/><path d="m6 8 3 3M6 11h3V8"/>',
  pencil: '<path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3Z"/>',
  settings: '<path d="M9.76 5.79 10.04 3.22A9 9 0 0 1 13.96 3.22L14.24 5.79A6.6 6.6 0 0 1 16.26 6.96L18.62 5.91A9 9 0 0 1 20.59 9.31L18.5 10.83A6.6 6.6 0 0 1 18.5 13.17L20.59 14.69A9 9 0 0 1 18.62 18.09L16.26 17.04A6.6 6.6 0 0 1 14.24 18.21L13.96 20.78A9 9 0 0 1 10.04 20.78L9.76 18.21A6.6 6.6 0 0 1 7.74 17.04L5.38 18.09A9 9 0 0 1 3.41 14.69L5.5 13.17A6.6 6.6 0 0 1 5.5 10.83L3.41 9.31A9 9 0 0 1 5.38 5.91L7.74 6.96A6.6 6.6 0 0 1 9.76 5.79Z"/><circle cx="12" cy="12" r="2.6"/>',
  eyeOff: '<path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19M6.61 6.61A13.5 13.5 0 0 0 2 12s3 8 10 8a9.74 9.74 0 0 0 5.39-1.61"/><path d="m2 2 20 20"/><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/>',
  more: '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="4" width="4.2" height="16" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.8" y="4" width="4.2" height="16" rx="1.2" fill="currentColor" stroke="none"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
  bars: '<path d="M6 19v-4M12 19v-8M18 19V7" stroke-width="3.4"/>',
  speaker: '<path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16 9a4.2 4.2 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
  danmaku: '<rect x="2" y="4" width="20" height="16" rx="4"/><path d="M7 9h7M11 14h6m-3-2 3 2-3 2"/>',
  theater: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 8h20M2 16h20"/>',
  full: '<path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/>',
};
/** A glyph as an <svg> `size` px square (mirror: the side panel's, the side bar's turned round). */
function glyph(name, size, color = UI.ink, sw = 2.2, mirror = false) {
  const el = s('svg', { viewBox: name === 'mark' ? '0 0 32 32' : '0 0 24 24', width: size, height: size, fill: 'none', stroke: color, 'stroke-width': sw, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  Object.assign(el.style, { color, flex: 'none', display: 'block', transform: mirror ? 'scaleX(-1)' : '' });
  el.innerHTML = name === 'mark' ? MARK : GLYPH[name];
  return el;
}
const row = (parent, style = {}) => { const el = h('div', {}, parent); Object.assign(el.style, { display: 'flex', alignItems: 'center', whiteSpace: 'nowrap', boxSizing: 'border-box' }, style); return el; };
const RED = '#C2362F';

/**
 * The desktop page, UI px (its 3 px line round it; everything inside is placed from inside that line): the title bar's
 * and the dock's heights; the stage's picture (the empty TV's screen, the one share's picture: 16:9, centred over the
 * couch); the TV round it (its bezel's sides and top, its chin, its corners, its colours: the product's slate); a
 * share's frame (its line, its bar under the picture, its corners, the bar's tint); the couch (its width, its top);
 * the grey of the product's quiet pills.
 */
export const MIN = {
  W: 1440, H: 860, line: 3, top: 72, dock: 92,
  pic: { x: 267, y: 100, w: 900, h: 506 },
  tv: { side: 14, top: 14, chin: 24, r: 26, ri: 12, bezel: '#DCE6FA', screen: '#F3F7FF' },
  frame: { line: 3, bar: 50, r: 18, tint: '#EEF2F9' },
  couch: { w: 360, y: 656 },
  pill: '#ECEEF2',
};
/** A share's tile at the one share's size (the slots scale it): w × h. */
export const TILE = { w: MIN.pic.w + 2 * MIN.frame.line, h: MIN.pic.h + MIN.frame.bar + 2 * MIN.frame.line };
/** Who sits on the room's couch, seat by seat (the page's couch strip, the phone's). */
export const SEATED = ['tuan', 'dian', 'yuan', 'cong'];
/** How far the open side panel moves more to the left in the title bar (UI px). */
const PANEL_BAR = 300;
/** The TV's 开始分享, its middle (UI px from the page's outer corner): at the middle of the screen, a little low. */
export const SHARE_AT = [MIN.line + MIN.pic.x + MIN.pic.w / 2, MIN.line + MIN.pic.y + MIN.pic.h / 2 + 28];

/** A quiet pill with a glyph and its words (the title bar's 邀请, the dock's share button). */
function pill(parent, F, name, text, { size = 24, gap = 8, pad = [0, 18, 0, 14], hh = 48, bg = MIN.pill, color = UI.ink } = {}) {
  const el = row(parent, { height: hh + 'px', padding: pad.map(v => v + 'px').join(' '), gap: gap + 'px', borderRadius: hh / 2 + 'px', background: bg, font: `700 ${size}px ${F.ui}`, color, transformOrigin: '50% 50%' });
  el.appendChild(glyph(name, size, color));
  const words = h('span', { text }, el);
  return { el, words };
}

/**
 * The room page in `host` (UI px, the film scales it). parts: the TV (its screen, its greeting, its 开始分享), the tiles'
 * host, the couch, the 邀请 pill and 邀请朋友 with its 复制, and set(st):
 *   st.present: how many are on the couch; st.idle: the TV's greeting and button shown; st.tv: the TV's opacity
 *   st.sharePress: the TV's button pressed (0..1); st.shares: how many shares are his own (the dock's share button)
 *   st.invite: 0..1 邀请朋友 in; st.linkPress, st.copyPress: pressed (0..1); st.copied; st.copyPop: its pop
 */
export function minimalPage(host, F, L) {
  const { W, H, line, top: TOP, dock: DOCK, pic: PIC, tv: TV } = MIN;
  const IW = W - 2 * line, IH = H - 2 * line;
  const el = box(host, 0, 0, W, H, { background: UI.paper, borderRadius: '28px', overflow: 'hidden', border: `${line}px solid ${UI.ink}` });
  // the title bar: the mark with its menu, the side bar; 邀请 (at INV.x, its middle where the cursor clicks), the room's
  // name, the small window; the side panel, more
  const bar = box(el, 0, 0, IW, TOP, { borderBottom: `2px solid ${UI.line}` });
  const lead = row(bar, { position: 'absolute', left: '22px', top: '0', height: TOP + 'px', gap: '10px' });
  lead.appendChild(glyph('mark', 40, UI.ink, 2.2));
  lead.appendChild(glyph('chevron', 18, UI.muted, 2.4));
  box(lead, 0, 0, 2, 28, { position: 'static', background: UI.line, margin: '0 6px' });
  lead.appendChild(glyph('sidebar', 28, UI.ink));
  const INV = { x: 170, hh: 48, size: 24, pad: [14, 18], icon: 24, gap: 8 };
  const invW = INV.pad[0] + INV.icon + INV.gap + textW(L.ui.invite, `700 ${INV.size}px ${F.ui}`) + INV.pad[1];
  const invite = pill(bar, F, 'link', L.ui.invite, { size: INV.size, hh: INV.hh, gap: INV.gap, pad: [0, INV.pad[1], 0, INV.pad[0]] });
  Object.assign(invite.el.style, { position: 'absolute', left: INV.x + 'px', top: (TOP - INV.hh) / 2 + 'px' });
  const named = row(bar, { position: 'absolute', left: f2(INV.x + invW + 16) + 'px', top: '0', height: TOP + 'px', gap: '14px' });
  h('span', { text: L.ui.lounge, style: { font: `800 28px ${F.ui}`, color: UI.ink } }, named);
  named.appendChild(glyph('pip', 26, UI.muted));
  const tail = row(bar, { position: 'absolute', right: '22px', top: '0', height: TOP + 'px', gap: '14px' });
  const more = row(tail, { gap: '14px' });
  more.appendChild(glyph('more', 28, UI.ink));
  box(more, 0, 0, 2, 28, { position: 'static', background: UI.line });
  const sideBtn = row(tail, { width: '44px', height: '44px', justifyContent: 'center', borderRadius: '12px', border: '2px solid transparent', boxSizing: 'border-box' });
  sideBtn.appendChild(glyph('sidebar', 28, UI.ink, 2.2, true));
  // the stage: the TV (the empty stage), the shares' tiles over it, the couch under them
  const tvEl = box(el, PIC.x - TV.side - 3, PIC.y - TV.top - 3, PIC.w + 2 * TV.side, PIC.h + TV.top + TV.chin, { borderRadius: TV.r + 'px', border: `3px solid ${UI.ink}`, background: TV.bezel, boxShadow: '0 14px 30px rgba(45,79,176,.14)' });
  const screen = box(tvEl, TV.side, TV.top, PIC.w, PIC.h, { borderRadius: TV.ri + 'px', background: 'linear-gradient(180deg, #FAFCFF 0%, #E7F0FF 100%)', border: '2px solid rgba(45,79,176,.18)', boxSizing: 'border-box', overflow: 'hidden' });
  const tvDecor = s('svg', { viewBox: `0 0 ${PIC.w} ${PIC.h}`, width: PIC.w, height: PIC.h, style: 'position:absolute;left:0;top:0;pointer-events:none;display:block' }, screen);
  s('ellipse', { cx: PIC.w / 2, cy: PIC.h / 2 - 12, rx: 310, ry: 170, fill: '#FFFFFF', opacity: 0.72 }, tvDecor);
  s('path', { d: `M34 74V46Q34 34 46 34H74M${PIC.w - 74} 34H${PIC.w - 46}Q${PIC.w - 34} 34 ${PIC.w - 34} 46V74M34 ${PIC.h - 74}V${PIC.h - 46}Q34 ${PIC.h - 34} 46 ${PIC.h - 34}H74M${PIC.w - 74} ${PIC.h - 34}H${PIC.w - 46}Q${PIC.w - 34} ${PIC.h - 34} ${PIC.w - 34} ${PIC.h - 46}V${PIC.h - 74}`, fill: 'none', stroke: '#C9DBFF', 'stroke-width': 4, 'stroke-linecap': 'round', opacity: 0.65 }, tvDecor);
  const greet = box(screen, 0, PIC.h / 2 - 74, PIC.w, 44, { font: `800 30px ${F.ui}`, color: UI.ink, textAlign: 'center', whiteSpace: 'nowrap' }, L.ui.greeting);
  const BTN = { hh: 72, icon: 30, gap: 12, pad: 28, size: 30 };
  const btnW = 2 * BTN.pad + BTN.icon + BTN.gap + textW(L.ui.startShare, `800 ${BTN.size}px ${F.ui}`);
  const shareBtn = row(screen, { position: 'absolute', left: f2((PIC.w - btnW) / 2) + 'px', top: f2(SHARE_AT[1] - line - PIC.y - BTN.hh / 2) + 'px', width: f2(btnW) + 'px', height: BTN.hh + 'px', padding: `0 ${BTN.pad}px`, gap: BTN.gap + 'px', borderRadius: BTN.hh / 2 + 'px', background: UI.primary, color: '#FFFFFF', font: `800 ${BTN.size}px ${F.ui}`, transformOrigin: '50% 50%', boxShadow: `0 5px 0 ${UI.primaryD}` });
  shareBtn.appendChild(glyph('cast', BTN.icon, '#FFFFFF', 2.4));
  h('span', { text: L.ui.startShare }, shareBtn);
  const tiles = box(el, 0, 0, IW, IH, {});
  const couch = couchStrip(el, F, { w: MIN.couch.w, names: L.names, who: SEATED });
  couch.el.style.left = f2((IW - MIN.couch.w) / 2) + 'px';
  couch.el.style.top = MIN.couch.y + 'px';
  // the dock: who he is here (his name, its pencil; 设置), the voice pair with its options, 退出, the share button
  // (开始分享, then his own shares' count)
  const dock = box(el, 0, IH - DOCK, IW, DOCK, { borderTop: `2px solid ${UI.line}` });
  const me = row(dock, { position: 'absolute', left: '26px', top: '0', height: DOCK - 2 + 'px', gap: '10px', font: `800 26px ${F.ui}`, color: UI.ink });
  me.appendChild(avatar('tuan', 42));
  h('span', { text: L.names.tuan }, me);
  me.appendChild(glyph('pencil', 20, UI.muted));
  const prefs = row(me, { marginLeft: '44px', gap: '8px', font: `600 24px ${F.ui}` });
  prefs.appendChild(glyph('settings', 24, UI.ink));
  h('span', { text: L.ui.settings }, prefs);
  const acts = row(dock, { position: 'absolute', left: '0', width: '100%', top: '0', height: DOCK - 2 + 'px', justifyContent: 'center', gap: '22px', paddingLeft: '120px', font: `700 24px ${F.ui}`, color: UI.ink });
  acts.appendChild(glyph('bars', 24, UI.muted));
  const voice = row(acts, { height: '58px', borderRadius: '29px', background: MIN.pill });
  const pair = row(voice, { height: '58px', borderRadius: '29px 0 0 29px', border: `2.5px solid ${UI.primary}`, background: '#FFFFFF' });
  for (const [n, w, sep] of [['mic', L.ui.mic, true], ['headphones', L.ui.listen, false]]) {
    const half = row(pair, { height: '100%', padding: '0 16px', gap: '8px', borderRight: sep ? `2.5px solid ${UI.primary}` : 'none' });
    half.appendChild(glyph(n, 26, UI.ink));
    h('span', { text: w }, half);
  }
  const leave = row(voice, { height: '58px', padding: '0 22px 0 16px', gap: '8px', color: RED });
  leave.appendChild(glyph('door', 26, RED));
  h('span', { text: L.ui.leave }, leave);
  const dockShare = pill(acts, F, 'cast', L.ui.startShare, { hh: 58, pad: [0, 22, 0, 20] });
  // 邀请朋友, hung under 邀请: its line and corners, its inset; the link's field and 复制 beside it; two closed rows
  const IV = { x: 148, y: TOP - 6, w: 600, h: 318, inset: 26, line: 3, btn: [160, 64], fieldY: 118 };
  const inv = box(el, IV.x, IV.y, IV.w, IV.h, { background: '#FFFFFF', border: `${IV.line}px solid ${UI.ink}`, borderRadius: '24px', transformOrigin: '12% 0%', boxShadow: '0 18px 40px rgba(20,24,40,.18)' });
  const IIW = IV.w - 2 * IV.line;
  box(inv, IV.inset, 20, 400, 44, { font: `800 30px ${F.ui}`, color: UI.ink, whiteSpace: 'nowrap' }, L.ui.inviteTitle);
  box(inv, IIW - IV.inset - 30, 26, 30, 30, {}).appendChild(glyph('x', 28, UI.ink));
  box(inv, IV.inset, 80, 300, 30, { font: `600 22px ${F.ui}`, color: UI.muted, whiteSpace: 'nowrap' }, L.ui.inviteLink);
  const fieldW = IIW - 2 * IV.inset - IV.btn[0] - 12;
  const field = row(inv, { position: 'absolute', left: IV.inset + 'px', top: IV.fieldY + 'px', width: fieldW + 'px', height: IV.btn[1] + 'px', border: `2px solid ${UI.line}`, borderRadius: '14px', padding: '0 16px', gap: '10px' });
  field.appendChild(glyph('link', 24, UI.muted));
  for (const wv of [64, 36, 88, 50]) box(field, 0, 0, wv, 14, { position: 'static', borderRadius: '7px', background: '#DCE1E8', flex: 'none' });
  const copyX = IV.inset + fieldW + 12;
  const copyBtn = row(inv, { position: 'absolute', left: copyX + 'px', top: IV.fieldY + 'px', width: IV.btn[0] + 'px', height: IV.btn[1] + 'px', justifyContent: 'center', gap: '8px', borderRadius: '14px', background: UI.primary, color: '#FFFFFF', font: `800 26px ${F.ui}`, transformOrigin: '50% 50%', boxShadow: `0 5px 0 ${UI.primaryD}` });
  const copyI = glyph('copy', 26, '#FFFFFF', 2.4), checkI = glyph('check', 28, '#FFFFFF', 3);
  copyBtn.appendChild(copyI); copyBtn.appendChild(checkI);
  const copyL = h('span', { text: L.ui.copy }, copyBtn);
  [L.ui.inviteMore, L.ui.inviteOptions].forEach((w, i) => {
    const r = row(inv, { position: 'absolute', left: IV.inset + 'px', top: 206 + i * 52 + 'px', gap: '10px', font: `700 24px ${F.ui}`, color: UI.ink });
    r.appendChild(glyph('next', 22, UI.ink, 2.4));
    h('span', { text: w }, r);
  });
  // (the middles of 邀请 and of 复制, UI px from the page's outer corner, 邀请朋友 at its full size)
  const AT = {
    invite: [line + INV.x + invW / 2, line + TOP / 2],
    copy: [line + IV.x + IV.line + copyX + IV.btn[0] / 2, line + IV.y + IV.line + IV.fieldY + IV.btn[1] / 2],
  };
  const parts = {
    el, tiles, couch, screen, shareBtn, sideBtn,
    /** The middle of 邀请 or of 复制 (UI px from the page's outer corner). */
    at: name => AT[name],
  };
  let lastCopied = null, lastShares = null;
  parts.set = (st = {}) => {
    const n = st.present ?? 4;
    couch.seats.forEach((g, i) => { g.style.display = i < n ? '' : 'none'; });
    tvEl.style.display = (st.tv ?? 1) > 0.001 ? '' : 'none';
    tvEl.style.opacity = f2(st.tv ?? 1);
    // (the button and the bar are flex rows: shown again as rows)
    greet.style.display = st.idle === false ? 'none' : '';
    shareBtn.style.display = st.idle === false ? 'none' : 'flex';
    const sp = st.sharePress || 0;
    shareBtn.style.transform = `translateY(${f2(4 * sp)}px) scale(${f2(1 - 0.05 * sp)})`;
    shareBtn.style.boxShadow = `0 ${f2(5 - 4 * sp)}px 0 ${UI.primaryD}`;
    const own = st.shares || 0;
    if (own !== lastShares) { dockShare.words.textContent = own ? L.ui.shares(own) : L.ui.startShare; lastShares = own; }
    const iv = st.invite || 0, lp = st.linkPress || 0;
    invite.el.style.background = lp > 0.01 || iv > 0.5 ? UI.selected : MIN.pill;
    invite.el.style.boxShadow = lp > 0.01 || iv > 0.5 ? `0 0 0 2.5px ${UI.primary}` : 'none';
    invite.el.style.transform = `scale(${f2(1 - 0.12 * lp)})`;
    inv.style.display = iv > 0.001 ? '' : 'none';
    if (iv > 0.001) { inv.style.transform = `scale(${f2(iv)})`; inv.style.opacity = f2(clamp(iv * 3)); }
    const cp = !!st.copied;
    if (cp !== lastCopied) {
      copyI.style.display = cp ? 'none' : 'block';
      checkI.style.display = cp ? 'block' : 'none';
      copyL.textContent = cp ? L.ui.copied : L.ui.copy;
      lastCopied = cp;
    }
    const cq = st.copyPress || 0;
    copyBtn.style.transform = `translateY(${f2(4 * cq)}px) scale(${f2((1 - 0.08 * cq) * (st.copyPop || 1))})`;
    const so = !!st.sideOpen;
    sideBtn.style.background = so ? UI.selected : 'transparent';
    sideBtn.style.borderColor = so ? UI.primary : 'transparent';
    sideBtn.style.boxShadow = so ? `0 0 0 2px ${UI.primary}` : 'none';
    // (the open panel's tabs take the bar's end: more stands left of them)
    more.style.transform = st.sideK > 0.001 ? `translateX(${f2(-PANEL_BAR * st.sideK)}px)` : '';
  };
  parts.set({});
  return parts;
}

/**
 * A share's tile at the one share's size (TILE; the slots scale it): the picture (pic, picW × picH, the film draws in
 * it) in its thin frame, the bar under it inside the frame: the sharer, the share's title, the sharer's name when it is
 * someone else's, the connection; on the right the sharer's own controls (settings, pause, stop) or, on someone else's,
 * hiding it. chrome(k): the frame and its bar, 0 (the bare picture, as in the TV) .. 1.
 */
export function shareTile(parent, F, L, { title, who, own }) {
  const { line, bar: BAR, r, tint } = MIN.frame, PIC = MIN.pic;
  const el = box(parent, 0, 0, TILE.w, TILE.h, { borderRadius: r + 'px', overflow: 'hidden', border: `${line}px solid ${UI.ink}`, background: tint, transformOrigin: '50% 50%' });
  const pic = s('svg', { width: PIC.w, height: PIC.h, viewBox: `0 0 ${PIC.w} ${PIC.h}`, style: `position:absolute;left:0;top:0;display:block;background:${UI.dark};overflow:hidden` }, el);
  const bar = row(el, { position: 'absolute', left: '0', top: PIC.h + 'px', width: PIC.w + 'px', height: BAR + 'px', padding: '0 20px', gap: '10px', font: `800 24px ${F.ui}`, color: UI.ink });
  bar.appendChild(avatar(who, 32));
  h('span', { text: title }, bar);
  if (!own) h('span', { text: L.names[who], style: { font: `600 20px ${F.ui}`, color: UI.muted } }, bar);
  bar.appendChild(glyph('bars', 22, UI.muted));
  const right = row(bar, { marginLeft: 'auto', gap: '22px' });
  if (own) {
    right.appendChild(glyph('settings', 26, UI.ink));
    right.appendChild(glyph('pause', 24, UI.ink));
    const stop = row(right, { width: '40px', height: '36px', justifyContent: 'center', border: `2.5px solid ${RED}`, borderRadius: '12px' });
    stop.appendChild(glyph('stop', 22, RED));
  } else right.appendChild(glyph('eyeOff', 26, UI.ink));
  let lastK = null;
  return {
    el, pic, picW: PIC.w, picH: PIC.h, bar,
    chrome(k) {
      if (k === lastK) return;
      el.style.borderColor = k >= 1 ? UI.ink : `rgba(41,55,74,${f2(k)})`;
      el.style.background = k >= 1 ? tint : 'transparent';
      bar.style.opacity = f2(k);
      bar.style.display = k > 0.001 ? 'flex' : 'none';
      lastK = k;
    },
  };
}

/**
 * A viewer's watch player bar over the bottom of a picture w × hh (ChannelWatchVideo, light: the in-picture toolbar in
 * the paper's translucent material; the room's progress as a bar without a handle, as a viewer has it; on the right the
 * viewer's own sound, its volume, the danmaku toggle, on, and the player's settings; the time it shows is left out):
 * its inset from the picture's edges, height and corners, its padding; the progress bar's top and height; the glyphs'
 * size and gap, the toggle's size; the volume slider's width, level and thumb. set(k): the progress, 0..1.
 */
const WATCH = { inset: 12, hh: 80, r: 18, pad: 20, track: [14, 8], glyph: 28, gap: 22, toggle: 46, volume: [110, 0.7, 20] };
export function watchBar(parent, w, hh) {
  const W = WATCH, bw = w - 2 * W.inset, tw = bw - 2 * W.pad, edge = 'rgba(125,140,165,.42)';
  const el = box(parent, W.inset, hh - W.inset - W.hh, bw, W.hh, { borderRadius: W.r + 'px', background: 'rgba(255,254,251,.88)' });
  const track = box(el, W.pad, W.track[0], tw, W.track[1], { borderRadius: '99px', background: edge, overflow: 'hidden' });
  const done = box(track, 0, 0, 0, W.track[1], { borderRadius: '99px', background: UI.primary });
  const at = { position: 'absolute', top: W.track[0] + W.track[1] + 'px', height: W.hh - W.track[0] - W.track[1] + 'px', gap: W.gap + 'px' };
  const acts = row(el, { ...at, left: W.pad + 'px' });
  acts.appendChild(glyph('speaker', W.glyph, UI.ink));
  const [vw, vk, vt] = W.volume;
  const vol = row(acts, { position: 'relative', width: vw + 'px', height: '6px', borderRadius: '99px', background: edge });
  box(vol, 0, 0, vw * vk, 6, { borderRadius: '99px', background: UI.primary });
  box(vol, vw * vk - vt / 2, 3 - vt / 2, vt, vt, { borderRadius: '50%', background: UI.primary, border: `3px solid ${UI.paper}`, boxShadow: `0 0 0 1px ${UI.primary}` });
  const toggle = row(acts, { width: W.toggle + 'px', height: W.toggle + 'px', justifyContent: 'center', borderRadius: '50%', background: UI.selected });
  toggle.appendChild(glyph('danmaku', W.glyph, UI.primary));
  const end = row(el, { ...at, right: W.pad + 'px' });
  for (const n of ['settings', 'pip', 'theater', 'full']) end.appendChild(glyph(n, W.glyph, UI.ink));
  let last = null;
  return {
    el,
    set(k) { const v = f2(clamp(k) * tw); if (v !== last) { done.style.width = v + 'px'; last = v; } },
  };
}

/**
 * The phone's page (the room on a phone, w × h UI px): its title bar (the side bar, 邀请, the room's name; the side
 * panel, more), the TV with the greeting and 开始分享 at its middle, the couch, the icon dock (the connection, the voice
 * pair and its options, 退出, the small window, the share button). set(st): st.castPress (the TV's button), st.present.
 */
export function minimalPhone(host, F, L, { w = 390, hh = 780 } = {}) {
  const el = box(host, 0, 0, w, hh, { background: UI.paper, overflow: 'hidden' });
  const bar = row(el, { position: 'absolute', left: '0', top: '0', width: w + 'px', height: '66px', padding: '0 14px', gap: '10px', borderBottom: `2px solid ${UI.line}`, font: `800 26px ${F.ui}`, color: UI.ink });
  bar.appendChild(glyph('sidebar', 26, UI.ink));
  pill(bar, F, 'link', L.ui.invite, { size: 22, hh: 44, pad: [0, 14, 0, 12], gap: 6 });
  h('span', { text: L.ui.lounge }, bar);
  const end = row(bar, { marginLeft: 'auto', gap: '16px' });
  end.appendChild(glyph('more', 26, UI.ink));
  end.appendChild(glyph('sidebar', 26, UI.ink, 2.2, true));
  // the TV: its bezel, its 16:9 screen, the greeting and 开始分享 at its middle
  const TV = { x: 16, y: 230, side: 10, chin: 18, r: 22 }, sw = w - 2 * TV.x - 2 * TV.side, sh = Math.round(sw * 9 / 16);
  const tv = box(el, TV.x - 2.5, TV.y - 2.5, sw + 2 * TV.side, sh + TV.side + TV.chin, { borderRadius: TV.r + 'px', border: `2.5px solid ${UI.ink}`, background: MIN.tv.bezel, boxShadow: '0 12px 24px rgba(45,79,176,.14)' });
  const scr = box(tv, TV.side, TV.side, sw, sh, { borderRadius: '10px', background: 'linear-gradient(180deg, #FAFCFF 0%, #E7F0FF 100%)', border: '1.5px solid rgba(45,79,176,.18)', boxSizing: 'border-box', overflow: 'hidden' });
  const phDecor = s('svg', { viewBox: `0 0 ${sw} ${sh}`, width: sw, height: sh, style: 'position:absolute;left:0;top:0;pointer-events:none;display:block' }, scr);
  s('ellipse', { cx: sw / 2, cy: sh / 2 - 6, rx: sw * 0.36, ry: sh * 0.34, fill: '#FFFFFF', opacity: 0.72 }, phDecor);
  s('path', { d: `M14 28V18Q14 14 18 14H28M${sw - 28} 14H${sw - 18}Q${sw - 14} 14 ${sw - 14} 18V28M14 ${sh - 28}V${sh - 18}Q14 ${sh - 14} 18 ${sh - 14}H28M${sw - 28} ${sh - 14}H${sw - 18}Q${sw - 14} ${sh - 14} ${sw - 14} ${sh - 18}V${sh - 28}`, fill: 'none', stroke: '#C9DBFF', 'stroke-width': 2.4, 'stroke-linecap': 'round', opacity: 0.65 }, phDecor);
  box(scr, 0, sh / 2 - 52, sw, 32, { font: `800 21px ${F.ui}`, color: UI.ink, textAlign: 'center', whiteSpace: 'nowrap' }, L.ui.greeting);
  const BW = 2 * 20 + 26 + 8 + textW(L.ui.startShare, `800 24px ${F.ui}`), BH = 54;
  const cast = row(scr, { position: 'absolute', left: f2((sw - BW) / 2) + 'px', top: f2(sh / 2 + 22 - BH / 2) + 'px', width: f2(BW) + 'px', height: BH + 'px', padding: '0 20px', gap: '8px', borderRadius: BH / 2 + 'px', background: UI.primary, color: '#FFFFFF', font: `800 24px ${F.ui}`, transformOrigin: '50% 50%', boxShadow: `0 4px 0 ${UI.primaryD}` });
  cast.appendChild(glyph('cast', 26, '#FFFFFF', 2.4));
  h('span', { text: L.ui.startShare }, cast);
  const couch = couchStrip(el, F, { w: 300, names: L.names, who: SEATED });
  couch.el.style.left = f2((w - 300) / 2) + 'px';
  couch.el.style.top = f2(hh - 86 - 100) + 'px';
  const dock = row(el, { position: 'absolute', left: '0', bottom: '0', width: w + 'px', height: '86px', padding: '0 14px', gap: '12px', background: MIN.frame.tint, borderTop: `2px solid ${UI.line}` });
  dock.appendChild(glyph('bars', 22, UI.muted));
  const voice = row(dock, { height: '50px', borderRadius: '25px', background: MIN.pill });
  const pair = row(voice, { height: '50px', borderRadius: '25px 0 0 25px', border: `2.5px solid ${UI.primary}`, background: '#FFFFFF' });
  for (const [n, sep] of [['mic', true], ['headphones', false]]) row(pair, { height: '100%', padding: '0 11px', borderRight: sep ? `2.5px solid ${UI.primary}` : 'none' }).appendChild(glyph(n, 24, UI.ink));
  row(voice, { width: '50px', justifyContent: 'center' }).appendChild(glyph('door', 24, RED));
  const tailEnd = row(dock, { marginLeft: 'auto', gap: '12px' });
  tailEnd.appendChild(glyph('pip', 24, UI.ink));
  row(tailEnd, { width: '54px', height: '54px', justifyContent: 'center', borderRadius: '27px', background: MIN.pill }).appendChild(glyph('cast', 26, UI.ink));
  const parts = {
    el, w, hh,
    /** The TV's 开始分享, its middle (UI px) and its width. */
    castAt: [TV.x + TV.side + sw / 2, TV.y + TV.side + sh / 2 + 22], castW: BW,
    set(st = {}) {
      const k = st.castPress || 0;
      cast.style.transform = `translateY(${f2(3 * k)}px) scale(${f2(1 - 0.06 * k)})`;
      cast.style.boxShadow = `0 ${f2(4 - 3 * k)}px 0 ${UI.primaryD}`;
      couch.seats.forEach((g, i) => { g.style.display = i < (st.present ?? 4) ? '' : 'none'; });
    },
  };
  return parts;
}
