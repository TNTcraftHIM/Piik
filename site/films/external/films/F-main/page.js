// F-main · the page on the paper: the App's launcher (T.launcher), the channel's first page with 创建第一间房间
// (T.createShow), then the room (T.room) as S-kit's roomPage draws it, with what this film adds around it: the four
// shares as tiles that reflow, the chat column, the watch-together dialog and the video's pause. Every label is the
// product's (zh.ts, en.ts). Laid out for the Chinese words; where a language's words run longer, a box grows or its
// words take a smaller size, only as much as they need. UI px; the film places and scales the page. Every value set
// from film time.
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, spring, ring, pressK } from '../S-kit/kit.js';
import { roomPage, tile, ic, box, avatar, textW, fitSize, UI, MARK } from '../S-kit/ui.js';
import { runner, catVideo, drawPic, camPic, stackPic } from './pics.js';
import { T, B } from './story.js';
import { PINK, YEL, BLUE, PAPER, MIS } from './look.js';

const f2 = v => (+v).toFixed(2);
export const UIW = 1440, UIH = 860;
const CHAT_W = 380;
/** The left column the product's App and channel pages share (UI px), as roomPage draws it. */
const COL = 318;
/** The launcher's 启动 and the first page's 创建第一间房间 (UI px): the cursor presses them, the camera pushes in on them. */
export const PRESS = { start: [1266, 552], create: [COL + (UIW - COL) / 2, 506] };
/** Icons the launcher needs beyond S-kit's set (lucide's paths, the product's icon family). */
const MORE_IC = {
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16v4Z"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
};
const icon = (name, opts) => { const el = ic('x', opts); el.innerHTML = MORE_IC[name]; return el; };

/** Slots (stage px) for the tiles: one big; a 2 × 2 grid; the grid beside the chat column; 聚焦 (one big, the rest small). */
function slots(P, mode) {
  if (mode === 'one') { const hh = 620, w = (hh - 64) * 16 / 9 + 6; return [{ x: (P.SW - w) / 2, y: 26, w, h: hh }]; }
  if (mode === 'focus') {
    const w = 800, hh = (w - 6) * 9 / 16 + 64, tx = 28 + w + 24, tw = P.SW - tx - 28, th = (tw - 6) * 9 / 16 + 64;
    return [{ x: 28, y: 26, w, h: hh }, ...[0, 1, 2].map(i => ({ x: tx, y: 26 + i * (th + 12), w: tw, h: th }))];
  }
  const chat = mode === 'chat';
  const area = chat ? P.SW - CHAT_W - 24 : P.SW;
  const w = chat ? (area - 56 - 24) / 2 : 420, hh = (w - 6) * 9 / 16 + 64;
  const x0 = chat ? 28 : (area - (2 * w + 24)) / 2, y0 = chat ? 40 : 18;
  return [0, 1, 2, 3].map(i => ({ x: x0 + (i % 2) * (w + 24), y: y0 + Math.floor(i / 2) * (hh + 24), w, h: hh }));
}
const lerpSlot = (a, b, q) => ({ x: lerp(a.x, b.x, q), y: lerp(a.y, b.y, q), w: lerp(a.w, b.w, q), h: lerp(a.h, b.h, q) });

/**
 * A product-style button (primary or quiet, a pill) with an optional icon, as an absolutely placed box: its left edge
 * at x, or centred on cx (its width from its words, so a press point stays its middle in every language).
 */
