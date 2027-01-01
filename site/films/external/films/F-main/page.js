// F-main · the page on the paper: the room in the product's Minimal layout (minimal.js), with what this film adds round
// it. Its stage holds the shares: 阿团's shooter from the burst on, first on the TV's screen, which comes alive with it
// from where he clicked, then in its own frame as the page lands on the wall (the danmaku over it: 再来一个！ and 前方高能！
// before the live fifth, 牛！ and 爆头！ after it; its kill emblem out big over the film on the fifth, emblem.js); after
// her phone bar 小圆's camera landing beside it (去码头整点薯条！ over it); in the multi card the two to the grid and
// 阿点's Mona Lisa and 大聪明's fight sliding in beside them, then his fight in focus (阿点's tap); the remote card's
// fight, grown from that focus; 小圆's cartoon, which the room watches together, with a viewer's player bar over it
// (paused on one frame by her, its progress standing with it); the shooter again for the voice card. 邀请朋友 hangs under 邀请 in the link beat. Every label is the product's (zh.ts,
// en.ts); a camera's share is titled with the camera's name (摄像头). UI px; the film places and scales the page. Every
// value set from film time.
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, spring, ring, pressK } from '../S-kit/kit.js';
import { box, UI, PAWN, ic } from '../S-kit/ui.js';
import { minimalPage, shareTile, watchBar, MIN, TILE, SEATED, SHARE_AT } from './minimal.js';
import { catVideo } from './pics.js';
import { PICS, KILL_EMBLEM, EMBLEM_OUT } from './games.js';
import { T, B } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS } from './look.js';

const f2 = v => (+v).toFixed(2);
export const UIW = MIN.W, UIH = MIN.H;
/** A share's picture starts this far inside its tile's edge (the frame's line), the page's inside inside the page's line. */
const TILE_B = MIN.frame.line, PAGE_B = MIN.line;
/** How far a lit tile's ring and shade reach past it (UI px). */
const TILE_SHADE = 70;
/**
 * The danmaku over the shares: lanes (picture px from its top), crossing time (s), size, dark edge; and its comments,
 * [time, which of L.pic.bullets, lane, over which share]: 再来一个！ and 前方高能！ (what danmaku says before a big
 * moment) on the eighths before the live fifth, 牛！ and 爆头！ after it, over the eruption; 去码头整点薯条！ over her
 * pier as its gull lands.
 */
const BULLET = { lanes: [36, 270, 150, 380], cross: 1.7, size: 80, edge: 6 };
const BULLETS = [[T.bullets[0], 2, 0, 'shooter'], [T.bullets[1], 3, 1, 'shooter'], [T.cheers[0], 0, 2, 'shooter'], [T.cheers[1], 1, 3, 'shooter'], [T.phoneUp + 0.12, 4, 2, 'pier']];
/** The cartoon's own time: it runs from T.film, stands on its frame through 小圆's pause, and runs on from there. */
export const videoAt = t => (t < T.pause ? t - T.film : t < T.play ? T.pause - T.film : t - T.film - (T.play - T.pause));
/** The cartoon's length (s), as its player's progress counts it: short, so that the bar is seen to run and to stand. */
const CLIP = 10;
export const pausedAt = t => t >= T.pause && t < T.play;
/** Who shares each picture, its title (the share's own, plain words; a camera's is the camera's name), whether it is his own. */
const SHARES = L => ({
  shooter: ['tuan', L.win.shooter, true], pier: ['yuan', L.ui.tabCamera], draw: ['dian', L.win.draw], fight: ['cong', L.win.fight], video: ['yuan', L.win.video],
});
/**
 * The stage's layouts (UI px inside the page's line: a tile's top left and its scale; every tile is drawn at the one
 * share's size), as the product lays out its Minimal stage over the couch: one share where the empty TV stood, its
 * picture on the TV's screen; two side by side; four tiled two by two in the one share's place; one in focus with the
 * others small in a column beside it.
 */
const ONE = { x: MIN.pic.x - TILE_B, y: MIN.pic.y - TILE_B, s: 1 };
const TWO = [71, 729].map(x => ({ x, y: 181.5, s: 0.7 }));
const GRID = [0, 1, 2, 3].map(i => ({ x: 267 + (i % 2) * (TILE.w * 0.49 + 12), y: 97 + Math.floor(i / 2) * (TILE.h * 0.49 + 12), s: 0.49 }));
const FOCUS = { x: 197, y: 136.5, s: 0.86 };
const SIDE = [0, 1, 2].map(i => ({ x: 992, y: 136.5 + i * 165.5, s: 0.27 }));
/** Where a new share comes from: up from under the stage ('land'), in from the page's right edge ('move'). */
const FROM = { land: MIN.H, move: MIN.W + 30 };
/** His share's picture opens on the TV's screen from 开始分享 (picture px) over IRIS seconds after the burst. */
const IRIS = { at: [SHARE_AT[0] - PAGE_B - MIN.pic.x, SHARE_AT[1] - PAGE_B - MIN.pic.y], d: 0.1, r: 540 };

/**
 * The page in `host`: the room of the story. live: [from, to], film s, in which the TV gives way to his share's own
 * frame (room.js: as the page flies to the wall).
 */