function button(parent, F, { x, cx, y, label, icon: icn, primary = true, size = 28, hh = 72 }) {
  if (cx != null) x = cx - buttonW(F, { label, icon: icn, size }) / 2;
  const el = box(parent, x, y, null, hh, { display: 'flex', alignItems: 'center', gap: '12px', padding: '0 30px', background: primary ? UI.primary : '#fff', color: primary ? '#fff' : UI.ink, border: primary ? 'none' : `2px solid ${UI.line}`, borderRadius: '999px', font: `800 ${size}px ${F.ui}`, whiteSpace: 'nowrap', transformOrigin: '50% 50%', boxShadow: primary ? `0 5px 0 ${UI.primaryD}` : 'none' });
  const opts = { size: size + 4, color: primary ? '#fff' : UI.ink, sw: 2.4 };
  if (icn) el.appendChild(MORE_IC[icn] ? icon(icn, opts) : ic(icn, opts));
  h('span', { text: label }, el);
  return el;
}
/** A button's width: its padding, its icon and the gap after it, its words. */
const buttonW = (F, { label, icon: icn, size = 28 }) => 60 + (icn ? size + 4 + 12 : 0) + textW(label, `800 ${size}px ${F.ui}`);
const press = (el, k) => { el.style.transform = `translateY(${f2(4 * k)}px) scale(${f2(1 - 0.06 * k)})`; };
/** A row of an icon and words (the product's quiet controls and headers); `k` scales its words, not its icon. */
const row = (parent, x, y, F, { icn, text, size = 24, weight = 700, color = UI.ink, gap = 12, k = 1 }) => {
  const el = box(parent, x, y, null, size + 16, { display: 'flex', alignItems: 'center', gap: `${gap}px`, font: `${weight} ${size}px ${F.ui}`, color, whiteSpace: 'nowrap' });
  if (icn) el.appendChild(MORE_IC[icn] ? icon(icn, { size: size + 2, color, sw: 2.2 }) : ic(icn, { size: size + 2, color, sw: 2.2 }));
  if (text) h('span', { text, style: { fontSize: size * k + 'px' } }, el);
  return el;
};
/** The left column of the App and of a channel page: its header row and the profile row at its foot. */
function column(parent, F, { head, icn, right, foot }) {
  box(parent, 0, 84, COL, UIH - 84, { background: UI.wall, borderRight: `2px solid ${UI.line}` });
  // (the header and the control at its right share the column's width, clear of each other and of its right edge;
  // words longer than that take one smaller size, the control then ending at the column's inset)
  const HEAD = { x: 28, gap: 16, inset: 20, rightX: COL - 118, ic: 24 + 2 + 12, rightIc: 22 + 2 + 8 };
  const hw = textW(head, `800 24px ${F.ui}`), rw = right ? textW(right, `700 22px ${F.ui}`) : 0;
  const k = Math.min(1, (COL - HEAD.inset - HEAD.x - HEAD.ic - (right ? HEAD.gap + HEAD.rightIc : 0)) / (hw + rw));
  row(parent, HEAD.x, 104, F, { icn, text: head, size: 24, weight: 800, color: UI.muted, k });
  if (right) row(parent, k < 1 ? COL - HEAD.inset - HEAD.rightIc - k * rw : HEAD.rightX, 104, F, { icn: 'sliders', text: right, size: 22, color: UI.muted, gap: 8, k });
  box(parent, 0, UIH - 92, COL, 2, { background: UI.line });
  const f = row(parent, 28, UIH - 72, F, { text: foot.text, size: 24, weight: 700 });
  f.insertBefore(foot.avatar, f.firstChild);
  f.appendChild(icon('pencil', { size: 22, color: UI.muted, sw: 2.2 }));
}

/**
 * The page in `host`. opts.game: the picture 阿团's game is drawn with (its tile, the picker's thumbnail, the chat's
 * screenshot), a (svg, w, h) → { set(t) } like game.js gamePic, which F-main passes; the style films F-a keep the
 * earlier runner, the default.
 */