export function makePage(host, F, L, { live }) {
  const P = minimalPage(host, F, L);
  // what the stage shows when: [from, {share: slot}, how, landing] ('move': the shares spring to their new slots, a new
  // one sliding in from the page's right edge; 'land': they reach their slots on `landing` and bounce, a new one
  // rising from under the stage; 'cut': the stage changes on the beat)
  const KF = [
    [0, { shooter: ONE }, 'cut'],
    [T.phoneCut, { shooter: TWO[0], pier: TWO[1] }, 'land', T.phoneUp],
    [T.tilesIn[0], { shooter: GRID[0], pier: GRID[1] }, 'move'],
    [T.tilesIn[1], { shooter: GRID[0], pier: GRID[1], draw: GRID[2] }, 'move'],
    [T.tilesIn[2], { shooter: GRID[0], pier: GRID[1], draw: GRID[2], fight: GRID[3] }, 'move'],
    [T.focusClick + 0.06, { fight: FOCUS, shooter: SIDE[0], pier: SIDE[1], draw: SIDE[2] }, 'move'],
    [B.remote, { fight: ONE }, 'move'],
    [B.together, { video: ONE }, 'cut'],
    [B.voice, { shooter: ONE }, 'cut'],
    // (the list: the room as it is at its fullest, four shares tiled, on the cut to the whole frame)
    [B.list, { shooter: GRID[0], pier: GRID[1], draw: GRID[2], fight: GRID[3] }, 'cut'],
  ];
  const slotAt = (name, t) => {
    let i = 0;
    while (i + 1 < KF.length && KF[i + 1][0] <= t) i++;
    const [tk, map, how, landing] = KF[i], cur = map[name];
    if (!cur) return null;
    if (how === 'cut' || i === 0) return cur;
    const prev = KF[i - 1][1][name];
    if (how === 'land') {
      const from = prev || { x: cur.x, y: FROM.land, s: cur.s }, q = E.out3(clamp((t - tk) / (landing - tk)));
      const k = 1 + 0.05 * Math.max(0, ring(t, landing, 1, 0.35, 3));
      return { x: lerp(from.x, cur.x, q), y: lerp(from.y, cur.y, q), s: lerp(from.s, cur.s, q) * k };
    }
    const from = prev || { x: FROM.move, y: cur.y, s: cur.s }, q = spring(t - tk, 0.62, 3.2);
    return { x: lerp(from.x, cur.x, q), y: lerp(from.y, cur.y, q), s: lerp(from.s, cur.s, q) };
  };
  const tiles = Object.entries(SHARES(L)).map(([name, [who, title, own]]) => {
    const hostT = box(P.tiles, 0, 0, TILE.w, TILE.h, { transformOrigin: '0 0' });
    const tl = shareTile(hostT, F, L, { title, who, own });
    const pic = name === 'video' ? catVideo(tl.pic, tl.picW, tl.picH) : PICS[name](tl.pic, tl.picW, tl.picH, L, name === 'shooter' ? { lift: [[EMBLEM_OUT.live[0], EMBLEM_OUT.live[2]]] } : undefined);
    return { name, host: hostT, tl, pic, on: null };
  });
  const byName = Object.fromEntries(tiles.map(x => [x.name, x]));
  const gW = MIN.pic.w, gH = MIN.pic.h;
  // the danmaku over the shares: the room's words flying across them (the product's overlay of the chat)
  const blHosts = {};
  const blHost = name => (blHosts[name] ??= box(byName[name].tl.el, 0, 0, gW, gH, { overflow: 'hidden', pointerEvents: 'none' }));
  const bullets = BULLETS.map(([t0, which, lane, over]) => ({ t0, el: box(blHost(over), 0, BULLET.lanes[lane], null, 100, { font: `900 ${BULLET.size}px ${F.ui}`, color: '#FFFFFF', whiteSpace: 'nowrap', WebkitTextStroke: `${BULLET.edge}px #1B1D22`, paintOrder: 'stroke fill', textShadow: `6px 6px 0 ${MIS}` }, L.pic.bullets[which]) }));
  // the player's bar over the cartoon, as a viewer's player shows it; the pause mark over it while it stands
  const watch = watchBar(byName.video.tl.el, gW, gH);
  const pauseG = s('g', { transform: `translate(${f2(gW / 2)} ${f2(gH / 2)})` }, byName.video.tl.pic);
  s('circle', { r: 86, fill: MIS, transform: 'translate(8 7)' }, pauseG);
  s('circle', { r: 86, fill: PAPER, stroke: BLUE, 'stroke-width': 8 }, pauseG);
  for (const x of [-24, 24]) s('rect', { x: x - 12, y: -39, width: 24, height: 78, rx: 7, fill: BLUE }, pauseG);
  // rapid feature showcase overlay inside the room page during the list sweep (B.list..T.allSay)
  const listShow = box(P.el, 0, 0, UIW - 2 * PAGE_B, UIH - 2 * PAGE_B, { zIndex: 4, pointerEvents: 'none', overflow: 'hidden', display: 'none' });
  const voiceHalo = box(listShow, 510, 776, 272, 66, { borderRadius: '33px', border: `4px solid ${UI.live}`, boxShadow: `0 0 0 6px rgba(47,166,106,.24), 0 0 24px rgba(47,166,106,.45)` });
  const speakRings = [0, 1, 2, 3].map(i => {
    const rx = 3 + 537 + (92 + i * 72) * 0.9, ry = 3 + 656 + 50 * 0.9;
    return box(listShow, rx - 18, ry - 18, 36, 36, { borderRadius: '50%', border: `4px solid ${UI.live}`, transformOrigin: '50% 50%' });
  });
  const chatDrawer = box(listShow, 1074, 72, 360, 690, { zIndex: '5', background: '#FFFFFF', borderLeft: `3px solid ${UI.ink}`, boxShadow: `-5px 0 0 ${YEL}, -14px 0 32px rgba(41,55,74,.16)`, display: 'flex', flexDirection: 'column', overflow: 'hidden', boxSizing: 'border-box' });
  // the open panel's tabs, in the title bar over it (聊天 open, 成员 with its count), left of the panel's button
  const chatTabs = box(listShow, 1084, 12, 280, 46, { display: 'none', alignItems: 'center', gap: '6px', font: `800 22px ${F.ui}`, whiteSpace: 'nowrap', transformOrigin: '100% 50%' });
  h('span', { text: L.small.features[2], style: { padding: '9px 16px', borderRadius: '12px', background: UI.selected, color: UI.primary } }, chatTabs);
  h('span', { text: `${L.ui.people} ${SEATED.length}`, style: { padding: '9px 12px', color: UI.muted } }, chatTabs);
  const chatThread = box(chatDrawer, 0, 0, 360, 564, { position: 'static', flex: '1', padding: '18px 16px 12px', display: 'flex', flexDirection: 'column', gap: '16px', boxSizing: 'border-box', overflow: 'hidden' });
  const chatSpec = [
    ['tuan', L.bubble.look, '#E9F8EE', 124],
    ['dian', L.pic.bullets[0], '#F1EBFF', 138],
    ['yuan', L.pic.bullets[2], '#E8F4FF', 0],
  ];
  const chatBubbles = chatSpec.map(([who, msg, bg, pillW]) => {
    const b = box(chatThread, 0, 0, 328, null, { position: 'static', display: 'flex', alignItems: 'flex-start', gap: '10px', transformOrigin: '0 50%' });
    box(b, 0, 0, 42, 42, { position: 'static', flex: 'none', borderRadius: '50%', background: PAWN[who], border: `2px solid ${UI.ink}`, boxSizing: 'border-box' });
    const col = box(b, 0, 0, null, null, { position: 'static', maxWidth: '274px', borderRadius: '16px', background: bg, border: `2px solid ${UI.line}`, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: pillW ? '8px' : '0', padding: '10px 15px', boxSizing: 'border-box' });
    h('span', { text: msg, style: { font: `800 22px ${F.ui}`, color: UI.ink, lineHeight: '1.2', whiteSpace: 'nowrap' } }, col);
    if (pillW) box(col, 0, 0, pillW, 9, { position: 'static', borderRadius: '5px', background: UI.muted, opacity: 0.28 });
    return b;
  });
  const fileMsg = box(chatThread, 0, 0, 328, null, { position: 'static', display: 'flex', alignItems: 'flex-start', gap: '10px', transformOrigin: '0 50%', marginTop: '4px' });
  box(fileMsg, 0, 0, 42, 42, { position: 'static', flex: 'none', borderRadius: '50%', background: PAWN.dian, border: `2px solid ${UI.ink}`, boxSizing: 'border-box' });
  const fileCard = box(fileMsg, 0, 0, 266, null, { position: 'relative', background: '#F4F8FF', border: `3px solid ${BLUE}`, borderRadius: '16px', boxShadow: `6px 6px 0 ${MIS}`, padding: '14px 14px', display: 'flex', alignItems: 'center', gap: '12px', boxSizing: 'border-box' });
  const fileIcon = box(fileCard, 0, 0, 48, 56, { position: 'static', flex: 'none', borderRadius: '10px', background: '#DDEAFF', border: `2.5px solid ${BLUE}`, display: 'flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box' });
  const fileSvg = s('svg', { viewBox: '0 0 24 24', width: 26, height: 26, fill: 'none', stroke: BLUE, 'stroke-width': 2.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, fileIcon);
  fileSvg.innerHTML = '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>';
  const fileBody = box(fileCard, 0, 0, 166, null, { position: 'static', flex: '1', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '10px' });
  h('span', { text: L.small.features[9], style: { font: `800 22px ${F.ui}`, color: BLUE, lineHeight: '1.15', whiteSpace: 'nowrap' } }, fileBody);
  const fileTrack = box(fileBody, 0, 0, 160, 12, { position: 'static', borderRadius: '99px', background: '#D4E0F5', overflow: 'hidden' });
  const fileFill = box(fileTrack, 0, 0, 0, 12, { position: 'static', borderRadius: '99px', background: UI.primary });
  const fileCheck = box(fileCard, 232, -16, 40, 40, { borderRadius: '50%', background: UI.live, border: `3px solid ${BLUE}`, display: 'flex', alignItems: 'center', justifyContent: 'center', transformOrigin: '50% 50%', boxSizing: 'border-box' });
  fileCheck.appendChild(ic('check', { size: 22, color: '#FFFFFF', sw: 3.3 }));
  // the composer: one field with + (a file, a picture) at its start and the send glyph at its end
  const chatComposer = box(chatDrawer, 0, 0, 360, 76, { position: 'static', flex: 'none', padding: '4px 14px 14px', display: 'flex', boxSizing: 'border-box' });
  const composerInput = box(chatComposer, 0, 0, null, 58, { position: 'static', flex: '1', borderRadius: '16px', background: '#FFFFFF', border: `2px solid ${UI.line}`, padding: '0 12px 0 7px', display: 'flex', alignItems: 'center', gap: '12px', boxSizing: 'border-box' });
  const attachBtn = box(composerInput, 0, 0, 42, 42, { position: 'static', flex: 'none', borderRadius: '12px', display: 'flex', alignItems: 'center', justifyContent: 'center', transformOrigin: '50% 50%' });
  const attachSvg = s('svg', { viewBox: '0 0 24 24', width: 26, height: 26, fill: 'none', stroke: UI.ink, 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, attachBtn);
  attachSvg.innerHTML = '<path d="M12 5v14M5 12h14"/>';
  box(composerInput, 0, 0, 96, 10, { position: 'static', borderRadius: '5px', background: UI.muted, opacity: 0.28 });
  const sendSvg = s('svg', { viewBox: '0 0 24 24', width: 28, height: 28, fill: 'none', stroke: UI.muted, 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', style: 'margin-left:auto;flex:none' }, composerInput);
  sendSvg.innerHTML = '<path d="m3.5 10.5 16-7a.8.8 0 0 1 1 1l-6.8 16a.8.8 0 0 1-1.5 0L10 14l-6.5-2a.8.8 0 0 1 0-1.5ZM10 14 20 4"/>';
  const boltBadge = box(listShow, 280, 296, 62, 62, { borderRadius: '50%', background: YEL, border: `3px solid ${BLUE}`, boxShadow: `5px 5px 0 ${MIS}`, display: 'flex', alignItems: 'center', justifyContent: 'center', transformOrigin: '50% 50%' });
  boltBadge.appendChild(s('svg', { viewBox: '0 0 24 24', width: 32, height: 32, fill: BLUE, stroke: BLUE, 'stroke-width': 1.5, 'stroke-linejoin': 'round' }));
  boltBadge.firstChild.innerHTML = '<path d="M13.5 2 4 14h7l-1.5 8L19 10h-7Z"/>';
  const pingRings = [0, 1].map(() => box(listShow, 311 - 26, 327 - 26, 52, 52, { borderRadius: '50%', border: `4px solid ${UI.live}`, transformOrigin: '50% 50%' }));
  const camBadge = box(listShow, 1110, 74, 72, 72, { borderRadius: '50%', background: PINK, border: `3px solid ${BLUE}`, boxShadow: `5px 5px 0 ${YEL}`, display: 'flex', alignItems: 'center', justifyContent: 'center', transformOrigin: '50% 50%' });
  camBadge.appendChild(ic('camera', { size: 36, color: '#FFFFFF', sw: 2.3 }));
  const padBadge = box(listShow, 1106, 362, 72, 72, { borderRadius: '50%', background: PAWN.dian, border: `3px solid ${BLUE}`, boxShadow: `5px 5px 0 ${YEL}`, display: 'flex', alignItems: 'center', justifyContent: 'center', transformOrigin: '50% 50%' });
  const padSvg = s('svg', { viewBox: '0 0 24 24', width: 38, height: 38, fill: 'none', stroke: '#FFFFFF', 'stroke-width': 2.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, padBadge);
  padSvg.innerHTML = '<path d="M7 8h10a5 5 0 0 1 0 10c-1.6 0-2.6-1-3.4-2h-3.2c-.8 1-1.8 2-3.4 2A5 5 0 0 1 7 8Z"/><path d="M7.5 11v4M5.5 13h4M16 12h.01M18 14h.01"/>';
  const remoteCur = s('svg', { viewBox: '0 0 28 32', width: 58, height: 66, style: 'position:absolute;left:0;top:0;overflow:visible;filter:drop-shadow(3px 3px 0 rgba(41,55,74,.25))' }, listShow);
  remoteCur.innerHTML = `<path d="M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z" fill="${PAWN.dian}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>`;
  const listBullets = [0, 1, 2, 3].map((k, i) => box(listShow, 0, [130, 250, 380, 500][i], null, 90, { font: `900 74px ${F.ui}`, color: '#FFFFFF', whiteSpace: 'nowrap', WebkitTextStroke: `5px #1B1D22`, paintOrder: 'stroke fill', textShadow: `6px 6px 0 ${MIS}` }, L.pic.bullets[k]));
  const shooterPic = byName.shooter.tl.pic;
  const parts = { root: P.el, P };
  /** Where a named thing is at t, in page UI px: 邀请 ('link') and 复制 ('copy'), the centre of a share's picture. */
  parts.at = (name, t = 0) => {
    if (name === 'link') return P.at('invite');
    if (name === 'copy') return P.at('copy');
    const sl = slotAt(name, t) || ONE;
    return [PAGE_B + sl.x + (TILE_B + gW / 2) * sl.s, PAGE_B + sl.y + (TILE_B + gH / 2) * sl.s];
  };
  /** A share's picture at t round its centre (UI px): half its width, half its height, and its slot's scale. */
  parts.tileHalf = (name, t = 0) => { const sl = slotAt(name, t) || ONE; return [(TILE_B + gW / 2) * sl.s, (TILE_B + gH / 2) * sl.s, sl.s]; };
  /** A share's game's kill emblem where it rests at t (UI px) and its size (UI px an emblem unit). */
  parts.emblemAt = (name, t = 0) => {
    const sl = slotAt(name, t) || ONE, u = gH / 100;
    return [PAGE_B + sl.x + (TILE_B + gW / 2) * sl.s, PAGE_B + sl.y + (TILE_B + KILL_EMBLEM.y * u) * sl.s, KILL_EMBLEM.k * u * sl.s];
  };
  /** The page at t; seen(x, y, w, h): whether the camera sees any of a box on it (its centre, half its sides, UI px). */
  parts.set = (t, seen = () => true) => {
    const linkK = pressK(t, T.linkClick), copyK = pressK(t, T.copyClick);
    const inviteK = t < T.linkClick ? 0 : t < T.plane + 0.1 ? spring(t - T.linkClick, 0.5, 3.4) : 1 - E.in3(clamp((t - T.plane - 0.1) / 0.2));
    // the TV holds his share from the burst until the page is on the wall, then gives way to the share's own frame
    const frameK = E.io2(prog(...live, t));
    const listActive = t >= B.list && t < T.allSay;
    const chQ = t - T.chips[2];
    const flQ = t - T.chips[9];
    const flOn = listActive && flQ >= 0;
    const listOverOn = t >= B.list && t < T.allSay + 0.08;
    const dIn = E.out3(prog(T.chips[2], T.chips[2] + 0.12, t));
    const dOut = E.in2(prog(T.allSay - 0.14, T.allSay, t));
    const dOpen = listOverOn ? dIn * (1 - dOut) : 0;
    const stageShift = -180 * dOpen;
    P.couch.el.style.transform = dOpen > 0.001 ? `translateX(${f2(stageShift)}px)` : '';
    P.set({
      present: 1 + T.seat.filter(x => t >= x).length, tv: 1 - frameK, idle: false, shares: 1,
      invite: inviteK, linkPress: linkK, copied: t >= T.copied, copyPress: copyK, copyPop: t >= T.copied ? 1 + ring(t, T.copied, 0.1, 0.35, 4) : 1,
      sideOpen: dOpen > 0.05, sideK: dOpen,
    });
    const iq = (t - T.blast) / IRIS.d;
    shooterPic.style.clipPath = iq >= 0 && iq < 1 ? `circle(${f2(IRIS.r * E.out2(iq))}px at ${f2(IRIS.at[0])}px ${f2(IRIS.at[1])}px)` : '';
    const chipIdx = listActive ? T.chips.filter(x => t >= x).length - 1 : -1;
    listShow.style.display = listOverOn ? '' : 'none';
    const videoPopQ = t - T.chips[6];
    const videoPopOn = chipIdx === 6;
    const tileOrder = ['shooter', 'pier', 'draw', 'fight'];
    const spotMap = { 0: ['shooter'], 3: ['shooter'], 4: tileOrder, 5: ['pier'], 7: ['fight'] };
    const spotCol = { 0: [YEL, UI.primary], 3: [UI.live, UI.primary], 4: [PINK, UI.primary], 5: [PINK, UI.primary], 7: [PAWN.dian, UI.primary] };
    const spotsNow = chipIdx in spotMap ? spotMap[chipIdx] : null;
    for (const tl of tiles) {
      let sl = slotAt(tl.name, t), on = !!sl;
      let extraScale = 1, op = 1, sh = '', zi = '';
      if (tl.name === 'video' && videoPopOn) {
        const popS = 0.72 * (0.86 + 0.14 * spring(videoPopQ, 0.55, 4.8));
        sl = { x: (MIN.W - 2 * PAGE_B - TILE.w * popS) / 2, y: (MIN.H - 2 * PAGE_B - TILE.h * popS) / 2 - 22, s: popS };
        on = true;
        sh = `0 0 0 8px ${YEL}, 0 0 0 14px ${BLUE}, 0 22px 44px rgba(20,24,40,.28)`;
        zi = '3';
      } else if (listActive && spotsNow && tl.name !== 'video') {
        const lit = spotsNow.includes(tl.name);
        if (lit) {
          const [c1, c2] = spotCol[chipIdx];
          extraScale = chipIdx === 4 ? 1.03 : 1.055;
          sh = `0 0 0 10px ${c1}, 0 0 0 16px ${c2}, 0 18px 34px rgba(20,24,40,.2)`;
          zi = '2';
        } else op = 0.52;
      }
      on &&= seen(PAGE_B + sl.x + TILE.w * sl.s / 2 + stageShift, PAGE_B + sl.y + TILE.h * sl.s / 2, TILE.w * sl.s / 2 + TILE_SHADE, TILE.h * sl.s / 2 + TILE_SHADE);
      if (on !== tl.on) { tl.host.style.display = on ? '' : 'none'; tl.on = on; }
      if (!on) continue;
      // (阿点's tap on 大聪明's fight presses it)
      const pr = tl.name === 'fight' ? 1 - 0.04 * pressK(t, T.focusClick) : 1;
      const sx = sl.s * pr * extraScale;
      const offX = (TILE.w * sl.s * (extraScale - 1)) / 2, offY = (TILE.h * sl.s * (extraScale - 1)) / 2;
      tl.host.style.transform = `translate(${f2(sl.x + stageShift - offX)}px,${f2(sl.y - offY)}px) scale(${sx.toFixed(4)})`;
      tl.host.style.opacity = f2(op);
      tl.host.style.boxShadow = sh;
      tl.host.style.zIndex = zi;
      tl.tl.chrome(tl.name === 'shooter' ? frameK : 1);
      if (tl.name === 'video') {
        const vt = videoPopOn ? 2.4 + videoPopQ * 9.0 : videoAt(t);
        tl.pic.set(vt, t);
        watch.set(videoPopOn ? clamp(0.18 + videoPopQ * 3.4) : videoAt(t) / CLIP);
      } else tl.pic.set(t, t);
    }
    if (listOverOn) {
      const fadeEnd = 1 - E.in2(prog(T.allSay - 0.06, T.allSay + 0.06, t));
      // 1: 房间语音
      const vOn = chipIdx === 1;
      voiceHalo.style.display = vOn ? '' : 'none';
      const vPulse = vOn ? 0.6 + 0.4 * Math.sin((t - T.chips[1]) * 30) : 0;
      if (vOn) voiceHalo.style.opacity = f2(vPulse * fadeEnd);
      speakRings.forEach((el, i) => {
        el.style.display = vOn ? '' : 'none';
        if (!vOn) return;
        const rq = ((t - T.chips[1]) * 8 + i * 0.25) % 1;
        el.style.transform = `scale(${f2(0.85 + 0.85 * rq)})`;
        el.style.opacity = f2((1 - rq) * 0.9 * fadeEnd);
      });
      // 2..9: right-side Chat Sidebar opens ONCE at 聊天, stays docked smoothly through 弹幕, hosts 传文件 inline, closes ONCE before T.allSay
      const drawerOn = dOpen > 0.001;
      chatDrawer.style.display = chatTabs.style.display = drawerOn ? 'flex' : 'none';
      if (drawerOn) {
        chatDrawer.style.transform = `translateX(${f2(370 * (1 - dOpen))}px)`;
        chatDrawer.style.opacity = f2(Math.min(1, dOpen * 1.4));
        chatTabs.style.opacity = f2(clamp(dOpen * 2 - 1));
        chatTabs.style.transform = `scale(${f2(0.9 + 0.1 * dOpen)})`;
        chatBubbles.forEach((b, i) => {
          const bq = chQ - i * 0.028;
          b.style.opacity = f2(clamp(bq / 0.03));
          b.style.transform = `scale(${f2(bq < 0 ? 0.7 : 0.85 + 0.15 * spring(bq, 0.6, 5))})`;
        });
        const fq = flQ - 0.03;
        fileMsg.style.display = flOn && fq >= 0 ? 'flex' : 'none';
        if (flOn && fq >= 0) {
          fileMsg.style.opacity = f2(clamp(fq / 0.04));
          fileMsg.style.transform = `scale(${f2(0.84 + 0.16 * spring(fq, 0.58, 4.8))})`;
        }
        const p = flOn ? clamp((flQ - 0.06) / 0.26) : 0;
        fileFill.style.width = `${f2(p * 100)}%`;
        const ck = flOn && p >= 1 ? spring(flQ - 0.32, 0.5, 5.2) : 0;
        fileCheck.style.display = flOn && p >= 1 ? 'flex' : 'none';
        fileCheck.style.transform = `scale(${f2(ck)})`;
        if (flOn) {
          attachBtn.style.background = UI.primary;
          attachBtn.style.boxShadow = `0 0 0 4px ${YEL}`;
          attachBtn.style.transform = `scale(${f2(1 + 0.12 * clamp(1 - flQ / 0.2))})`;
          attachSvg.setAttribute('stroke', '#FFFFFF');
        } else {
          attachBtn.style.background = 'transparent';
          attachBtn.style.boxShadow = 'none';
          attachBtn.style.transform = 'scale(1)';
          attachSvg.setAttribute('stroke', UI.ink);
        }
      }
      // 3: 低延迟分享
      const latQ = t - T.chips[3];
      const latOn = chipIdx === 3;
      boltBadge.style.display = latOn ? 'flex' : 'none';
      pingRings.forEach((el, i) => {
        el.style.display = latOn ? '' : 'none';
        if (!latOn) return;
        const rq = clamp((latQ - i * 0.045) / 0.16);
        el.style.transform = `translateX(${f2(stageShift)}px) scale(${f2(0.4 + 2.2 * rq)})`;
        el.style.opacity = f2((1 - rq) * 0.9 * fadeEnd);
      });
      if (latOn) {
        boltBadge.style.transform = `translateX(${f2(stageShift)}px) scale(${f2(0.75 + 0.25 * spring(latQ, 0.5, 5))})`;
        boltBadge.style.opacity = f2(fadeEnd);
      }
      // 5: 手机开播
      const camOn = chipIdx === 5;
      camBadge.style.display = camOn ? 'flex' : 'none';
      if (camOn) {
        camBadge.style.transform = `translateX(${f2(stageShift)}px) scale(${f2(0.7 + 0.3 * spring(t - T.chips[5], 0.5, 5))}) rotate(-8deg)`;
        camBadge.style.opacity = f2(fadeEnd);
      }
      // 7: 远程控制
      const remOn = chipIdx === 7;
      padBadge.style.display = remoteCur.style.display = remOn ? 'flex' : 'none';
      if (remOn) {
        const rq = clamp((t - T.chips[7]) / 0.14);
        padBadge.style.transform = `translateX(${f2(stageShift)}px) scale(${f2(0.7 + 0.3 * spring(t - T.chips[7], 0.5, 5))}) rotate(8deg)`;
        padBadge.style.opacity = f2(fadeEnd);
        remoteCur.style.transform = `translate(${f2(lerp(820, 1020, E.out3(rq)) + stageShift)}px,${f2(lerp(610, 480, E.out3(rq)))}px)`;
        remoteCur.style.opacity = f2(fadeEnd);
      }
      // 8: 弹幕 (launch from the left edge of the open sidebar; fade cleanly during first 0.18s of chip 9)
      const blQ0 = t - T.chips[8];
      const blOut = 1 - E.in2(prog(0, 0.18, flQ));
      listBullets.forEach((el, i) => {
        const bq = (blQ0 - i * 0.032) / 0.38;
        el.style.display = bq >= 0 && bq < 1 && blOut > 0.01 && t < T.allSay + 0.05 ? '' : 'none';
        if (bq >= 0 && bq < 1 && blOut > 0.01) {
          el.style.transform = `translateX(${f2(lerp(1074, -460, bq))}px)`;
          el.style.opacity = f2(fadeEnd * blOut);
        }
      });
    }
    bullets.forEach(({ el, t0 }) => {
      const q = (t - t0) / BULLET.cross;
      el.style.display = q >= 0 && q < 1 ? '' : 'none';
      if (q >= 0 && q < 1) el.style.transform = `translateX(${f2(lerp(gW + 20, -560, q))}px)`;
    });
    const pz = pausedAt(t);
    pauseG.style.display = pz ? '' : 'none';
    if (pz) pauseG.setAttribute('transform', `translate(${f2(gW / 2)} ${f2(gH / 2)}) scale(${f2(1 + 0.25 * Math.max(0, ring(t, T.pause, 1, 0.35, 4)))})`);
  };
  return parts;
}