export function makePage(host, F, L, { game: gameOf = runner } = {}) {
  const root = box(host, 0, 0, UIW, UIH, {});
  // ------------------------------------------------------------ the launcher (to T.createShow): the App's own first page,
  // the product's arrangement (my channels on the left, the brand, 启动 with 修改设置, open a channel or invitation)
  const lau = box(root, 0, 0, UIW, UIH, { background: UI.paper, borderRadius: '28px', border: `3px solid ${UI.ink}`, overflow: 'hidden' });
  box(lau, 0, 0, UIW, 84, { background: UI.wall, borderBottom: `2px solid ${UI.line}` });
  const lTop = box(lau, 28, 16, null, 52, { display: 'flex', alignItems: 'baseline', gap: '10px', font: `800 30px ${F.ui}`, color: UI.ink });
  const lMark = ic('mark', { size: 44, color: UI.ink, sw: 2.2 });
  lMark.style.alignSelf = 'center';
  lTop.appendChild(lMark);
  h('span', { text: 'Piik.' }, lTop);
  h('span', { text: 'App', style: { font: `600 22px ${F.ui}`, color: UI.muted } }, lTop);
  box(lau, UIW - 80, 22, 40, 40, {}).appendChild(icon('more', { size: 36, color: UI.muted, sw: 2.2 }));
  column(lau, F, { head: L.ui.myChannels, icn: 'sidebar', right: L.ui.manage, foot: { text: L.ui.defaultProfile, avatar: avatar('dian', 40) } });
  box(lau, 34, 164, 260, 34, { font: `500 24px ${F.ui}`, color: UI.muted }, L.ui.noChannels);
  row(lau, 40, 214, F, { icn: 'plus', text: L.ui.addChannel, size: 24 });
  const MX = COL + 60; // the main column's left edge
  box(lau, MX, 124, 700, 34, { font: `800 24px ${F.ui}`, color: UI.primary }, L.ui.launchEyebrow);
  box(lau, MX - 4, 164, 760, 200, { font: `900 82px/1.15 ${F.ui}`, color: UI.ink, whiteSpace: 'pre' }, `${L.ui.launchFirst}\n${L.ui.launchLast}`);
  box(lau, MX, 362, 760, 40, { font: `500 28px ${F.ui}`, color: UI.muted }, L.ui.launchDesc);
  box(lau, UIW - 280, 150, 180, 180, {}).appendChild(ic('mark', { size: 180, color: UI.primary, sw: 2.2 }));
  box(lau, MX, 480, 700, 48, { font: `800 34px ${F.ui}`, color: UI.ink }, L.ui.launchRoom);
  // 修改设置 stands before 启动 (at 990, or nearer it when its words are longer) and the hint wraps short of it
  const START = { label: L.ui.launchStart, icon: 'arrow', size: 32 };
  const changeX = Math.min(990, PRESS.start[0] - buttonW(F, START) / 2 - 24 - (26 + 10 + textW(L.ui.launchChange, `700 24px ${F.ui}`)));
  box(lau, MX, 534, Math.min(640, changeX - 24 - MX), null, { font: `500 21px ${F.ui}`, color: UI.muted }, L.ui.launchHint);
  row(lau, changeX, 534, F, { icn: 'sliders', text: L.ui.launchChange, size: 24, gap: 10 });
  const startBtn = button(lau, F, { ...START, cx: PRESS.start[0], y: PRESS.start[1] - 38, hh: 76 });
  box(lau, MX, 626, UIW - MX - 60, 2, { background: UI.line });
  box(lau, MX, 656, 600, 44, { font: `800 30px ${F.ui}`, color: UI.ink }, L.ui.openTitle);
  const openF = box(lau, MX, 716, 780, 66, { display: 'flex', alignItems: 'center', gap: '14px', padding: '0 20px', border: `2px solid ${UI.line}`, borderRadius: '16px', background: '#fff', font: `500 24px ${F.ui}`, color: UI.muted });
  openF.appendChild(ic('link', { size: 28, color: UI.muted, sw: 2.2 }));
  h('span', { text: L.ui.openField }, openF);
  button(lau, F, { x: MX + 800, y: 714, label: L.ui.open, icon: 'arrow', primary: false, size: 24, hh: 70 });
  // ------------------------------------------------------------ the channel's first page (to T.room): 房间总览, an
  // empty channel with 从一间房间开始 and its one button
  const pre = box(root, 0, 0, UIW, UIH, { background: UI.paper, borderRadius: '28px', border: `3px solid ${UI.ink}`, overflow: 'hidden' });
  box(pre, 0, 0, UIW, 84, { borderBottom: `2px solid ${UI.line}` });
  box(pre, 26, 16, 52, 52, {}).appendChild(ic('mark', { size: 52, color: UI.ink, sw: 2.2 }));
  box(pre, COL + 28, 22, 400, 40, { font: `800 30px ${F.ui}`, color: UI.ink }, L.ui.overview);
  column(pre, F, { head: L.ui.rooms, icn: 'sidebar', foot: { text: L.names.tuan, avatar: avatar('tuan', 40, { crown: true }) } });
  box(pre, 34, 164, 270, 34, { font: `500 22px ${F.ui}`, color: UI.muted, whiteSpace: 'nowrap' }, L.ui.noRooms);
  const CX = PRESS.create[0];
  const couchIc = box(pre, CX - 52, 176, 104, 104, { borderRadius: '26px', background: '#FDEBD3', display: 'flex', alignItems: 'center', justifyContent: 'center' });
  couchIc.appendChild(ic('couch', { size: 62, color: UI.couchD, sw: 2 }));
  box(pre, CX - 400, 304, 800, 56, { font: `800 44px ${F.ui}`, color: UI.ink, textAlign: 'center' }, L.ui.startRoom);
  // (longer words wrap into balanced lines above the button)
  box(pre, CX - 460, 372, 920, null, { font: `500 23px ${F.ui}`, color: UI.muted, textAlign: 'center', textWrap: 'balance' }, L.ui.firstHint);
  const createBtn = button(pre, F, { cx: CX, y: PRESS.create[1] - 42, label: L.ui.createFirst, icon: 'plus', size: 32, hh: 84 });
  // ------------------------------------------------------------ the room
  const roomHost = box(root, 0, 0, UIW, UIH, {});
  const P = roomPage(roomHost, F, L, { W: UIW, H: UIH });
  // the invite popover wears the product's title for it
  P.inv.querySelector('span').textContent = L.ui.inviteTitle;
  // the picker's two windows show what they are: the game, the sketch
  gameOf(s('g', {}, P.cards[0].th), 372, 170).set(T.picker);
  drawPic(s('g', {}, P.cards[1].th), 372, 170, -30).set(0);
  // tiles: drawn once at the size of the big single slot, then scaled into their slots
  const one = slots(P, 'one')[0];
  const mk = (who, title) => {
    const hostT = h('div', { class: 'abs' }, P.tiles);
    Object.assign(hostT.style, { width: one.w + 'px', height: one.h + 'px', transformOrigin: '0 0' });
    const tl = tile(hostT, F, { w: one.w, hh: one.h, title, who });
    return { host: hostT, tl };
  };
  const tiles = { game: mk('tuan', L.win.game), dian: mk('dian', L.win.draw), cam: mk('cong', L.win.camera), phone: mk('yuan', L.win.phoneGame) };
  const gW = tiles.game.tl.picW, gH = tiles.game.tl.picH;
  const game = gameOf(s('g', {}, tiles.game.tl.pic), gW, gH);
  const drawG = s('g', {}, tiles.dian.tl.pic), vidG = s('g', {}, tiles.dian.tl.pic);
  const draw = drawPic(drawG, gW, gH, T.drawShare), vid = catVideo(vidG, gW, gH);
  const cam = camPic(tiles.cam.tl.pic, gW, gH, T.dianWatch);
  const pw = (gH) * 9 / 16;
  const phoneSvg = s('svg', { x: (gW - pw) / 2, y: 0, width: pw, height: gH, viewBox: `0 0 390 693` }, tiles.phone.tl.pic);
  const stack = stackPic(phoneSvg, 390, 693, T.phoneLand - 2.5);
  const dianTitle = tiles.dian.tl.bar.querySelector('span');
  // the video's own controls on its tile: 为所有人暂停
  const vbar = box(tiles.dian.tl.el, 0, gH - 96, gW, 96, { display: 'flex', alignItems: 'center', gap: '18px', padding: '0 26px', background: 'linear-gradient(transparent, rgba(0,0,0,.55))' });
  const pauseBtn = box(vbar, 0, 0, null, 64, { position: 'static', display: 'flex', alignItems: 'center', gap: '12px', padding: '0 24px', background: '#FFFFFF', borderRadius: '999px', font: `800 30px ${F.ui}`, color: UI.ink, transformOrigin: '50% 50%' });
  const pg = s('svg', { width: 30, height: 30, viewBox: '0 0 24 24' }, pauseBtn);
  s('rect', { x: 5, y: 4, width: 5, height: 16, rx: 1.5, fill: UI.ink }, pg); s('rect', { x: 14, y: 4, width: 5, height: 16, rx: 1.5, fill: UI.ink }, pg);
  h('span', { text: L.ui.pauseAll }, pauseBtn);
  // the watch-together dialog over the stage
  const dlg = box(P.el, P.SX + 150, P.SY + 120, 760, 400, { background: '#FFFFFF', border: `3px solid ${UI.ink}`, borderRadius: '26px', boxShadow: '0 20px 50px rgba(20,24,40,.22)', transformOrigin: '50% 50%' });
  const dT = box(dlg, 34, 28, 600, 44, { display: 'flex', alignItems: 'center', gap: '14px', font: `800 34px ${F.ui}`, color: UI.ink });
  dT.appendChild(ic('display', { size: 36, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.watchTogether }, dT);
  box(dlg, 36, 104, 600, 36, { font: `700 26px ${F.ui}`, color: UI.muted }, L.ui.watchUrl);
  const field = box(dlg, 34, 148, 690, 76, { display: 'flex', alignItems: 'center', gap: '12px', padding: '0 22px', border: `3px solid ${UI.primary}`, borderRadius: '18px' });
  field.appendChild(ic('link', { size: 30, color: UI.muted, sw: 2.2 }));
  const urlBars = [90, 60, 140, 80, 110].map(wv => box(field, 0, 0, wv, 16, { position: 'static', borderRadius: '8px', background: '#C9D3E3', flex: 'none', transformOrigin: '0 50%' }));
  const watchBtn = button(dlg, F, { x: 34, y: 270, label: L.ui.startWatch, icon: 'display', size: 30, hh: 80 });
  // the chat column
  const chat = box(P.stage, P.SW - CHAT_W, 0, CHAT_W, P.SH - 124, { background: '#FFFFFF', borderLeft: `2px solid ${UI.line}`, overflow: 'hidden' });
  const cHead = box(chat, 24, 20, CHAT_W - 48, 44, { display: 'flex', alignItems: 'center', gap: '12px', font: `800 28px ${F.ui}`, color: UI.ink });
  cHead.appendChild(ic('chat', { size: 30, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.lounge }, cHead);
  const msg = (who, y, hh) => {
    const m = box(chat, 20, y, CHAT_W - 40, hh, { transformOrigin: '0 50%' });
    // (the arrival's glow behind the message, fading as it settles)
    m.glow = box(m, -12, -8, CHAT_W - 16, hh + 4, { borderRadius: '18px', background: YEL, opacity: '0' });
    const av = box(m, 0, 4, 44, 60, {}); av.appendChild(avatar(who, 54));
    box(m, 56, 0, 260, 34, { font: `800 24px ${F.ui}`, color: UI.muted }, L.names[who]);
    return m;
  };
  const m1 = msg('yuan', 88, 110);
  box(m1, 56, 40, null, 56, { padding: '8px 18px', background: UI.selected, borderRadius: '6px 18px 18px 18px', font: `700 28px ${F.ui}`, color: UI.ink, whiteSpace: 'nowrap' }, L.pic.msg);
  const m2 = msg('dian', 214, 230);
  const shot = box(m2, 56, 40, 260, 160, { borderRadius: '14px', overflow: 'hidden', border: `2px solid ${UI.line}` });
  const shotSvg = s('svg', { width: 260, height: 160, viewBox: '0 0 260 146.25', preserveAspectRatio: 'xMidYMid slice' }, shot);
  gameOf(shotSvg, 260, 146.25).set(T.shot);
  // the file card: its 下载 beside the size, or on a row of its own under it when its words are too long for that,
  // the card and its message growing by the row (as far as the message's arrival glow still fits the column)
  const FC = { w: 268, h: 112, x: 168, inset: 24, row: 82 };
  const beside = FC.x + 28 + textW(L.ui.download, `800 22px ${F.ui}`) <= FC.w - 4 - FC.inset + 0.5;
  const cardGrow = beside ? 0 : FC.row - 62;
  const m3 = msg('cong', 460, 170 + cardGrow);
  const card = box(m3, 56, 40, FC.w, FC.h + cardGrow, { border: `2px solid ${UI.line}`, borderRadius: '16px', background: UI.wall });
  const fi = box(card, 16, 20, 44, 52, { borderRadius: '8px', background: YEL, border: `2px solid ${UI.ink}` });
  box(fi, 8, 14, 24, 4, { background: UI.ink, borderRadius: '2px' }); box(fi, 8, 24, 18, 4, { background: UI.ink, borderRadius: '2px' });
  box(card, 74, 14, 190, 34, { font: `800 23px ${F.ui}`, color: UI.ink, whiteSpace: 'nowrap', overflow: 'hidden' }, L.pic.file);
  box(card, 74, 48, 100, 28, { font: `600 20px ${F.ui}`, color: UI.muted }, L.pic.fileSize);
  const dl = box(card, beside ? FC.x : 74, beside ? 62 : FC.row, null, 40, { display: 'flex', alignItems: 'center', gap: '6px', padding: '0 14px', background: UI.primary, color: '#fff', borderRadius: '12px', font: `800 22px ${F.ui}` });
  h('span', { text: L.ui.download }, dl);

  const parts = { root, P, lau, pre, roomHost, tiles, startBtn, createBtn, dlg, watchBtn, pauseBtn, chat, game, cardGrow };
  /** Where a named thing is, in page UI px, at time t (cursor targets, sparks). */
  // (laid out numbers, not DOM measures: a hidden face measures nothing)
  // (the link button and the invite's copy button follow the room's name in the top bar)
  const TGT = { link: [P.linkX + 28, 42], copy: [P.linkX + 160, 248], share: [150, 769], sound: [1251, 371], card: [661, 540], ...PRESS,
    watchBtn: [P.SX + 150 + 177, P.SY + 120 + 310], url: [P.SX + 150 + 300, P.SY + 120 + 186] };
  // the right end of 为所有人暂停, past its last character (the bar's and button's padding, the mark and its gap, the
  // words, a little more): the hand covers none of it
  const PAUSE_END = 26 + 24 + 30 + 12 + textW(L.ui.pauseAll, `800 30px ${F.ui}`) + 12;
  parts.at = (name, t) => {
    if (TGT[name]) return TGT[name];
    if (name === 'pause') { const sl = tileSlotAt('dian', t); return [P.SX + sl.x + PAUSE_END * sl.w / one.w, P.SY + sl.y + (gH - 40) * sl.h / one.h]; }
    const sl = tileSlotAt(name, t);
    if (sl) return [P.SX + sl.x + sl.w / 2, P.SY + sl.y + sl.h / 2];
    return [UIW / 2, UIH / 2];
  };
  // the layout over time: [from, mode]; 聚焦 names the share it makes big (the video). The chat column opens just
  // before the chat beat, so the camera arrives on it open.
  const CHAT_IN = B.chat - 0.3;
  // (the game is made big through the party for the style films, whose room shows the page then; F-main's own
  // party is play.js over it)
  const LAYOUT = [[0, 'one'], [T.drawShare, 'grid'], [CHAT_IN, 'chat'], [T.video - 0.3, 'focus:dian'], [B.help - 0.01, 'chat'],
    [B.party + 0.6, 'focus:game'], [B.tomato - 0.4, 'chat']];
  const ORDER = ['game', 'dian', 'cam', 'phone'];
  const slotOf = (name, mode) => {
    if (!mode.startsWith('focus')) return ORDER.indexOf(name);
    const f = mode.slice(6);
    return name === f ? 0 : 1 + ORDER.filter(n => n !== f).indexOf(name);
  };
  const modeAt = t => { let i = 0; while (i + 1 < LAYOUT.length && t >= LAYOUT[i + 1][0]) i++; return i; };
  function tileSlotAt(name, t) {
    if (!ORDER.includes(name)) return null;
    const i = modeAt(t), mode = LAYOUT[i][1], cur = slots(P, mode.split(':')[0]);
    const b = cur[Math.min(slotOf(name, mode), cur.length - 1)];
    if (i === 0) return b;
    const pm = LAYOUT[i - 1][1], prev = slots(P, pm.split(':')[0]);
    return lerpSlot(prev[Math.min(slotOf(name, pm), prev.length - 1)], b, E.io2(prog(LAYOUT[i][0], LAYOUT[i][0] + 0.4, t)));
  }
  parts.tileSlotAt = tileSlotAt;
  const ARR = { game: T.shareLand, dian: T.drawShare, cam: T.camShare, phone: T.phoneLand };
  const focusing = t => LAYOUT[modeAt(t)][1].startsWith('focus');
  /** The chat column: in with the first message, out of the way while a share is 聚焦. */
  const chatK = t => {
    let v = 0, from = 0, t0 = -1;
    for (const [ts, mode] of LAYOUT) if (t >= ts && ts >= CHAT_IN) { from = v; v = mode.startsWith('focus') ? 0 : 1; t0 = ts; }
    return t0 < 0 ? 0 : lerp(from, v, E.io2(prog(t0, t0 + 0.4, t)));
  };
  let lastFace = '', lastTitle = '';

  parts.set = (t, st = {}) => {
    const face = t < T.createShow ? 'lau' : t < T.room ? 'pre' : 'room';
    if (face !== lastFace) {
      lau.style.display = face === 'lau' ? '' : 'none';
      pre.style.display = face === 'pre' ? '' : 'none';
      roomHost.style.display = face === 'room' ? '' : 'none';
      lastFace = face;
    }
    if (face === 'lau') { press(startBtn, pressK(t, T.startClick)); return; }
    if (face === 'pre') { press(createBtn, pressK(t, T.createClick)); createBtn.style.scale = f2(spring(t - T.createShow, 0.45, 3.4)); return; }
    const linkK = pressK(t, T.linkClick), copyK = pressK(t, T.copyClick);
    const inviteK = t < T.linkClick ? 0 : t < T.plane + 0.1 ? spring(t - T.linkClick, 0.5, 3.4) : 1 - E.in3(prog(T.plane + 0.1, T.plane + 0.3, t));
    const pickK = t < T.picker ? 0 : t < T.pickerOut ? spring(t - T.picker, 0.5, 3.2) : 1 - E.in3(prog(T.pickerOut, T.pickerOut + 0.16, t));
    const present = 1 + T.seat.filter(x => t >= x).length;
    // the room's own couch strip: 阿团 alone when the room is made, the friends as they sit, until the picture lands
    P.set({
      present, strip: t < T.shareLand - 0.3, heading: t < T.shareLand - 0.3, invite: inviteK, linkPress: linkK, copied: t >= T.copied, copyPress: copyK,
      copyPop: t >= T.copied ? 1 + ring(t, T.copied, 0.1, 0.35, 4) : 1,
      sharePress: pressK(t, T.shareClick), picker: pickK, sound: E.out3(prog(T.soundClick, T.soundClick + 0.14, t)), cardPress: pressK(t, T.cardClick),
      grid: t >= T.drawShare && !focusing(t),
    });
    // each one on the strip hops once as they arrive: 阿团 with the room, the friends as they land on the couch
    [T.room + 0.08, ...T.seat].forEach((t0, i) => {
      const up = t < t0 || t > t0 + 0.32 ? 0 : Math.sin(Math.PI * (t - t0) / 0.32);
      P.strip.seats[i].setAttribute('transform', `translate(0 ${f2(-9 * up)})`);
    });
    const fo = focusing(t);
    P.segFocus.style.background = fo ? '#fff' : 'transparent';
    P.segFocus.style.boxShadow = fo ? `0 0 0 2px ${UI.primary}` : 'none';
    // tiles
    for (const [name, tt] of Object.entries(tiles)) {
      const on = t >= ARR[name] - 0.02;
      tt.host.style.display = on ? '' : 'none';
      if (!on) continue;
      const sl = tileSlotAt(name, t);
      const land = landK(t, ARR[name]);
      tt.host.style.left = f2(sl.x) + 'px';
      tt.host.style.top = f2(sl.y) + 'px';
      tt.host.style.transform = `translate(0px, ${f2((1 - land.k) * -70)}px) scale(${f2(sl.w / one.w * land.sx)},${f2(sl.h / one.h * land.sy)})`;
    }
    if (t >= T.shareLand - 0.02) game.set(st.gameT ?? t);
    if (t >= T.drawShare - 0.02) {
      const video = t >= T.video;
      drawG.style.display = video ? 'none' : '';
      vidG.style.display = video ? '' : 'none';
      const title = video ? L.win.video : L.win.draw;
      if (title !== lastTitle) { dianTitle.textContent = title; lastTitle = title; }
      if (video) vid.set(st.videoT ?? t); else draw.set(t);
      const vb = t >= T.pause - 0.45 && t < T.play + 0.3;
      vbar.style.display = vb ? 'flex' : 'none';
      press(pauseBtn, pressK(t, T.pause));
    }
    if (t >= T.camShare - 0.02) cam.set(t);
    if (t >= T.phoneLand - 0.02) stack.set(t);
    // the watch-together dialog
    const dk = t < T.syncUrl - 0.3 ? 0 : t < T.syncStart + 0.12 ? spring(t - (T.syncUrl - 0.3), 0.5, 3.4) : 1 - E.in3(prog(T.syncStart + 0.12, T.syncStart + 0.3, t));
    dlg.style.display = dk > 0.001 ? '' : 'none';
    if (dk > 0.001) {
      dlg.style.transform = `scale(${f2(dk)})`;
      urlBars.forEach((b, i) => { b.style.transform = `scaleX(${f2(E.out3(clamp((t - T.syncUrl - i * 0.03) / 0.12)))})`; });
      press(watchBtn, pressK(t, T.syncStart));
    }
    // the chat column
    const ck = chatK(t);
    chat.style.display = ck > 0.001 ? '' : 'none';
    if (ck > 0.001) chat.style.transform = `translateX(${f2((1 - ck) * CHAT_W)}px)`;
    // each message arrives from the column's edge, overshoots into place and glows as it lands: the arrival is the beat
    [[m1, T.msgSend], [m2, T.imgDrop], [m3, T.fileDrop]].forEach(([m, t0]) => {
      const k = t < t0 - 0.12 ? 0 : spring(t - (t0 - 0.12), 0.42, 3.4);
      m.style.display = k > 0.001 ? '' : 'none';
      if (k > 0.001) m.style.transform = `translateX(${f2((1 - k) * 260)}px) rotate(${f2((1 - k) * 8)}deg) scale(${f2(0.55 + 0.45 * k)})`;
      m.glow.style.opacity = f2(t < t0 ? 0 : 0.85 * (1 - E.out2(clamp((t - t0) / 0.7))));
    });
  };
  return parts;
}
/** A share's landing: drops in from above, squashes, settles. */
function landK(t, t0) {
  const k = t < t0 ? 0 : spring(t - t0, 0.42, 3.3);
  const sq = 1 - ring(t, t0 + 0.08, 0.08, 0.35, 3.4);
  return { k, sx: 1 / Math.sqrt(sq), sy: sq };
}
