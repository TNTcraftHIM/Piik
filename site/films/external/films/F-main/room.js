// F-main · the room: one world under one camera from the first frame to the stop. 阿团's desk on the left, the
// orange couch on the right with the three friends' seats, the page taped above the couch (launcher, first page,
// room). The opening's three home cards hover over the empty seats; the friends come out of them onto the couch.
// The opening's five problems are fuss.js's things in this world; the help and party beats are play.js's scene.
// Every frame is a pure function of film time (engine/ENGINE.md).
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, TAU, spring, ring, landSq, hop, shakes, pressK, blinkAt, spray, rng } from '../S-kit/kit.js';
import { painter, pawn, piika, couch } from '../S-kit/cast.js';
import { phone as phoneDev } from '../S-kit/devices.js';
import { ic, box, avatar, textW, UI } from '../S-kit/ui.js';
import { home, device } from './homes.js';
import { makePage, UIW, UIH, PRESS } from './page.js';
import { catVideo, drawPic, camPic, desktopPic, stackPic } from './pics.js';
import { gamePic, BIG_GEM } from './game.js';
import { makeFuss, fussTuan, fussFriend } from './fuss.js';
import { T, B, ARRIVE } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, PAINTER, COUCH_C, SPARKS, marker, boilFilter, frameSvg, popK, stampK } from './look.js';

const f2 = v => (+v).toFixed(2);
const FW = 1920, FH = 1080;
export const WIN = { x: 732, y: 50, s: 0.78, rot: -1.2 };
export const COUCH = { x0: 770, x1: 1868 }, SEAT_Y = 990;
export const SEAT = { tuan: 966, dian: 1196, yuan: 1426, cong: 1656 };
const PK = 1.62;
export const TUAN = [400, 800]; // 阿团's feet behind his desk: his head just over the laptop's lid
export const DESK = { x: 400, top: 905 };
const PDESK = [625, 905], PDESK_K = 0.42; // Piika on the desk
const PARM = [818, 898], PARM_K = 0.6; // Piika on the couch's left arm
export const CARD = { w: 230, h: 172, y: 818 }; // the home cards over the empty seats (world)
export const CORNER = { dian: [96, 968, -7], yuan: [232, 998, 3], cong: [366, 978, -4] }; // the cards, shrunk (screen)
export const CARD_SMALL = 0.62;
export const HEAD = who => [SEAT[who], SEAT_Y - 139]; // a couch pawn's head centre
export const TUAN_HEAD = [TUAN[0], TUAN[1] - 139];
const MENU = [TUAN_HEAD[0] + 70, TUAN_HEAD[1] - 230]; // the reaction menu beside 阿团 (world)
/** Piik's icon on his laptop's screen (world): its centre and size; its name under it. */
export const ICON_AT = [DESK.x, 774];
const ICON_S = 128, NAME_PX = 30;
/**
 * Piika's first entrance (the savior of the day): out of the bursting icon it jumps at us
 * and lands on the desk in front of his screen (PPOSE, big in the close shot), its star bursting behind it, and does
 * the mark's gesture; on the blast its wave goes out of its body (PBLAST); then it hops to its place on the desk.
 */
const PPOSE = [ICON_AT[0], DESK.top], PPOSE_K = 0.5;
export const PBLAST = [PPOSE[0], PPOSE[1] - 123 * PPOSE_K];
/** Its landing, its wink (the mark's, with the two gold sparks), its hop to the desk once the launcher is out. */
const P_LAND = T.piikaOut + 0.25, P_WINK = T.piikaOut + 0.62, P_HOP = T.blast + 0.55, P_HOP_LEN = 0.3;
/** 阿团's headphones fall this long onto his head, landing on the voice beat (34.0); before it he has none. */
const PHONES_DROP = 0.3;

const COS = Math.cos(WIN.rot * Math.PI / 180), SIN = Math.sin(WIN.rot * Math.PI / 180);
/** A point of the page (UI px) in the world, with the page's tilt. */
export const ui2w = (ux, uy) => { const x = ux * WIN.s, y = uy * WIN.s; return [WIN.x + x * COS - y * SIN, WIN.y + x * SIN + y * COS]; };

// ---------------------------------------------------------------- camera
const DEMO = [1190, 430, 1.15];
const WIDE = [960, 540, 1];
/** The opening's highlight: close on his screen (his eyes over the lid at the top), a slow push to the smash. */
const PLAY_CAM = [400, 770, 4.0], SMASH_CAM = [400, 772, 4.3];
/** His answer to the smash (and the stop's): 阿团 whole as he jumps, his crown in the frame, his laptop under him. */
const LOOK_CAM = [400, 700, 2.0];
/**
 * Piik arrives: in on the icon and its name on his screen, held through both clicks (阿团 over the lid right of the
 * frame's middle, clear of the said lines at the left even while 隆重介绍 lands big); then a little in and down on
 * Piika's pose in front of the screen, his face over the lid, the five things out of the frame.
 */
const ICON_CAM = [310, 735, 2.6], POSE_CAM = [330, 752, 2.7];
/** The voice beat's first instant: 阿团 at his desk and the couch together, for the headphones that land on him. */
const VOICE_CAM = [1060, 700, 1.08];
/** The link's journey: in on the three cards as the plane splits for them, held while each friend opens it and comes out. */
const CARDS_CAM = [1430, 700, 1.45];
/** A framing that puts a point of the page (UI px) at a point of the frame (screen px) at zoom z. */
const onto = ([ux, uy], [sx, sy], z) => { const [x, y] = ui2w(ux, uy); return [x - (sx - FW / 2) / z, y - (sy - FH / 2) / z, z]; };
// the arrival: a cut in on 启动 once the launcher's headline has stood (its words then 60 px tall, the headline and
// its description out of the frame at the left, under the said lines nothing of the page's), a slide to 创建第一间房间,
// then the room large; back to the whole room for the link
export const CUT_IN = T.startClick - 1 / 6;
const START_CAM = onto(PRESS.start, [960, 820], 2.6);
const CREATE_CAM = onto(PRESS.create, [1150, 650], 2.4);
const ROOM_CAM = [1270, 520, 1.85]; // the couch strip large in the middle, 开始分享 whole, clear of the said lines
const CAM = [
  [0, ...PLAY_CAM], [T.land, ...SMASH_CAM], [T.land + 0.3, ...LOOK_CAM, E.out3], [T.turn, ...LOOK_CAM], [T.turn + 0.25, ...WIDE, E.out3],
  [T.iconPop, ...WIDE], [T.iconPop + 0.3, ...ICON_CAM, E.out3], [T.piikaOut, ...ICON_CAM], [P_LAND + 0.1, ...POSE_CAM, E.out3],
  // the blast: back to the whole room with the wave, so the five are seen flying off and Piika as the one who did it
  [T.blast, ...POSE_CAM], [T.blast + 0.45, ...WIDE, E.out3],
  [CUT_IN, ...WIDE], [CUT_IN, ...START_CAM], [T.createShow, ...START_CAM], [T.createShow + 0.25, ...CREATE_CAM, E.io2], [T.room, ...CREATE_CAM],
  [T.room + 0.3, ...ROOM_CAM, E.out3], [T.linkClick - 0.42, ROOM_CAM[0] - 10, ROOM_CAM[1] + 6, ROOM_CAM[2] * 1.02], [T.linkClick - 0.12, ...WIDE, E.io2],
  [T.plane, ...WIDE], [T.plane + 0.45, ...CARDS_CAM, E.io2], [T.wave - 0.3, ...CARDS_CAM], [T.wave + 0.2, ...WIDE, E.io2],
  [T.shareClick, ...WIDE], [T.shareClick + 0.3, ...DEMO, E.io2], [T.shareLand - 0.2, ...DEMO], [T.shareLand + 0.1, ...WIDE, E.io2],
  [T.drawShare, ...WIDE], [T.drawShare + 0.3, 1230, 600, 1.08, E.io2], [T.yuanWatch - 0.15, 1230, 600, 1.08], [T.yuanWatch + 0.15, 1420, 760, 1.5, E.io2],
  [T.phoneShare - 0.1, 1420, 760, 1.5], [T.phoneShare + 0.15, 1426, 640, 2.0, E.io2], [T.phoneLand - 0.05, 1426, 640, 2.0], [T.phoneLand + 0.25, 1240, 520, 1.06, E.out3],
  [B.voice - 0.5, 1240, 520, 1.06], [B.voice - 0.1, ...VOICE_CAM, E.io2], [T.voiceJoin[0] + 0.1, ...VOICE_CAM], [T.voiceJoin[0] + 0.35, 1330, 820, 1.4, E.io2],
  [B.chat - 0.2, 1330, 820, 1.4], [B.chat + 0.1, 1560, 420, 1.45, E.io2],
  [B.sync - 0.2, 1560, 420, 1.45], [B.sync + 0.1, 1380, 400, 1.3, E.io2], [T.pause - 0.35, 1380, 400, 1.3], [T.pause, 1280, 560, 1.0, E.out3],
  // behind the help and party scene and the danmaku; the tomato; behind the pop-out; the stop tight like the opening
  [B.help, 1280, 560, 1.0], [B.help + 0.01, ...WIDE], [B.danmaku, ...WIDE],
  [B.danmaku + 0.01, 900, 700, 1.15], [B.popout, 900, 700, 1.15],
  [B.popout + 0.01, ...LOOK_CAM], [T.stopTurn, ...LOOK_CAM], [T.stopTurn + 0.25, ...WIDE, E.out3], [B.poster + 1, ...WIDE],
];
export function camAt(t) {
  let i = 1;
  while (i < CAM.length - 1 && CAM[i][0] <= t) i++;
  const a = CAM[i - 1], b = CAM[i];
  if (b[0] - a[0] < 1e-6) return { fx: b[1], fy: b[2], z: b[3] };
  const q = t <= a[0] ? 0 : t >= b[0] ? 1 : (b[4] || E.lin)((t - a[0]) / (b[0] - a[0]));
  let z = lerp(a[3], b[3], q);
  // punches on the big hits and landings
  z *= 1 + 0.06 * Math.max(0, ring(t, T.land, 1, 0.35, 3)) + 0.04 * Math.max(0, ring(t, P_LAND, 1, 0.35, 3)) + 0.03 * Math.max(0, ring(t, T.room, 1, 0.35, 3))
    + 0.035 * Math.max(0, ring(t, T.shareLand, 1, 0.35, 3)) + 0.025 * Math.max(0, ring(t, T.phoneLand, 1, 0.35, 3));
  return { fx: lerp(a[1], b[1], q), fy: lerp(a[2], b[2], q), z };
}
export const toScreen = (c, x, y) => [(x - c.fx) * c.z + FW / 2, (y - c.fy) * c.z + FH / 2];
/**
 * The voice beat is the couch's: as the camera goes down to 阿团 and the couch the page lifts out of the frame (its
 * left column's voice controls and 开始分享 would stand under the said lines, cut by them), and it is back in its place
 * as the camera goes up to the chat. World px, with the camera's two moves.
 */
const LIFT = 560;
const pageLift = t => LIFT * (E.io2(prog(B.voice - 0.5, B.voice - 0.1, t)) - E.io2(prog(B.chat - 0.2, B.chat + 0.1, t)));

// ---------------------------------------------------------------- the screens' contents
/** The room page in miniature (a screen showing it). set(t): the people on its couch bob with the music's beats. */
export const MINI = (svg, w, hh) => {
  s('rect', { width: w, height: hh, fill: '#FFFEFB' }, svg);
  s('rect', { width: w, height: hh * 0.1, fill: '#E9ECF1' }, svg);
  s('rect', { y: hh * 0.1, width: w * 0.22, height: hh * 0.9, fill: '#F3F5F8' }, svg);
  s('rect', { x: w * 0.03, y: hh * 0.82, width: w * 0.16, height: hh * 0.1, rx: hh * 0.03, fill: UI.primary }, svg);
  s('rect', { x: w * 0.34, y: hh * 0.62, width: w * 0.54, height: hh * 0.14, rx: hh * 0.07, fill: UI.couch }, svg);
  const dots = [0, 1, 2, 3].map(i => s('circle', { cx: w * (0.42 + i * 0.13), cy: hh * 0.58, r: hh * 0.045, fill: ['#3CC47C', '#A77CF2', '#3FA9FF', '#FF9440'][i] }, svg));
  return {
    set(t) {
      dots.forEach((d, i) => {
        const q = (((t - i * 0.125) % 0.5) + 0.5) % 0.5; // a little hop on every beat, one after the other
        d.setAttribute('cy', f2(hh * (0.58 - 0.05 * Math.max(0, Math.sin(Math.PI * q / 0.25)) * (q < 0.25 ? 1 : 0))));
      });
    },
  };
};
/** A screen (nested svg) holding several pictures; show(name, t) draws one and hides the rest. */
function screenOf(svg, w, hh, kinds, opts = {}) {
  const P = {};
  for (const k of kinds) {
    const g = s('g', {}, svg);
    g.style.display = 'none';
    const pw = opts.portrait && k !== 'stack' && k !== 'mini' && k !== 'desk' ? w : null;
    let host = g, ww = w, hh2 = hh;
    if (pw) { // a landscape picture on a portrait screen: letterboxed
      s('rect', { width: w, height: hh, fill: '#14161C' }, g);
      const ph = w * 9 / 16;
      host = s('svg', { x: 0, y: (hh - ph) / 2, width: w, height: ph, viewBox: `0 0 ${w} ${ph}`, style: 'overflow:hidden' }, g);
      ww = w; hh2 = ph;
    }
    let set = () => {};
    if (k === 'mini') { const p = MINI(host, ww, hh2); set = t => p.set(t); }
    else if (k === 'desk') { const p = desktopPic(host, ww, hh2); set = t => p.set(t); }
    else if (k === 'game') { const p = gamePic(host, ww, hh2); set = t => p.set(t); }
    else if (k === 'video') { const p = catVideo(host, ww, hh2); set = t => p.set(t); }
    else if (k === 'draw') { const p = drawPic(host, ww, hh2, T.drawShare); set = t => p.set(t); }
    else if (k === 'cam') { const p = camPic(host, ww, hh2, T.dianWatch); set = t => p.set(t); }
    else if (k === 'stack') { const p = stackPic(host, ww, hh2, T.phoneLand - 2.5); set = t => p.set(t); }
    P[k] = { g, set };
  }
  let cur = null;
  return {
    show(name, t) {
      if (name !== cur) { for (const k in P) P[k].g.style.display = k === name ? '' : 'none'; cur = name; }
      if (P[name]) P[name].set(t);
    },
  };
}
// what each person's own screen shows, [from, picture]
const SCREENS = {
  tuan: [[0, 'game'], [T.slump + 0.2, 'desk'], [T.blast, 'mini'], [T.shareClick, 'game']],
  dian: [[0, 'mini'], [T.shareLand, 'game'], [T.drawShare, 'draw'], [T.dianWatch, 'cam'], [B.phone, 'game'], [T.video, 'video'], [B.help, 'game']],
  yuan: [[0, 'mini'], [T.shareLand, 'game'], [T.yuanWatch, 'draw'], [T.phoneLand, 'stack'], [T.video, 'video'], [B.help, 'stack']],
  cong: [[0, 'mini'], [T.shareLand, 'game'], [T.camShare, 'cam'], [T.congFocus, 'game'], [B.voice, 'cam'], [B.chat, 'game'], [T.video, 'video'], [B.help, 'game']],
};
const screenAt = (who, t) => { let v = SCREENS[who][0][1]; for (const [k, q] of SCREENS[who]) if (t >= k) v = q; return v; };

/** The App's badge (the 3.0 icon's favicon.svg): snow-white tile, the cobalt television over a pale screen, a gold sparkle. */
function badge(parent, size, id) {
  const sv = s('svg', { width: size, height: size, viewBox: '0 0 128 128', style: 'overflow:visible' }, parent);
  const tile = 'M48 0H80C120 0 128 8 128 48V80C128 120 120 128 80 128H48C8 128 0 120 0 80V48C0 8 8 0 48 0Z';
  const grad = (name, line, stops) => `<linearGradient id="${id}${name}" ${line} gradientUnits="userSpaceOnUse">${stops}</linearGradient>`;
  sv.innerHTML = '<defs>'
    + grad('p', 'x1="32" y1="0" x2="96" y2="128"', '<stop stop-color="#ffffff"/><stop offset=".64" stop-color="#f9fbfe"/><stop offset="1" stop-color="#ebf0f8"/>')
    + grad('g', 'x1="64" y1="33" x2="64" y2="102"', '<stop stop-color="#ffffff"/><stop offset="1" stop-color="#eef3fc"/>')
    + grad('i', 'x1="24" y1="16" x2="104" y2="113"', '<stop stop-color="#2e6be3"/><stop offset="1" stop-color="#1c49ab"/>')
    + grad('s', 'x1="99" y1="7" x2="118" y2="25"', '<stop stop-color="#ffe266"/><stop offset=".55" stop-color="#ffc33b"/><stop offset="1" stop-color="#efa020"/>')
    + '</defs>'
    + `<path d="${tile}" transform="translate(6 8)" fill="${MIS}"/>`
    + `<path d="${tile}" fill="url(#${id}p)" stroke="${BLUE}" stroke-width="2.4"/>`
    + `<rect x="17" y="33" width="94" height="69" rx="19" fill="url(#${id}g)"/>`
    + `<g fill="none" stroke="url(#${id}i)" stroke-width="7.4" stroke-linecap="round" stroke-linejoin="round">`
    + '<path d="M44 16 64 32.5 84 16"/><path d="M41.5 113 48 102.5M86.5 113 80 102.5"/><rect x="17" y="33" width="94" height="69" rx="19"/><path d="M73.5 72C79 64.6 87 64.6 92.5 72"/></g>'
    + `<circle cx="46.5" cy="69" r="6.8" fill="url(#${id}i)"/>`
    + `<path d="M109 7.6Q111 14 117.4 16Q111 18 109 24.4Q107 18 100.6 16Q107 14 109 7.6Z" fill="url(#${id}s)"/>`;
  return sv;
}
export { badge };

const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
/** 1 on every beat of the music (120 BPM, beats on the half second), falling to 0 within 0.2 s. */
const beatPulse = t => { const q = ((t % 0.5) + 0.5) % 0.5; return q < 0.2 ? 1 - q / 0.2 : 0; };
function lookAt(hx, hy, tx, ty, r = 3.4) {
  const dx = tx - hx, dy = ty - hy, d = Math.hypot(dx, dy) || 1;
  return [(dx / d) * r, (dy / d) * r * 0.75];
}
/** The voice beat's exchange: whose turn it is (0 阿点 speaks, 1 小圆 answers, 2 大聪明 laughs, 3 all three laugh), -1 outside it. */
const voiceTurn = t => (t < T.voiceTurns[0] || t >= B.chat ? -1 : T.voiceTurns.filter(v => t >= v).length - 1);
const speaks = (turn, i) => turn === 3 || turn === i;

/** Registers the room scene. Returns what the layers above need (the page, the anchors). */
export function roomScene(film, L) {
  const out = {};
  film.scene('room', 0, B.poster + 0.6, root => {
    const cam = h('div', { class: 'abs' }, root);
    Object.assign(cam.style, { width: FW + 'px', height: FH + 'px', transformOrigin: '0 0' });
    // ---------------------------------------------------------- the page
    const winHost = h('div', { class: 'abs' }, cam);
    Object.assign(winHost.style, { left: WIN.x + 'px', top: WIN.y + 'px', width: UIW + 'px', height: UIH + 'px', transformOrigin: '0 0' });
    const plate = box(winHost, 30, 34, UIW, UIH, { borderRadius: '30px', background: PINK, opacity: '0.9', mixBlendMode: 'multiply' });
    const pg = makePage(winHost, F, L, { game: gamePic });
    out.page = pg;
    const tapes = [[-40, -26, -8], [UIW - 150, -30, 7], [UIW - 170, UIH - 34, -6]].map(([x, y, r]) => {
      const tp = box(winHost, x, y, 210, 60, { background: YEL, opacity: '0.8', transform: `rotate(${r}deg)`, zIndex: 5, mixBlendMode: 'multiply' });
      return tp;
    });
    // ---------------------------------------------------------- the world in ink: desk, couch, cast
    const wsvg = frameSvg(cam);
    const Pt = painter(wsvg, 'riso', { ...PAINTER, paper: PAPER });
    const deskG = s('g', {}, wsvg);
    // the lamp
    Pt.stroke(deskG, `M175 ${DESK.top}v-150`, 6);
    Pt.shape(deskG, 'path', { d: `M135 ${DESK.top - 150}l40-66 40 66Z` }, YEL, { lineW: 3 });
    const tuanG = s('g', {}, wsvg);
    const tuan = pawn(Pt, tuanG, 'tuan', { k: PK, crown: true, phones: true });
    const lap = device(Pt, wsvg, 'laptop', DESK.x, DESK.top, 330);
    const lapScreen = screenOf(lap.screen, lap.sw, lap.sh, ['game', 'desk', 'mini']);
    Pt.shape(wsvg, 'rect', { x: 110, y: DESK.top - 14, width: 580, height: 28, rx: 9 }, '#F5A66B', { lineW: 3 });
    Pt.stroke(wsvg, `M150 ${DESK.top + 14}v170M650 ${DESK.top + 14}v170`, 7);
    // Piik's icon that pops up on his screen: a halo behind it while it gathers itself, the selection round it after
    // the first click, its name stamped under it (the App's name, as a desktop labels an icon)
    const iconHost = h('div', { class: 'abs' }, cam);
    Object.assign(iconHost.style, { left: f2(ICON_AT[0] - ICON_S / 2) + 'px', top: f2(ICON_AT[1] - ICON_S / 2) + 'px', width: ICON_S + 'px', height: ICON_S + 'px', transformOrigin: '50% 50%' });
    const halo = box(iconHost, -60, -60, ICON_S + 120, ICON_S + 120, { borderRadius: '50%', background: 'radial-gradient(circle, rgba(255,225,77,.95) 0%, rgba(255,225,77,.6) 45%, rgba(255,225,77,0) 70%)' });
    const selBox = box(iconHost, -10, -8, ICON_S + 20, ICON_S + 16, { borderRadius: '30px', background: 'rgba(58,91,214,.25)', border: `3px solid ${BLUE}` });
    // (the badge over its halo and under the selection, crisp; its gold sparkle, the badge's last shape, twinkles on the
    // beats while it is held)
    const icoSvg = badge(iconHost, ICON_S, 'fmBadge1');
    Object.assign(icoSvg.style, { position: 'absolute', left: '0', top: '0' });
    iconHost.appendChild(selBox);
    const icoSpark = icoSvg.lastElementChild;
    const nameEl = box(cam, 0, 0, null, null, { padding: '1px 14px 3px', borderRadius: '12px', font: `900 ${NAME_PX}px/1.1 ${F.brand}`, whiteSpace: 'nowrap', boxShadow: `4px 4px 0 ${MIS}`, transformOrigin: '50% 50%' }, L.app);
    // the couch and the friends
    const couchG = s('g', {}, wsvg);
    couch(Pt, couchG, { ...COUCH, seatY: SEAT_Y, ...COUCH_C });
    const pawnG = s('g', {}, wsvg);
    const pawns = {};
    for (const who of ARRIVE) pawns[who] = pawn(Pt, pawnG, who, { k: PK, phones: who === 'cong' });
    // their own devices on their laps
    const devG = s('g', {}, wsvg);
    const LAPDEV = { dian: ['laptop', 150, 1002], yuan: ['phone', 48, 1000], cong: ['tablet', 150, 1002] };
    const devs = {};
    for (const who of ARRIVE) {
      const [kind, w, y] = LAPDEV[who];
      const g = s('g', {}, devG);
      const d = device(Pt, g, kind, 0, 0, w);
      const kinds = ['mini', 'game', 'video', ...(who === 'dian' ? ['draw', 'cam'] : who === 'yuan' ? ['draw', 'stack'] : ['cam'])];
      devs[who] = { g, d, y, scr: screenOf(d.screen, d.sw, d.sh, kinds, { portrait: kind === 'phone' }) };
      if (who === 'yuan') {
        // she turns her phone on its side to watch a share
        const ga = s('g', {}, devG);
        const da = device(Pt, ga, 'phoneL', 0, 0, 104);
        devs.yuan.alt = { g: ga, scr: screenOf(da.screen, da.sw, da.sh, kinds) };
      }
    }
    // Piika's star: the film's own yellow star (main.js's field), printed off register, bursting behind its pose
    const starG = s('g', {}, wsvg);
    {
      const R = 130, n = 16;
      let d = '';
      for (let i = 0; i < n * 2; i++) { const a = (i / (n * 2)) * TAU, rr = i % 2 ? R * (0.62 + 0.08 * Math.sin(i * 7)) : R; d += `${i ? 'L' : 'M'}${f2(Math.cos(a) * rr)} ${f2(Math.sin(a) * rr)}`; }
      s('path', { d: d + 'Z', fill: MIS, transform: 'translate(9 8)' }, starG);
      s('path', { d: d + 'Z', fill: YEL }, starG);
    }
    // Piika
    const piikaG = s('g', {}, wsvg);
    const pk = piika(Pt, piikaG, { k: 1, body: PAPER });
    // ---------------------------------------------------------- doodles and effects in the world
    const fx = frameSvg(cam, 'pointer-events:none');
    const boil = boilFilter(fx, 'fmBoilR', 6);
    const loops = {
      start: marker(fx, '', { w: 7, filter: boil.url }), create: marker(fx, '', { w: 7, filter: boil.url }),
      share: marker(fx, '', { w: 7, filter: boil.url }),
    };
    const loopAround = (ux, uy, rw, rh) => {
      const [x, y] = ui2w(ux, uy);
      return `M${x - rw} ${y - 4}C${x - rw + 10} ${y - rh * 1.1} ${x + rw + 10} ${y - rh} ${x + rw + 16} ${y + 2}S${x - rw + 30} ${y + rh * 1.1} ${x - rw - 8} ${y + 10}S${x - 40} ${y - rh} ${x + 40} ${y - rh * 0.95}`;
    };
    loops.start.el.setAttribute('d', loopAround(...pg.at('start'), 140, 66));
    loops.create.el.setAttribute('d', loopAround(...pg.at('create'), 230, 70));
    loops.share.el.setAttribute('d', loopAround(...pg.at('share'), 150, 62));
    const tick = marker(fx, (() => { const [x, y] = ui2w(1251, 371); return `M${x - 70} ${y - 70}l18 22 34-48`; })(), { w: 7, col: PINK, filter: boil.url });
    // notes rising from every screen when the picture lands with its sound
    const noteEls = Array.from({ length: 8 }, () => { const g = s('g', {}, fx); s('path', { d: 'M0 0v-30l18-6v28', fill: 'none', stroke: PINK, 'stroke-width': 6, 'stroke-linecap': 'round' }, g); s('ellipse', { cx: -5, cy: 0, rx: 8, ry: 6, fill: PINK }, g); s('ellipse', { cx: 13, cy: -8, rx: 8, ry: 6, fill: PINK }, g); return g; });
    // voice rings
    const rings = ARRIVE.map(() => [0, 1].map(() => s('circle', { r: 50, fill: 'none', stroke: PINK, 'stroke-width': 7 }, fx)));
    // the tomato and its splat
    const tomato = s('g', {}, fx);
    s('circle', { r: 30, fill: '#FF4B3E' }, tomato); s('path', { d: 'M-12 -26l12 8 12-8-6 12h-12Z', fill: '#3CC47C' }, tomato);
    const splat = s('g', {}, fx);
    s('path', { d: 'M-50 -10C-60 -44-20-60 0-48S56-52 54-14 40 40 10 34-44 40-50-10Z', fill: '#FF4B3E', opacity: 0.92 }, splat);
    for (const [x, y, r] of [[-60, 20, 9], [58, 26, 7], [-20, 50, 8], [30, 58, 6], [64, -30, 6]]) s('circle', { cx: x, cy: y, r, fill: '#FF4B3E' }, splat);
    const drips = Array.from({ length: 10 }, () => s('circle', { r: 7, fill: '#FF4B3E' }, fx));
    const dripSpray = spray(41, 10, { x: TUAN_HEAD[0], y: TUAN_HEAD[1], dir: -90, cone: 220, speed: [300, 700], g: 1800, drag: 1.6, life: 0.9 });
    // reactions after the splat: 撒花 and 笑出声 as the product's two emoji
    const party = s('g', {}, fx);
    s('path', { d: 'M-22 26l14-50 34 34Z', fill: YEL, stroke: BLUE, 'stroke-width': 5, 'stroke-linejoin': 'round' }, party);
    for (const [x, y, c] of [[14, -34, PINK], [30, -16, BLUE], [-4, -44, '#3CC47C']]) s('rect', { x, y, width: 10, height: 6, rx: 2, fill: c }, party);
    const laughE = () => { const g = s('g', {}, fx); s('circle', { r: 30, fill: YEL, stroke: BLUE, 'stroke-width': 5 }, g); s('path', { d: 'M-16 -8q6-8 12 0M4 -8q6-8 12 0', fill: 'none', stroke: BLUE, 'stroke-width': 4.5, 'stroke-linecap': 'round' }, g); s('path', { d: 'M-16 4h32q0 18-16 18t-16-18Z', fill: BLUE }, g); return g; };
    const laughs = [laughE(), laughE()];
    // the opening's five things and the copy of his game, over the room's ink
    const fuss = makeFuss(cam, L, { deskY: DESK.top - 14, from: PBLAST });
    // pills, the reaction menu and the raised phone: crisp text, in the world
    const over = h('div', { class: 'abs' }, cam);
    Object.assign(over.style, { width: FW + 'px', height: FH + 'px' });
    // (184 wide, or as wide as longer words need: the headphones, the gap, the words and the sides' 13)
    const pillW = Math.max(184, 30 + 8 + textW(L.ui.joinVoice, `800 30px ${F.ui}`) + 2 * 13);
    const pills = ARRIVE.map(who => {
      const [x] = HEAD(who);
      const el = box(over, x - pillW / 2, 742 - 34, pillW, 64, { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', background: UI.primary, color: '#fff', borderRadius: '999px', font: `800 30px ${F.ui}`, boxShadow: `5px 5px 0 ${MIS}`, transformOrigin: '50% 100%', whiteSpace: 'nowrap' });
      el.appendChild(ic('headphones', { size: 30, color: '#fff', sw: 2.4 }));
      h('span', { text: L.ui.joinVoice }, el);
      return el;
    });
    const menu = box(over, MENU[0], MENU[1], 360, 196, { background: '#fff', border: `4px solid ${UI.ink}`, borderRadius: '22px', boxShadow: `8px 8px 0 ${MIS}`, transformOrigin: '0% 80%' });
    const mh = box(menu, 20, 16, 300, 50, { display: 'flex', alignItems: 'center', gap: '10px', font: `800 28px ${F.ui}`, color: UI.ink });
    mh.appendChild(avatar('tuan', 46, { crown: true }));
    h('span', { text: L.names.tuan }, mh);
    const reactRow = box(menu, 20, 78, 320, 70, { display: 'flex', alignItems: 'center', gap: '14px' });
    const emo = (draw) => { const b = box(reactRow, 0, 0, 64, 64, { position: 'static', borderRadius: '16px', display: 'flex', alignItems: 'center', justifyContent: 'center' }); const sv = s('svg', { width: 52, height: 52, viewBox: '-32 -32 64 64' }, b); draw(sv); return b; };
    emo(sv => { s('path', { d: 'M0 22C-30 2-24-22-8-18-2-16 0-10 0-10S2-16 8-18C24-22 30 2 0 22Z', fill: '#FF5C8A' }, sv); });
    emo(sv => { s('circle', { r: 24, fill: YEL }, sv); s('path', { d: 'M-12-6q5-6 10 0M2-6q5-6 10 0', fill: 'none', stroke: '#5A3A00', 'stroke-width': 3.5, 'stroke-linecap': 'round' }, sv); s('path', { d: 'M-12 4h24q0 14-12 14t-12-14Z', fill: '#5A3A00' }, sv); });
    const tomBtn = emo(sv => { s('circle', { r: 22, fill: '#FF4B3E' }, sv); s('path', { d: 'M-9-20l9 6 9-6-4 9h-10Z', fill: '#3CC47C' }, sv); });
    emo(sv => { s('path', { d: 'M-18 18l10-36 26 26Z', fill: YEL }, sv); s('rect', { x: 8, y: -22, width: 8, height: 5, fill: PINK }, sv); });
    const tomTip = box(menu, 150, 156, null, 40, { padding: '2px 14px', background: UI.ink, color: '#fff', borderRadius: '10px', font: `800 24px ${F.ui}`, whiteSpace: 'nowrap' }, L.ui.tomato);
    const tomRing = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 6 }, fx);
    // 小圆's phone, raised for the phone beat (the App: 开始分享, then 前往 App 确认)
    const rph = phoneDev(over, 200, { bezel: BLUE });
    const PHW = 390, PHH = Math.round(rph.sh / rph.sw * 390);
    const phPage = box(rph.screen, 0, 0, PHW, PHH, { background: UI.paper, transformOrigin: '0 0', transform: `scale(${f2(rph.sw / PHW)})` });
    const phTop = box(phPage, 0, 0, PHW, 74, { display: 'flex', alignItems: 'center', gap: '12px', padding: '0 22px', font: `800 30px ${F.ui}`, color: UI.ink, borderBottom: `2px solid ${UI.line}` });
    phTop.appendChild(ic('couch', { size: 32, color: UI.ink, sw: 2.2 }));
    h('span', { text: L.ui.lounge }, phTop);
    const phTile = s('svg', { width: PHW - 32, height: (PHW - 32) * 9 / 16, viewBox: `0 0 ${PHW - 32} ${(PHW - 32) * 9 / 16}`, style: 'position:absolute;left:16px;top:100px;border-radius:14px;overflow:hidden' }, phPage);
    const phGame = gamePic(phTile, PHW - 32, (PHW - 32) * 9 / 16);
    const phShare = box(phPage, 24, PHH - 128, PHW - 48, 92, { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '14px', background: UI.primary, color: '#fff', borderRadius: '22px', font: `800 34px ${F.ui}`, boxShadow: `0 5px 0 ${UI.primaryD}`, transformOrigin: '50% 50%' });
    phShare.appendChild(ic('cast', { size: 38, color: '#fff', sw: 2.4 }));
    h('span', { text: L.ui.startShare }, phShare);
    const phStackSvg = s('svg', { width: PHW, height: PHH, viewBox: `0 0 ${PHW} ${PHH}`, style: 'position:absolute;left:0;top:0;display:block' }, phPage);
    const phStack = stackPic(phStackSvg, PHW, PHH, T.phoneLand - 2.5);
    const phBadge = box(phPage, 18, 18, null, 50, { display: 'flex', alignItems: 'center', gap: '8px', padding: '0 18px', background: UI.primary, borderRadius: '999px' });
    phBadge.appendChild(ic('cast', { size: 28, color: '#fff', sw: 2.4 }));
    const tapRing = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 7 }, fx);
    // 为所有人暂停: the same pause mark on the shared video and on every friend's screen
    const pauseMark = () => { const g = s('g', {}, fx); for (const x of [-22, 10]) { s('rect', { x: x + 5, y: -36, width: 22, height: 72, rx: 8, fill: MIS }, g); s('rect', { x, y: -40, width: 22, height: 72, rx: 8, fill: PAPER, stroke: BLUE, 'stroke-width': 5 }, g); } return g; };
    const pauses = [pauseMark(), pauseMark(), pauseMark(), pauseMark()];
    // the paper plane and the three home cards: screen space, above the world
    const top = h('div', { class: 'abs' }, root);
    Object.assign(top.style, { width: FW + 'px', height: FH + 'px', pointerEvents: 'none' });
    const cards = ARRIVE.map((who, i) => {
      const el = box(top, 0, 0, CARD.w, CARD.h, { background: PAPER, padding: '7px', boxSizing: 'border-box', borderRadius: '6px', boxShadow: `8px 8px 0 ${MIS}`, transformOrigin: '50% 50%' });
      const sv = s('svg', { width: CARD.w - 14, height: CARD.h - 14, viewBox: '0 -300 440 330', preserveAspectRatio: 'xMidYMid slice', style: 'display:block;border-radius:3px;overflow:hidden' }, el);
      const cp = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
      const hm = home(cp, s('g', {}, sv), who);
      const lit = s('g', {}, hm.dev.screen);
      const mini = MINI(lit, hm.dev.sw, hm.dev.sh);
      // the friend's tap on their own screen when the link lands: the room opens out of it
      const tapC = s('circle', { cx: hm.dev.sx + hm.dev.sw / 2, cy: hm.dev.sy + hm.dev.sh / 2, r: 10, fill: 'none', stroke: PINK, 'stroke-width': 8 }, sv);
      box(el, CARD.w / 2 - 60, -22, 120, 36, { background: YEL, opacity: '0.85', transform: `rotate(${[-4, 3, -2][i]}deg)`, mixBlendMode: 'multiply' });
      return { el, sv, cp, hm, lit, mini, tapC, who };
    });
    const fxTop = frameSvg(top);
    // the blow's flash, over the whole frame
    const whiteFlash = box(top, 0, 0, FW, FH, { background: '#FFFFFF', zIndex: 2 });
    const planes = [0, 1, 2, 3].map(() => {
      const g = s('g', {}, fxTop);
      s('path', { d: 'M-34 6 30-18 4 22Z', fill: MIS, transform: 'translate(5 5)' }, g);
      s('path', { d: 'M-34 6 30-18 4 22Z', fill: PAPER, stroke: BLUE, 'stroke-width': 4, 'stroke-linejoin': 'round' }, g);
      s('path', { d: 'M-34 6 30-18-6 10Z', fill: '#DDE6FF', stroke: BLUE, 'stroke-width': 3, 'stroke-linejoin': 'round' }, g);
      return g;
    });
    const hitBursts = ARRIVE.map((who, i) => ({ sp: spray(80 + i, 10, { dir: -90, cone: 260, speed: [250, 600], g: 900, drag: 2.4, life: 0.6 }), els: Array.from({ length: 10 }, (_, k) => s('path', { d: 'M0-10 3-3 10 0 3 3 0 10-3 3-10 0-3-3Z', fill: SPARKS[k % 3] }, fxTop)) }));
    const landSpray = spray(11, 14, { dir: -90, cone: 170, speed: [600, 1100], g: 1800, drag: 2.6, life: 0.7 });
    const landEls = Array.from({ length: 14 }, (_, k) => s('path', { d: 'M0-12 3-3 12 0 3 3 0 12-3 3-12 0-3-3Z', fill: SPARKS[k % 3] }, fx));
    // the highlight's burst goes on out of his screen: the giant gem's gems spill into the room (the opening, the stop)
    const GEM_W = [lap.sx + BIG_GEM[0] * lap.sw, lap.sy + BIG_GEM[1] * lap.sh];
    const spillSp = spray(61, 16, { x: GEM_W[0], y: GEM_W[1], dir: -95, cone: 210, speed: [500, 1400], g: 2300, drag: 1.1, spin: [-500, 500], size: [0.8, 1.3], life: 1.3 });
    const spillEls = Array.from({ length: 16 }, () => {
      const g = s('g', {}, fx);
      s('path', { d: 'M0-13 11-2 0 13-11-2Z', fill: PINK, stroke: BLUE, 'stroke-width': 3.5, 'stroke-linejoin': 'round' }, g);
      s('path', { d: 'M0-13-4.5-2h9Z', fill: '#FFFFFF', opacity: 0.85 }, g);
      return g;
    });
    // Piik's arrival: the ring where the icon pops up, the sparks it gathers before the second click, the confetti and
    // stars of the blow
    const iconRing = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 8 }, fx);
    const gather = Array.from({ length: 8 }, (_, k) => s('path', { d: 'M0-12 3-3 12 0 3 3 0 12-3 3-12 0-3-3Z', fill: SPARKS[k % 3] }, fx));
    const blowSp = spray(73, 34, { x: PBLAST[0], y: PBLAST[1], dir: -60, cone: 300, speed: [900, 2100], g: 1700, drag: 1.9, life: 1.4, size: [0.9, 1.5] });
    const CONF = ['#FF5A5F', '#FFD23F', '#4D7CFE', '#3CC47C', '#FF8A3D', '#B57CEB'];
    const blowEls = Array.from({ length: 34 }, (_, k) => (k % 3
      ? s('rect', { x: -10, y: -6, width: 20, height: 12, rx: 3, fill: CONF[k % 6] }, fx)
      : s('path', { d: 'M0-14 4-4 14 0 4 4 0 14-4 4-14 0-4-4Z', fill: YEL, stroke: BLUE, 'stroke-width': 3, 'stroke-linejoin': 'round' }, fx)));
    // sparkles round a head (sparkle eyes, a bonk): small stars that pop in a ring and go
    const twinkleEls = Array.from({ length: 9 }, () => s('path', { d: 'M0-15 4-4 15 0 4 4 0 15-4 4-15 0-4-4Z', fill: YEL, stroke: BLUE, 'stroke-width': 3, 'stroke-linejoin': 'round' }, fx));
    // 阿团's voice ring once his headphones are on
    const tuanRings = [0, 1].map(() => s('circle', { r: 50, fill: 'none', stroke: PINK, 'stroke-width': 7 }, fx));

    // ---------------------------------------------------------- acting
    const quiet = t => (t >= T.pause && t < T.seek ? T.pause : t); // the pause for everyone freezes the room too
    function actTuan(t) {
      const breath = 1 + 0.014 * Math.sin(TAU * t / 2.1);
      // (no headphones until they drop onto him on the voice beat)
      const p = { x: TUAN[0], y: TUAN[1], s: 1, sy: breath, lean: 0, eyes: 'dot', look: [0, 3], mouth: 'smile', mo: 0.5, crownY: 0, crownR: 0, phones: t >= B.voice - PHONES_DROP, phonesY: 0, hx: 0, hy: 0, hands: null };
      const leap = (coins, landT, len, end) => {
        // leaning in over the chain (a twitch with each gem), then on the smash up out of the chair and a little back,
        // hands up, sparkle eyes, the crown spinning in the air; down, and (when there is time) up again for joy; all
        // of it done by `end`
        if (t < landT) {
          const tw = coins.reduce((m, c) => Math.max(m, bump(t, c, 0.1)), 0);
          p.lean = 0; p.hy = 8 - 4 * tw; p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.45 + 0.3 * tw; p.look = [0, 3.4]; p.sy *= 0.97;
          return;
        }
        const cl = Math.min(len + 0.16, end - landT - 0.06), again = landT + 0.72 + 0.26 < end;
        const yj = bump(t, landT + 0.02, len), y2 = again ? bump(t, landT + 0.72, 0.26) : 0;
        p.y -= 95 * yj + 34 * y2; p.x -= 30 * yj; p.sy = 1 + 0.16 * yj + 0.1 * y2; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.look = [0, -1.5];
        p.crownY = -30 * bump(t, landT + 0.02, cl); p.crownR = 360 * E.out2(prog(landT + 0.02, landT + 0.02 + cl, t));
        if (yj > 0.15) p.hands = { L: [-38, -132], R: [38, -132] };
        p.sy *= landSq(t, landT + 0.02 + len, 0.22, 0.3, 3.4) * (again ? landSq(t, landT + 0.98, 0.15, 0.3, 3.4) : 1);
      };
      if (t < T.turn) leap(T.coins, T.land, 0.56, T.turn);
      else if (t < B.arrive) {
        p.look = [3.4, 0.6]; p.eyes = 'dot'; p.mouth = 'flat';
        const droop = E.out3(prog(T.turn + 0.25, T.turn + 0.45, t));
        p.crownR = -22 * droop; p.crownY = 6 * droop;
        const ci = T.cards.filter(c => t >= c).length;
        if (ci) { const [cx, cy] = [SEAT[ARRIVE[ci - 1]], CARD.y]; p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], cx, cy); }
        // he sends them his game; each of the five things stops it (fuss.js), and he takes each one
        const fz = fussTuan(t, DESK.top - 14);
        if (fz) { p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], ...fz.at); p.eyes = fz.eyes; p.mouth = fz.mouth; p.mo = fz.mo; p.lean = fz.lean; p.hy = fz.hy; }
        if (t >= T.tangle) { p.mouth = 'wavy'; p.eyes = 'dot'; }
        if (t >= T.slump) {
          const sl = E.out3(prog(T.slump, T.slump + 0.3, t)) * (1 - E.out3(prog(T.iconPop, T.iconPop + 0.2, t)));
          p.sy *= 1 - 0.16 * sl; p.lean = -7 * sl; p.crownY = 6 + 30 * sl; p.crownR = -22 + 14 * sl; p.eyes = sl > 0.5 ? 'closed' : 'dot'; p.mouth = 'flat';
          if (t >= T.iconPop) { p.eyes = 'wide'; p.mouth = 'o'; p.look = [0, 3.4]; p.crownR = -22 * (1 - E.out3(prog(T.iconPop, T.iconPop + 0.3, t))); p.crownY = 6 * (1 - prog(T.iconPop, T.iconPop + 0.3, t)); }
          // its name: hope, a little hop, two bounces of joy on the eighths while it is held (with the sparkle's last
          // two twinkles); then in awe while it gathers itself for the second click
          if (t >= T.iconName) { p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 0.8; p.y -= 26 * bump(t, T.iconName, 0.3) + 12 * (bump(t, T.clickA - 0.5, 0.25) + bump(t, T.clickA - 0.25, 0.25)); }
          if (t >= T.clickA) { p.hy = 4 * Math.max(0, ring(t, T.clickA, 1, 0.4, 4)); }
          if (t >= T.clickA + 0.1 && t < T.piikaOut) { p.mouth = 'o'; p.mo = 0.8; p.lean = -4 * prog(T.clickA + 0.1, T.clickB, t); }
          // Piika jumps out at him: he starts back; once it stands in front of his screen, starry-eyed down at it
          if (t >= T.piikaOut) {
            p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], ...PBLAST); p.lean = -9 * (1 - E.out3(prog(P_LAND, P_LAND + 0.3, t)));
            p.y -= 22 * bump(t, T.piikaOut, 0.3) + 10 * bump(t, T.piikaOut + 0.5, 0.25);
            p.eyes = t < P_LAND ? 'wide' : 'spark'; p.mouth = t < P_LAND ? 'o' : 'grin'; p.mo = 1;
          }
        }
      } else if (t < B.delay) {
        const yj = bump(t, B.arrive, 0.45);
        if (yj > 0) { p.y -= 70 * yj; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.crownY = -30 * yj; }
        else {
          p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.6;
          let tgt = ui2w(UIW / 2, UIH / 2);
          if (t >= T.plane && t < T.planeHit[2]) tgt = [1300, 500];
          else if (t >= T.planeHit[2] && t < T.seat[0]) tgt = [SEAT.yuan, CARD.y];
          else if (t >= T.seat[0] && t < T.wave) tgt = [SEAT[ARRIVE[Math.min(2, T.seat.filter(x => t >= x).length - 1)]] || SEAT.dian, 860];
          p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], tgt[0], tgt[1]);
          if (t < T.room) { p.eyes = 'dot'; p.mouth = 'o'; p.mo = 0.3; }
          const wv = bump(t, T.wave, 0.36) + bump(t, T.shareLand, 0.45) * 1.4;
          if (wv > 0) { p.y -= 50 * wv; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; }
        }
        p.sy *= landSq(t, B.arrive + 0.45, 0.18, 0.3, 3.4);
      } else if (t < B.stop) {
        // playing his game; glances and laughs with the room
        p.look = [0, 3.2]; p.eyes = 'dot'; p.mouth = 'smile';
        const cheer = bump(t, T.back, 0.4);
        if (cheer > 0) { p.y -= 60 * cheer; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; }
        if ((t > T.drawShare && t < T.drawShare + 0.6) || (t > T.phoneLand && t < T.phoneLand + 0.8)) { p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], 1300, 300); p.eyes = 'wide'; p.mouth = 'o'; }
        if (t > T.dianWatch && t < T.dianWatch + 0.8) { p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.8; }
        // the voice beat: his headphones drop onto his head on the beat (bonk), he squints, then lights up and hops
        if (t >= B.voice - PHONES_DROP && t < B.voice + 0.9) {
          if (t < B.voice) { const q = (t - (B.voice - PHONES_DROP)) / PHONES_DROP; p.phonesY = 380 * (1 - E.in2(q)); p.phonesR = -30 * (1 - q); }
          else {
            const k = ring(t, B.voice, 1, 0.28, 4), bonk = t < B.voice + 0.2;
            p.phonesY = -7 * k; p.phonesR = 12 * ring(t, B.voice, 1, 0.25, 3);
            p.sy *= 1 - 0.18 * Math.max(0, k); p.hy = 6 * Math.max(0, k);
            p.eyes = bonk ? 'squeeze' : 'spark'; p.mouth = bonk ? 'wavy' : 'grin'; p.mo = 1; p.look = [0, -2];
            p.y -= 34 * bump(t, B.voice + 0.25, 0.3);
          }
        }
        if (t > T.voiceTalk && t < B.chat) { p.mouth = Math.sin(t * 22) > 0 ? 'grin' : 'smile'; p.mo = 0.6; p.look = [3.4, 0.5]; }
        if (t > T.glance && t < T.glance + 0.5) { p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], 1700, 380); p.eyes = 'happy'; p.mouth = 'grin'; }
        if (t >= T.video - 0.2 && t < B.help) {
          p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], ...ui2w(...pg.at('dian', t)));
          p.mouth = t < T.pause ? 'grin' : t < T.play ? 'o' : 'grin'; p.mo = 0.7; p.eyes = t < T.play ? 'dot' : 'happy';
          const lg = t >= T.play ? bump(t, T.play, 0.3) + bump(t, T.play + 0.3, 0.3) : 0;
          p.y -= 18 * lg;
        }
        if (t >= B.tomato && t < B.popout) {
          p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], TUAN_HEAD[0] + 120, TUAN_HEAD[1] - 200); p.eyes = 'happy'; p.mouth = 'grin'; p.tilt = -8;
          if (t >= T.splat) {
            p.sy *= 1 - ring(t, T.splat, 0.22, 0.3, 3.4); p.eyes = 'squeeze'; p.mouth = 'wavy'; p.tilt = 0; p.crownR = 24 * E.out3(prog(T.splat, T.splat + 0.2, t)); p.crownY = 4;
            if (t >= T.reacts) { p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.9; p.y -= 14 * (bump(t, T.reacts, 0.3) + bump(t, T.reacts + 0.3, 0.3)); }
          }
        }
      } else {
        // the stop: the same move again, then he turns to a full couch
        if (t < T.stopTurn) leap(T.stopCoins.filter(c => c < T.stopLand), T.stopLand, 0.46, T.stopTurn);
        else {
          p.look = lookAt(TUAN_HEAD[0], TUAN_HEAD[1], SEAT.yuan, 850); p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.5;
          if (t >= T.watching) { p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 1; p.y -= 30 * bump(t, T.watching + 0.1, 0.4); }
        }
      }
      p.blink = blinkAt(t, [3.2, B.arrive + 1.7, B.link + 1.9, B.seat + 2.3, B.anyone + 1.1, B.voice + 1.0, B.sync + 0.6, B.party + 2.2, B.tomato + 1.6]);
      return p;
    }
    function actFriend(who, t) {
      const i = ARRIVE.indexOf(who), sx = SEAT[who], tIn = T.seat[i];
      const [hx, hy] = HEAD(who);
      const breath = 1 + 0.014 * Math.sin(TAU * (t / 2.1 + i * 0.27));
      const p = { x: sx, y: SEAT_Y, s: 1, sy: breath, lean: 0, tilt: 0, eyes: 'dot', look: [0, -1], mouth: 'smile', mo: 0.5, hands: null, hx: 0, hy: 0, show: true, phonesY: 0 };
      if (t < tIn - 0.44) return { show: false };
      if (t < tIn) {
        // pulled out of the card, down onto the seat
        const [x, y, vy] = hop(t, tIn - 0.44, tIn, [sx, CARD.y + 40], [sx, SEAT_Y], 120);
        return { ...p, x, y, s: lerp(0.5, 1, E.out3(prog(tIn - 0.44, tIn - 0.2, t))), sy: 1 + clamp(Math.abs(vy) / 2600, 0, 0.25), eyes: 'wide', mouth: 'o', mo: 0.8 };
      }
      p.sy *= landSq(t, tIn, 0.26, 0.3, 3.4);
      if (t - tIn < 0.5) { p.eyes = t - tIn < 0.25 ? 'squeeze' : 'happy'; p.mouth = 'grin'; p.mo = 0.7; }
      let tgt = [TUAN_HEAD[0], TUAN_HEAD[1]];
      if (t >= T.wave) tgt = ui2w(UIW / 2, UIH / 2);
      if (t >= T.shareClick && t < T.shareLand) tgt = ui2w(...pg.at('share'));
      if (t >= T.shareLand && t < B.delay) tgt = [sx, 1060];
      if (t >= T.back && t < T.drawShare) tgt = [sx, 300];
      if (t >= T.drawShare && t < T.yuanWatch - 0.1) tgt = who === 'yuan' ? ui2w(...pg.at('dian', t)) : [sx, 1060];
      if (t >= T.yuanWatch - 0.1 && t < B.phone) tgt = [sx, 500];
      if (t >= B.phone && t < T.phoneWow) tgt = who === 'yuan' ? [sx, 500] : [SEAT.yuan, 600];
      if (t >= T.phoneWow && t < B.voice) tgt = ui2w(...pg.at('phone', t));
      if (t >= B.voice && t < B.chat) tgt = [SEAT[ARRIVE[(i + 1) % 3]], 850];
      if (t >= B.chat && t < B.sync) tgt = [1700, 380];
      if (t >= B.sync && t < B.help) { const [ux, uy] = pg.at('dian', t); tgt = ui2w(ux, uy); }
      if (t >= B.party && t < B.tomato) { const [ux, uy] = pg.at('game', t); tgt = ui2w(ux, uy); }
      if (t >= B.tomato) tgt = [TUAN_HEAD[0], TUAN_HEAD[1]];
      p.look = lookAt(hx, hy, tgt[0], tgt[1]);
      // the welcome, the arrival of the picture, the cheer when the homes give way to the room
      const wv = bump(t, T.wave + i * 0.05, 0.36) + 1.3 * bump(t, T.shareLand + [0, 0.035, 0.06][i], 0.5) + 1.2 * bump(t, T.back + i * 0.04, 0.4);
      if (wv > 0) { p.y -= 60 * wv; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.phonesY = 10 * wv; }
      // beat 8: each shows a different picture on their own screen
      if (who === 'dian' && t >= T.dianWatch && t < B.phone) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1; p.y -= 10 * Math.abs(Math.sin((t - T.dianWatch) * 12)); }
      if (who === 'cong' && t >= T.camShare && t < T.camShare + 0.6) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1; }
      if (t >= T.threeLit && t < B.phone) { p.eyes = 'happy'; p.mouth = 'grin'; }
      // beat 9: the phone shares; the others lean in
      if (t >= T.phoneWow && t < B.voice) { const w2 = E.out3(prog(T.phoneWow, T.phoneWow + 0.2, t)); p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.9; p.lean = (sx < 1300 ? 6 : -6) * w2; p.y -= 16 * bump(t, T.phoneWow, 0.3); }
      // beat 10: joining voice, then the exchange: the speaker talks to the next, the others turn to whoever has the ring
      if (t >= T.voiceJoin[i] && t < B.chat) {
        const jj = bump(t, T.voiceJoin[i], 0.3); p.y -= 26 * jj; p.eyes = jj > 0 ? 'happy' : 'dot';
        const turn = voiceTurn(t);
        if (turn >= 0) {
          const u = t - T.voiceTurns[turn];
          if (turn === 3) { p.look = [0, -2.6]; }
          else p.look = lookAt(hx, hy, ...HEAD(ARRIVE[speaks(turn, i) ? [1, 0, 1][i] : turn]));
          if (speaks(turn, i) && (turn === 2 || turn === 3)) {
            p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1;
            p.y -= 16 * Math.abs(Math.sin(u * 13 + i)); p.lean = 7 * Math.sin(u * 17 + i * 2);
          } else if (speaks(turn, i)) {
            p.eyes = 'happy'; p.mouth = Math.sin(u * 26) > 0 ? 'grin' : 'o'; p.mo = 0.75;
            p.y -= 9 * Math.abs(Math.sin(u * 13)); p.lean = (i === 0 ? 5 : -5) * E.out3(clamp(u / 0.12));
          } else { p.eyes = turn === 2 ? 'happy' : 'dot'; p.mouth = turn === 2 ? 'grin' : 'smile'; p.mo = 0.5; }
        }
      }
      // beat 11: chat
      if (t >= B.chat && t < B.sync) { const at = [T.imgDrop, T.msgSend, T.fileDrop][i]; const c2 = bump(t, at, 0.3); p.y -= 20 * c2; if (c2 > 0) { p.eyes = 'happy'; p.mouth = 'grin'; } }
      // beat 12: the cat; frozen mid-laugh by the pause; laughing out loud when it plays on
      if (t >= T.video && t < B.help) {
        p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.5 + 0.4 * Math.abs(Math.sin(t * 9 + i));
        if (t >= T.seek && t < T.play) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.6; }
        if (t >= T.play) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1; p.y -= 24 * (bump(t, T.play + i * 0.05, 0.28) + bump(t, T.play + 0.3 + i * 0.05, 0.28)); p.lean = [6, -4, -6][i] * Math.sin((t - T.play) * 14); }
      }
      // beat 16: the tomato
      if (t >= B.tomato && t < B.popout) {
        p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.6;
        if (who === 'cong') { const th = bump(t, T.tomatoPick - 0.1, 0.35); p.lean = -12 * th + 8 * bump(t, T.tomatoPick + 0.2, 0.3); }
        if (t >= T.splat) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1; p.y -= 20 * (bump(t, T.splat + i * 0.05, 0.3) + bump(t, T.reacts + i * 0.06, 0.3)); }
      }
      // the stop: already watching him, then the shout
      if (t >= B.stop) {
        p.look = lookAt(hx, hy, TUAN_HEAD[0], TUAN_HEAD[1]); p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.8;
        if (t >= T.watching) { p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 1; p.y -= 34 * bump(t, T.watching + i * 0.03, 0.4); }
      }
      // yuan holds her phone
      if (who === 'yuan') p.hands = { L: [-26, -34], R: [26, -34] };
      p.blink = blinkAt(t, [B.seat + 2.1, B.anyone + 0.9, B.voice + 0.6, B.sync + 0.2, B.party + 1.8, B.tomato + 1.3].map(b => b + i * 0.13 + (i === 2 ? 0.4 : 0)));
      return p;
    }
    /**
     * Piika acts every beat it is in, never standing blank: out of the icon in a burst,
     * wide-eyed with its sparks out; a wink once it has landed; it looks at whatever matters, bobs and nods its antenna
     * with the music, hops with joy on the big landings, gasps at the surprises and laughs with the room; it blinks.
     */
    const PIIKA_BLINKS = [...[1.7, 2.7, 4.9, 7.2, 8.8, 10.7, 13.3, 15.3, 18.1, 19.6, 20.6, 22.9, 25.2, 27.3, 28.4].map(b => B.arrive + b), B.chat + 1.1, B.chat + 2.6,
      B.sync + 0.6, B.help + 1.7, B.danmaku + 1.3, B.tomato + 1.6, T.watching + 0.6];
    /** Piika's eyes towards a world point, from where it sits (s its scale). */
    const pLook = (x, y, px, py, sc) => { const dx = x - px, dy = y - (py - 120 * sc), d = Math.hypot(dx, dy) || 1; return [(dx / d) * 16, (dy / d) * 12]; };
    function actPiika(t) {
      const p = { x: PARM[0], y: PARM[1], s: PARM_K, sy: 1, lean: 0, eyes: 'dot', look: [12, -10], mouth: 'smile', mo: 1, antenna: 0, spark: 0, hands: null };
      if (t < T.piikaOut) return { show: false };
      // out of the bursting icon it jumps at us, growing, stretched, its sparks out and the antenna whipping, onto the
      // desk in front of his screen
      if (t < P_LAND) {
        const q = prog(T.piikaOut, P_LAND, t), [x, y] = hop(t, T.piikaOut, P_LAND, [ICON_AT[0], ICON_AT[1] + 30], PPOSE, 70);
        return { ...p, x, y, s: lerp(0.15, PPOSE_K * 1.06, E.out3(q)), sy: lerp(1.35, 1.1, q), eyes: 'wide', mouth: 'grin', spark: 1, antenna: 24 * Math.sin(t * 60) * (1 - q), r: 10 * Math.sin(Math.PI * q) };
      }
      if (t < T.blast) {
        // the hero's landing: down in a crouch, up proud and looking at us; the antenna's wiggle, the mark's wink and its
        // two gold sparks popping out (site/assets/brand-motion.css); a wind-up for the blast
        const u = t - P_LAND, w = t - P_WINK, wind = E.in2(prog(T.blast - 0.14, T.blast, t));
        p.x = PPOSE[0]; p.y = PPOSE[1]; p.s = PPOSE_K * lerp(1.06, 1, E.out3(clamp(u / 0.2)));
        p.sy = (u < 0.1 ? 0.7 : 1 - 0.3 * (1 - spring(u - 0.1, 0.35, 3.5))) * (1 - 0.14 * wind);
        p.lean = -10 * wind; p.mouth = 'grin'; p.look = [0, 3];
        p.antenna = ring(t, P_LAND, 18, 0.25, 3) + ring(t, P_WINK - 0.22, 11, 0.3, 5) - 14 * wind;
        p.eyes = u < 0.12 ? 'squeeze' : w < 0 ? 'dot' : t < T.blast - 0.1 ? 'wink' : 'squeeze';
        p.spark = w < 0 ? 0 : w < 0.1 ? 1.15 * E.out2(w / 0.1) : 1.15 * (1 - E.in2(clamp((w - 0.1) / 0.3)));
        return p;
      }
      if (t < P_HOP) {
        // the blast: up tall as the wave goes out of it; then a look up at the launcher coming out of his laptop
        const u = t - T.blast;
        p.x = PPOSE[0]; p.y = PPOSE[1]; p.s = PPOSE_K; p.sy = 1 + ring(t, T.blast, 0.22, 0.3, 3.4) - 0.04 * beatPulse(t);
        p.lean = ring(t, T.blast, 9, 0.3, 3); p.antenna = ring(t, T.blast, -22, 0.25, 4) + ring(t, T.launcher, 10, 0.3, 3);
        p.mouth = 'grin';
        if (u < 0.15) { p.eyes = 'squeeze'; p.spark = 1 - u / 0.15; }
        else if (u < 0.45) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.7; p.look = [10, -16]; }
        else { p.eyes = 'happy'; p.look = [14, -14]; }
        return p;
      }
      const land = P_HOP + P_HOP_LEN; // on to its place on the desk, beside his laptop
      if (t < land) {
        const [x, y] = hop(t, P_HOP, land, PPOSE, PDESK, 50);
        return { ...p, x, y, s: lerp(PPOSE_K, PDESK_K, prog(P_HOP, land, t)), sy: 1.12, lean: 10, eyes: 'happy', mouth: 'grin', antenna: -10 };
      }
      const hop0 = T.piikaArm - 0.45; // it hops from the desk to the couch arm as the camera opens on the room
      if (t < hop0) {
        // landed: pleased with itself, happy, nodding with the music
        p.x = PDESK[0]; p.y = PDESK[1]; p.s = PDESK_K;
        p.sy = landSq(t, land, 0.3, 0.3, 3.4) * (1 - 0.1 * (pressK(t, T.startClick) + pressK(t, T.createClick))) * (1 - 0.04 * beatPulse(t));
        p.antenna = ring(t, land, 18, 0.25, 3) + ring(t, T.startClick, 10, 0.3, 3) + ring(t, T.createClick, 10, 0.3, 3) + ring(t, T.room, 12, 0.3, 3) + 6 * beatPulse(t);
        p.mouth = 'grin'; p.look = [14, -14];
        p.eyes = t < land + 0.2 ? 'squeeze' : 'happy';
        p.blink = blinkAt(t, PIIKA_BLINKS);
        return p;
      }
      if (t < T.piikaArm) {
        const [x, y] = hop(t, hop0, T.piikaArm, PDESK, PARM, 170);
        return { ...p, x, y, s: lerp(PDESK_K, PARM_K, prog(hop0, T.piikaArm, t)), sy: 1.12, lean: 10, eyes: 'happy', mouth: 'grin', antenna: -10 };
      }
      const [px, py] = t >= B.stop ? [SEAT.tuan, SEAT_Y] : PARM, sc = t >= B.stop ? PARM_K * 1.1 : PARM_K;
      const look = (x, y) => pLook(x, y, px, py, sc);
      if (t >= B.stop) {
        // the stop: on the couch, watching him; it lights up when he turns, and winks
        p.x = px; p.y = py; p.s = sc; p.look = look(...TUAN_HEAD); p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.7;
        if (t >= T.stopLand) { p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 1; p.antenna = ring(t, T.stopLand, 14, 0.3, 3); }
        if (t >= T.watching) { p.y -= 30 * bump(t, T.watching, 0.4); p.eyes = t >= T.watching + 0.45 && t < T.watching + 0.75 ? 'wink' : 'happy'; p.spark = bump(t, T.watching, 0.5); }
        p.blink = blinkAt(t, PIIKA_BLINKS);
        return p;
      }
      // on the couch's arm: a beat bob and an antenna nod once the music is in, an easy sway of the antenna between
      const bp = beatPulse(t);
      p.sy = landSq(t, T.piikaArm, 0.24, 0.3, 3.4) * (1 - 0.035 * bp);
      p.antenna = ring(t, T.piikaArm, 16, 0.3, 3) + 6 * bp + 3 * Math.sin(t * 2.3);
      if (t < T.piikaArm + 0.35) { p.eyes = 'squeeze'; p.mouth = 'grin'; }
      // what it looks at
      let tgt = ui2w(UIW / 2, UIH / 2);
      if (t >= T.linkClick - 0.2 && t < T.plane) tgt = ui2w(...pg.at(t < T.copyClick - 0.1 ? 'link' : 'copy'));
      else if (t >= T.plane && t < T.planeHit[2]) tgt = [lerp(1300, SEAT.cong, prog(T.plane + 0.25, T.planeHit[2], t)), lerp(400, CARD.y, prog(T.plane + 0.25, T.planeHit[2], t))];
      else if (t >= T.planeHit[2] && t < T.wave) tgt = [SEAT[ARRIVE[clamp(T.seat.filter(x => t >= x - 0.3).length - 1, 0, 2)]], 880];
      else if (t >= T.shareClick - 0.2 && t < T.shareLand) tgt = ui2w(...pg.at('share'));
      else if (t >= T.shareLand && t < B.delay) tgt = [SEAT.yuan, 900];
      else if (t >= T.back && t < B.phone) tgt = [SEAT[ARRIVE[Math.floor((t - T.back) / 1.2) % 3]], 880];
      else if (t >= B.phone && t < B.voice - 0.1) tgt = [SEAT.yuan, 700];
      else if (t >= B.voice - 0.1 && t < T.voiceJoin[0] - 0.1) tgt = TUAN_HEAD;
      else if (t >= T.voiceJoin[0] - 0.1 && t < T.voiceTurns[0]) tgt = HEAD(ARRIVE[clamp(T.voiceJoin.filter(x => t >= x - 0.1).length - 1, 0, 2)]);
      else if (t >= T.voiceTurns[0] && t < B.chat) tgt = HEAD(ARRIVE[Math.min(2, voiceTurn(t))]);
      else if (t >= B.sync && t < B.help) tgt = ui2w(...pg.at('dian', t));
      else if (t >= B.tomato && t < T.splat) tgt = t < T.tomatoPick + 0.1 ? HEAD('cong') : TUAN_HEAD;
      else if (t >= T.splat && t < B.popout) tgt = TUAN_HEAD;
      p.look = look(...tgt);
      // the big landings: a hop of joy; the gold sparks on the best of them
      const hops = [T.wave, T.shareLand, T.back, T.phoneWow, T.play, T.splat];
      for (const hb of hops) {
        const b2 = bump(t, hb, 0.34);
        if (b2 > 0) { p.y -= 40 * b2; p.eyes = hb === T.wave ? 'wink' : hb === T.shareLand || hb === T.phoneWow ? 'wide' : 'happy'; p.mouth = 'grin'; p.antenna = ring(t, hb, 14, 0.3, 3); p.spark = hb === T.shareLand || hb === T.phoneWow || hb === T.play ? b2 : 0; }
      }
      // each card lit by the link: a little hop for each; each friend landing on the couch: a happy squint
      for (const tl of T.pageLit) { const b2 = bump(t, tl, 0.22); if (b2 > 0) { p.y -= 16 * b2; p.eyes = 'happy'; p.mouth = 'grin'; } }
      for (const ts of T.seat) if (t >= ts && t < ts + 0.3) { p.eyes = 'happy'; p.mouth = 'grin'; p.sy *= landSq(t, ts, 0.1, 0.3, 3.4); }
      // surprises: the plane, the picker, the phone's share landing
      if (t >= T.plane && t < T.plane + 0.4) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.7; }
      if (t >= T.picker && t < T.shareLand) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.6; p.lean = 5 * Math.sin((t - T.picker) * 5); }
      if (t >= T.phoneLand && t < T.phoneWow) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.8; }
      if (t >= T.threeLit && t < T.threeLit + 0.6) { p.eyes = 'happy'; p.mouth = 'grin'; p.spark = bump(t, T.threeLit, 0.6); }
      if (t >= T.dianWatch && t < T.dianWatch + 0.5) { p.eyes = 'squeeze'; p.mouth = 'grin'; }
      // the voice beat: it laughs at 阿团's headphones landing on him, nods at each friend joining, laughs with the room
      if (t >= B.voice && t < B.voice + 0.5) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.lean = 5 * Math.sin((t - B.voice) * 40) * (1 - (t - B.voice) / 0.5); p.y -= 10 * Math.abs(Math.sin((t - B.voice) * 18)); }
      for (const tj of T.voiceJoin) p.antenna += ring(t, tj + 0.1, 10, 0.3, 3);
      if (voiceTurn(t) >= 2) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.y -= 12 * Math.abs(Math.sin((t - T.voiceTurns[2]) * 13)); }
      // watching together: happy, frozen open-mouthed by the pause, laughing when it plays on
      if (t >= T.video && t < B.help) { p.eyes = t < T.pause ? 'happy' : t < T.play ? 'wide' : 'squeeze'; p.mouth = t < T.pause ? 'grin' : t < T.play ? 'o' : 'grin'; p.look = [12, -14]; }
      // the tomato: a gasp as it flies, a laugh at the splat
      if (t >= T.tomatoPick && t < T.splat) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.9; }
      if (t >= T.splat && t < B.popout) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.lean = 6 * Math.sin((t - T.splat) * 16) * Math.exp(-(t - T.splat) * 1.5); }
      p.blink = blinkAt(t, PIIKA_BLINKS);
      return p;
    }

    // ---------------------------------------------------------- per frame
    return (lt, tq) => {
      const t = quiet(tq);
      const c = camAt(t);
      cam.style.transform = `translate(${f2(FW / 2 - c.fx * c.z)}px,${f2(FH / 2 - c.fy * c.z)}px) scale(${c.z.toFixed(4)})`;
      const shk = shakes(t, [[T.land, 0.45, 24, 2], ...T.stamps.map((ts, i) => [ts, 0.22, 7 + i, 20 + i]), [T.iconPop, 0.25, 9, 31], [T.blast, 0.32, 20, 26],
        [T.room, 0.35, 12, 3], [T.shareLand, 0.4, 14, 5], [B.voice, 0.2, 5, 33], [T.splat, 0.3, 10, 7], [T.stopLand, 0.35, 16, 9]]);
      cam.style.translate = `${f2(shk.x)}px ${f2(shk.y)}px`;
      // --- the page: out of the laptop (T.launcher), the room slapped on (T.room)
      const pageOn = t >= T.launcher;
      winHost.style.display = pageOn ? '' : 'none';
      if (pageOn) {
        const ok = spring(t - T.launcher, 0.55, 2.8);
        const [sx0, sy0] = [DESK.x, DESK.top - 110];
        const wcx = WIN.x + (UIW * WIN.s) / 2, wcy = WIN.y + (UIH * WIN.s) / 2;
        const slap = t >= T.room ? 1 + 0.05 * (1 - E.out3(clamp((t - T.room) / (1 / 6)))) : 1;
        const ws = WIN.s * lerp(0.12, 1, ok) * slap;
        const wx = lerp(sx0, wcx, Math.min(1.08, ok)) - (UIW * ws) / 2, wy = lerp(sy0, wcy, Math.min(1.08, ok)) - (UIH * ws) / 2;
        winHost.style.transform = `translate(${f2(wx - WIN.x)}px,${f2(wy - WIN.y - pageLift(t))}px) scale(${ws.toFixed(4)}) rotate(${WIN.rot}deg)`;
        tapes.forEach(tp => { tp.style.display = t >= T.room ? '' : 'none'; });
        plate.style.display = t >= T.room - 0.5 ? '' : 'none';
        pg.set(t);
      }
      // --- 阿团 and his laptop
      tuan.set(actTuan(t));
      const scrName = screenAt('tuan', t);
      lapScreen.show(scrName, t);
      // Piik's icon pops up in place on his screen in its light (the ring round it), its name is stamped under it, it is
      // held big with its glow and its gold sparkle alive, the first click selects it, it gathers itself (sparks drawn
      // in, a tremble, a wind-up), and on the second click it bursts (a ring, its sparks thrown out) and Piika jumps out
      // of it; Piika's blast throws confetti and stars, the frame flashes and the wave (fuss.js) goes out
      const icOn = t >= T.iconPop && t < T.clickB + 0.08;
      iconHost.style.display = icOn ? '' : 'none';
      const charge = E.in2(prog(T.clickA + 0.05, T.clickB, t));
      if (icOn) {
        // the pop: from nothing to its size in a tenth of a second, a small overshoot, settled within a third
        const grow = spring(t - T.iconPop, 0.55, 4);
        const sq = 1 - 0.12 * E.in2(prog(T.clickB - 0.12, T.clickB, t));
        const press2 = 1 - 0.14 * Math.max(pressK(t, T.clickA), pressK(t, T.clickB));
        const gone = t >= T.clickB ? 1 + 0.9 * prog(T.clickB, T.clickB + 0.08, t) : 1;
        const shiver = t < T.clickB ? 3 * charge * Math.sin(t * 75) : 0;
        const k = grow * press2 * gone;
        iconHost.style.transform = `rotate(${f2(shiver)}deg) scale(${f2(k / Math.sqrt(sq))},${f2(k * sq)})`;
        iconHost.style.opacity = f2(1 - prog(T.clickB, T.clickB + 0.08, t));
        selBox.style.display = t >= T.clickA && t < T.clickB ? '' : 'none';
      }
      const nmOn = t >= T.iconName && t < T.clickB + 0.08;
      nameEl.style.display = nmOn ? '' : 'none';
      if (nmOn) {
        const sel = t >= T.clickA;
        nameEl.style.background = sel ? BLUE : PAPER; nameEl.style.color = sel ? PAPER : BLUE;
        nameEl.style.left = f2(ICON_AT[0] - nameEl.offsetWidth / 2) + 'px';
        nameEl.style.top = f2(ICON_AT[1] + ICON_S / 2 + 4) + 'px';
        nameEl.style.transform = `rotate(-2deg) scale(${f2(stampK(t - T.iconName) * (t >= T.clickB ? 1 + 0.6 * prog(T.clickB, T.clickB + 0.08, t) : 1))})`;
        nameEl.style.opacity = f2(1 - prog(T.clickB, T.clickB + 0.08, t));
      }
      if (icOn) {
        // its light comes on with the pop (a flare), then a glow that breathes with the beats while it is held; its
        // gold sparkle twinkles on three eighths of the hold
        const flare = 0.6 + 0.4 * (1 - E.out2(prog(T.iconPop, T.iconPop + 0.4, t)));
        halo.style.opacity = f2(Math.min(1, flare + 0.15 * beatPulse(t) + 0.4 * charge));
        halo.style.transform = `scale(${f2(0.9 + 0.35 * (1 - E.out2(prog(T.iconPop, T.iconPop + 0.4, t))) + 0.06 * Math.sin(t * 9) + 0.08 * beatPulse(t) + 0.35 * charge)})`;
        const tw = Math.max(...[T.iconName + 0.1, T.clickA - 0.5, T.clickA - 0.25].map(t0 => bump(t, t0, 0.22)));
        icoSpark.setAttribute('transform', `translate(109 16) rotate(${f2(60 * tw)}) scale(${f2(1 + 0.9 * tw)}) translate(-109 -16)`);
      }
      // the ring round it as it pops up, and the bigger one as it bursts
      const rqD = (t - T.iconPop) / 0.32, rqB = (t - T.clickB) / 0.32, rq0 = rqD >= 0 && rqD < 1 ? rqD : rqB;
      iconRing.style.display = rq0 >= 0 && rq0 < 1 ? '' : 'none';
      if (rq0 >= 0 && rq0 < 1) {
        const burst = rq0 === rqB;
        iconRing.setAttribute('cx', ICON_AT[0]); iconRing.setAttribute('cy', ICON_AT[1]);
        iconRing.setAttribute('r', f2(30 + (burst ? 190 : 150) * E.out3(rq0))); iconRing.setAttribute('stroke-width', f2((burst ? 12 : 9) * (1 - rq0)));
      }
      gather.forEach((e, k) => {
        const on = t >= T.clickA + 0.05 && t < T.clickB + 0.3;
        e.style.display = on ? '' : 'none';
        if (!on) return;
        if (t >= T.clickB) { // thrown out by the burst
          const q = (t - T.clickB) / 0.3, a = k * (TAU / gather.length) + T.clickB * 1.5, rr = 30 + 280 * E.out3(q);
          e.setAttribute('transform', `translate(${f2(ICON_AT[0] + Math.cos(a) * rr)} ${f2(ICON_AT[1] + Math.sin(a) * rr * 0.8)}) scale(${f2(1.4 * (1 - q))})`);
          e.setAttribute('opacity', 1);
          return;
        }
        const ph = ((t - T.clickA) * 2.4 + k / gather.length) % 1, a = k * (TAU / gather.length) + t * 1.5, rr = 240 * (1 - ph) + 20;
        e.setAttribute('transform', `translate(${f2(ICON_AT[0] + Math.cos(a) * rr)} ${f2(ICON_AT[1] + Math.sin(a) * rr * 0.8)}) scale(${f2(0.5 + 0.9 * ph)})`);
        e.setAttribute('opacity', f2(Math.min(1, ph * 4) * (0.4 + 0.6 * charge)));
      });
      blowEls.forEach((e, k) => {
        const q = blowSp.at(k, t - T.blast);
        if (!q || q.o <= 0 || t - T.blast < 0.03) { e.style.display = 'none'; return; } // (seen once apart, not as one knot)
        e.style.display = ''; e.setAttribute('transform', `translate(${f2(q.x)} ${f2(q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * 1.3)})`); e.setAttribute('opacity', f2(q.o));
      });
      // Piika's star: bursts open behind it as it lands, turns, beats once; blown outward by the blast
      const stOn = t >= P_LAND && t < T.blast + 0.2;
      starG.style.display = stOn ? '' : 'none';
      if (stOn) {
        const out = E.out2(prog(T.blast, T.blast + 0.2, t));
        const k = spring(t - P_LAND, 0.4, 3.2) * (1 + 0.06 * beatPulse(t)) * (1 + 2.2 * out);
        starG.setAttribute('transform', `translate(${f2(PBLAST[0])} ${f2(PBLAST[1])}) rotate(${f2(-20 + 40 * (t - P_LAND))}) scale(${f2(Math.max(0.001, k))})`);
        starG.setAttribute('opacity', f2(1 - out));
      }
      const fl = t >= T.blast && t < T.blast + 0.1;
      whiteFlash.style.display = fl ? '' : 'none';
      if (fl) whiteFlash.style.opacity = f2(0.35 * (1 - E.out2((t - T.blast) / 0.1)));
      // the highlight's gems spill out of his screen into the room (seen once they are apart, not as one knot)
      const smash = t >= T.stopLand ? T.stopLand : T.land;
      spillEls.forEach((e, k) => {
        const q = spillSp.at(k, t - smash);
        if (!q || q.o <= 0 || t - smash < 0.04) { e.style.display = 'none'; return; }
        e.style.display = ''; e.setAttribute('transform', `translate(${f2(q.x)} ${f2(q.y)}) rotate(${f2(q.r * 0.3)}) scale(${f2(q.s * Math.max(0.3, Math.abs(Math.cos((t - smash) * 12 + k))))} ${f2(q.s)})`); e.setAttribute('opacity', f2(q.o));
      });
      // sparkles round a head: 阿团's on the smash, his name-of-hope moment and his headphones, round Piika as it lands
      let nTw = 0;
      const tuanTop = [TUAN[0] - 30, TUAN_HEAD[1] - 150];
      for (const [t0, [x, y], r] of [[T.land + 0.12, tuanTop, 120], [T.stopLand + 0.12, tuanTop, 110], [T.iconName, TUAN_HEAD, 95], [B.voice + 0.2, TUAN_HEAD, 95], [P_LAND + 0.02, PBLAST, 125]]) {
        const u = t - t0;
        if (u < 0 || u >= 0.6) continue;
        for (let k = 0; k < 3 && nTw < twinkleEls.length; k++) {
          const e = twinkleEls[nTw++], a = -Math.PI / 2 + (k - 1) * 1.1, q = clamp((u - k * 0.06) / 0.45);
          e.style.display = q > 0 && q < 1 ? '' : 'none';
          e.setAttribute('transform', `translate(${f2(x + Math.cos(a) * r * (0.8 + 0.3 * q))} ${f2(y + Math.sin(a) * r * (0.8 + 0.3 * q))}) rotate(${f2(90 * q)}) scale(${f2(Math.sin(Math.PI * q) * 1.2)})`);
        }
      }
      for (let k = nTw; k < twinkleEls.length; k++) twinkleEls[k].style.display = 'none';
      // 阿团's voice ring, once his headphones are on
      tuanRings.forEach((ci, k) => {
        const on = t >= B.voice + 0.15 && t < B.chat;
        ci.style.display = on ? '' : 'none';
        if (!on) return;
        const ph = ((t - (B.voice + 0.15) + k * 0.25) % 0.5) / 0.5, a = actTuan(t);
        ci.setAttribute('cx', f2(a.x)); ci.setAttribute('cy', f2(a.y - 139));
        ci.setAttribute('r', f2(50 + 34 * ph)); ci.setAttribute('opacity', f2((1 - ph) * 0.95));
      });
      // --- the friends, their devices, Piika
      for (const who of ARRIVE) {
        const pa = actFriend(who, t);
        if (!pa.holding && who !== 'yuan') pa.hands = null;
        pawns[who].set(pa);
        const dv = devs[who], i = ARRIVE.indexOf(who);
        const on = pa.show !== false && !(who === 'yuan' && t >= B.phone - 0.2 && t < T.phoneLand + 0.6);
        // on the lap; raised in beat 8 so everyone sees the three pictures
        const raise = E.io2(prog(T.yuanWatch - 0.1 + i * 0.06, T.yuanWatch + 0.2 + i * 0.06, t)) * (1 - E.io2(prog(B.phone - 0.3, B.phone, t)));
        const turned = who === 'yuan' && raise > 0.5;
        const use = turned ? dv.alt : dv;
        dv.g.style.display = on && !turned ? '' : 'none';
        if (dv.alt) dv.alt.g.style.display = on && turned ? '' : 'none';
        if (!on) continue;
        const RS = { dian: [SEAT.dian - 40, 800, 1.9], yuan: [SEAT.yuan, 800, 2.0], cong: [SEAT.cong + 30, 806, 1.9] }[who];
        const x = lerp(pa.x, RS[0], raise), y = lerp(pa.y + (dv.y - SEAT_Y), RS[1], raise), sc = lerp(pa.s ?? 1, RS[2], raise);
        use.g.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) scale(${f2(sc)}) rotate(${f2(raise * [-4, 0, 4][i])})`);
        use.scr.show(screenAt(who, t), t);
      }
      const pp = actPiika(t);
      pp.hands = null;
      pk.set(pp);
      Pt.setBoil(t);
      boil.step(t);
      // --- the opening's five things (fuss.js): each lands on its hit, all five blown away by the double-click
      fuss.set(t);
      // marker loops around what is clicked
      loops.start.draw(t, T.startClick - 0.25, 0.2, T.createShow);
      loops.create.draw(t, T.createClick - 0.25, 0.2, T.room);
      loops.share.draw(t, T.shareClick - 0.3, 0.25, T.picker + 0.3);
      tick.draw(t, T.soundClick + 0.04, 0.16, T.pickerOut);
      // notes from every screen as the picture lands with its sound
      noteEls.forEach((g, k) => {
        const t0 = T.shareLand + (k % 4) * 0.08, q = (t - t0) / 1.1;
        g.style.display = q >= 0 && q < 1 ? '' : 'none';
        if (q < 0 || q >= 1) return;
        const src = k % 4 === 0 ? ui2w(...pg.at('game', t)) : (() => { const w = ARRIVE[(k % 4) - 1]; return [SEAT[w], 900]; })();
        g.setAttribute('transform', `translate(${f2(src[0] + (k > 3 ? 40 : -30) + Math.sin(q * 9 + k) * 14)} ${f2(src[1] - 40 - q * 150)}) scale(${f2(0.8 + 0.3 * Math.sin(q * 3))})`);
        g.setAttribute('opacity', f2(1 - q));
      });
      // the share's landing burst
      landEls.forEach((e, k) => {
        const [lx, ly] = ui2w(...pg.at('game', t));
        const q = landSpray.at(k, t - T.shareLand);
        if (!q || q.o <= 0) { e.style.display = 'none'; return; }
        e.style.display = ''; e.setAttribute('transform', `translate(${f2(lx + q.x)} ${f2(ly - 160 + q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * 1.5)})`); e.setAttribute('opacity', f2(q.o));
      });
      // voice: 加入语音 above each head, pressed, then the ring
      pills.forEach((el, i) => {
        const tj = T.voiceJoin[i], k = t < tj - 0.4 ? 0 : t < tj + 0.1 ? spring(t - (tj - 0.4), 0.5, 3.6) : 1 - E.in3(prog(tj + 0.1, tj + 0.25, t));
        el.style.display = k > 0.001 && t < B.chat ? 'flex' : 'none';
        if (k > 0.001) el.style.transform = `scale(${f2(k * (1 - 0.08 * pressK(t, tj)))})`;
      });
      // (from the first turn the pulsing ring is the speaker's; a listener keeps one still ring: still in voice)
      rings.forEach((pair, i) => pair.forEach((ci, k) => {
        const who = ARRIVE[i], [hx, hy] = HEAD(who), tj = T.voiceJoin[i], turn = voiceTurn(t);
        const listening = turn >= 0 && !speaks(turn, i);
        const on = t >= tj + 0.1 && t < B.chat && !(listening && k === 1);
        ci.style.display = on ? '' : 'none';
        if (!on) return;
        ci.setAttribute('cx', hx); ci.setAttribute('cy', hy);
        if (listening) { ci.setAttribute('r', 50); ci.setAttribute('opacity', 0.4); ci.setAttribute('stroke-width', 5); return; }
        const ph = ((t - (turn >= 0 ? T.voiceTurns[turn] : tj) + k * 0.25) % 0.5) / 0.5;
        ci.setAttribute('r', f2(50 + (turn >= 0 ? 58 : 34) * ph));
        ci.setAttribute('opacity', f2((1 - ph) * 0.95));
        ci.setAttribute('stroke-width', turn >= 0 ? 11 : 7);
      }));
      // the tomato: the menu at 阿团, the pick, the flight, the splat, the reactions
      const mk = t < T.tomatoPick - 0.5 ? 0 : t < T.tomatoPick + 0.12 ? spring(t - (T.tomatoPick - 0.5), 0.5, 3.6) : 1 - E.in3(prog(T.tomatoPick + 0.12, T.tomatoPick + 0.28, t));
      menu.style.display = mk > 0.001 && t < B.popout ? '' : 'none';
      if (mk > 0.001) { menu.style.transform = `scale(${f2(mk)})`; tomBtn.style.background = t >= T.tomatoPick - 0.2 ? UI.selected : 'transparent'; tomBtn.style.boxShadow = t >= T.tomatoPick - 0.2 ? `0 0 0 3px ${UI.primary}` : 'none'; tomTip.style.display = t >= T.tomatoPick - 0.25 ? '' : 'none'; }
      const rq = (t - T.tomatoPick) / 0.3;
      tomRing.style.display = rq >= 0 && rq < 1 ? '' : 'none';
      if (rq >= 0 && rq < 1) { tomRing.setAttribute('cx', f2(MENU[0] + 20 + 2 * 78 + 32)); tomRing.setAttribute('cy', f2(MENU[1] + 78 + 32)); tomRing.setAttribute('r', f2(14 + 40 * E.out3(rq))); tomRing.setAttribute('opacity', f2(1 - rq)); }
      const tq2 = prog(T.tomatoPick + 0.1, T.splat, t);
      tomato.style.display = t >= T.tomatoPick + 0.1 && t < T.splat ? '' : 'none';
      if (t >= T.tomatoPick + 0.1 && t < T.splat) { const [x, y] = hop(t, T.tomatoPick + 0.1, T.splat, [SEAT.cong, 860], [TUAN_HEAD[0] + 6, TUAN_HEAD[1] + 4], 260); tomato.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(tq2 * 540)})`); }
      const spOn = t >= T.splat && t < B.popout;
      splat.style.display = spOn ? '' : 'none';
      if (spOn) { const a = actTuan(t); const k = 1 + 0.25 * popK(t, T.splat); splat.setAttribute('transform', `translate(${f2(TUAN[0])} ${f2(a.y - 139 - 4)}) scale(${f2(k * 0.95)})`); }
      drips.forEach((e, k) => { const q = dripSpray.at(k, t - T.splat); if (!q || q.o <= 0 || t >= B.popout) { e.style.display = 'none'; return; } e.style.display = ''; e.setAttribute('cx', f2(q.x)); e.setAttribute('cy', f2(q.y)); e.setAttribute('opacity', f2(q.o)); });
      [party, ...laughs].forEach((g, k) => {
        const t0 = T.reacts + k * 0.12, q = (t - t0) / 1.0;
        const on = q >= 0 && q < 1 && t < B.popout;
        g.style.display = on ? '' : 'none';
        if (!on) return;
        const [hx, hy] = HEAD(ARRIVE[k]);
        g.setAttribute('transform', `translate(${f2(hx + 50 + 20 * Math.sin(q * 7))} ${f2(hy - 90 - 120 * E.out3(q))}) scale(${f2(q < 0.1 ? q * 13 : 1.3)})`);
        g.setAttribute('opacity', f2(1 - clamp((q - 0.7) / 0.3)));
      });
      // 小圆's raised phone: one tap on 开始分享 and her own game is shared (no confirming step on screen: no
      // condition or fine print in the picture)
      const phOn = t >= B.phone - 0.2 && t < T.phoneLand + 0.6;
      rph.el.style.display = phOn ? '' : 'none';
      if (phOn) {
        const up = E.out3(prog(B.phone - 0.2, B.phone, t)) * (1 - E.in3(prog(T.phoneLand + 0.3, T.phoneLand + 0.6, t)));
        rph.el.style.left = f2(SEAT.yuan - 100) + 'px';
        rph.el.style.top = f2(lerp(1000, 840, up) - rph.h) + 'px';
        rph.el.style.transform = `scale(${f2(lerp(0.3, 1, up))}) rotate(${f2(-3 * up + ring(t, T.phoneShare, 2, 0.35, 4))}deg)`;
        phGame.set(t);
        press(phShare, pressK(t, T.phoneShare));
        const sharing = t >= T.phoneShare + 0.08;
        phStackSvg.style.display = sharing ? '' : 'none';
        phBadge.style.display = sharing ? 'flex' : 'none';
        if (sharing) phStack.set(t);
      }
      const tapAt = T.phoneShare, tq3 = (t - tapAt) / 0.3;
      tapRing.style.display = phOn && tq3 >= 0 && tq3 < 1 ? '' : 'none';
      if (phOn && tq3 >= 0 && tq3 < 1) {
        const yPh = 840 - rph.h * (1 - (PHH - 82) / PHH);
        tapRing.setAttribute('cx', f2(SEAT.yuan)); tapRing.setAttribute('cy', f2(yPh));
        tapRing.setAttribute('r', f2(10 + 50 * E.out3(tq3))); tapRing.setAttribute('opacity', f2(1 - tq3));
      }
      // the pause marks: stamped together on the click, on the video and large on each friend's lap screen (below
      // the faces, so they read at 360 px), standing until the video plays again
      pauses.forEach((g, k) => {
        const on = tq >= T.pause && tq < T.play;
        g.style.display = on ? '' : 'none';
        if (!on) return;
        const [x, y] = k === 0 ? ui2w(...pg.at('dian', t)) : [SEAT[ARRIVE[k - 1]], [960, 935, 965][k - 1]];
        g.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${[0, -4, 3, -2][k]}) scale(${f2((k === 0 ? 1.6 : 1.7) * (1 + 0.3 * popK(tq, T.pause)))})`);
      });
      // --- the home cards: over the empty seats, then to the corners
      cards.forEach((cd, i) => {
        const who = cd.who, t0 = T.cards[i];
        const vis = t >= t0 && (t < T.homesIn || (t >= T.back - 0.1 && t < T.drawShare + 0.4) || t >= B.stop);
        cd.el.style.display = vis ? '' : 'none';
        if (!vis) return;
        const [wx, wy] = [SEAT[who], CARD.y];
        const [sx, sy] = toScreen(c, wx, wy);
        const pop = spring(t - t0, 0.45, 3.4);
        // each card sinks and jolts with its own friend's thing (fuss.js), until the double-click
        const fz = fussFriend(who, t), droop = fz ? fz.sag : 0, kick = fz ? fz.kick : 0;
        const away = E.io2(prog(T.seat[i] - 0.2, T.seat[i] + 0.25, t));
        const tuck = t >= T.drawShare && t < B.stop ? E.in3(prog(T.drawShare, T.drawShare + 0.35, t)) : 0;
        const [cx2, cy2, cr] = CORNER[who];
        const cxT = cx2 + (cx2 > 960 ? 1 : -1) * 260 * tuck, cyT = cy2 + (cy2 > 540 ? 1 : -1) * 200 * tuck;
        const x = lerp(sx, cxT, away), y = lerp(sy + 16 * droop - 12 * kick, cyT, away);
        const scl = lerp(c.z * pop, CARD_SMALL, away);
        const rot = lerp([-4, 3, -3][i] + (7 * droop + 4 * kick) * (i % 2 ? -1 : 1), cr, away);
        cd.el.style.left = f2(x - CARD.w / 2) + 'px';
        cd.el.style.top = f2(y - CARD.h / 2) + 'px';
        cd.el.style.transform = `rotate(${f2(rot)}deg) scale(${f2(scl)})`;
        // inside: bored at home; looking up when he sends his game, each face falling with its own thing (fuss.js);
        // the link arrives and the screen lights; then they leave the card
        const pw = cd.hm.pawn;
        const gone = t >= T.seat[i] - 0.44;
        const pp2 = { x: cd.hm.base[0], y: cd.hm.base[1] - 8 * bump(t, T.planeHit[i], 0.3) * 3, show: !gone, eyes: 'dot', mouth: 'flat', look: [0, 2.5], blink: blinkAt(t, [3.0 + i * 0.4, 5.7 + i * 0.3, B.arrive + 3.2 + i * 0.5]), sy: 1 + 0.012 * Math.sin(t * 3 + i), hands: who === 'yuan' ? { L: [-26, -34], R: [26, -34] } : null };
        if (fz) { pp2.eyes = fz.eyes; pp2.mouth = fz.mouth; pp2.mo = fz.mo; pp2.look = fz.look; pp2.tilt = fz.tilt; pp2.sy *= 1 - 0.07 * fz.sag; pp2.y += 7 * fz.sag; }
        if (t >= T.blast) { pp2.eyes = 'dot'; pp2.mouth = 'smile'; pp2.look = [0, 2.5]; }
        if (t >= T.pageLit[i]) { pp2.eyes = 'spark'; pp2.mouth = 'grin'; pp2.mo = 1; }
        pw.set(pp2);
        // the friend taps the link on their screen; the room opens out of the tap and lives there
        const tapAt = T.planeHit[i] + 0.12, tq4 = (t - tapAt) / 0.32;
        cd.tapC.style.display = tq4 >= 0 && tq4 < 1 ? '' : 'none';
        if (tq4 >= 0 && tq4 < 1) { cd.tapC.setAttribute('r', f2(10 + 70 * E.out3(tq4))); cd.tapC.setAttribute('opacity', f2(1 - tq4)); }
        const open = t >= T.pageLit[i] - 0.1;
        cd.lit.style.display = open ? '' : 'none';
        if (open) {
          const k = spring(t - (T.pageLit[i] - 0.1), 0.5, 3.4), { sw, sh } = cd.hm.dev;
          cd.lit.setAttribute('transform', `translate(${f2(sw / 2)} ${f2(sh / 2)}) scale(${f2(Math.max(0.01, k))}) translate(${f2(-sw / 2)} ${f2(-sh / 2)})`);
          cd.mini.set(t);
        }
        cd.cp.setBoil(t);
      });
      // the paper plane: folded from 复制免密邀请, split into three, one into each card
      planes.forEach((g, k) => {
        const [ax, ay] = toScreen(c, ...ui2w(...pg.at('copy')));
        const apex = [1300, 300];
        let on = false, x = 0, y = 0, r = 0;
        if (k === 3) {
          on = t >= T.plane && t < T.plane + 0.25;
          if (on) { const [px, py] = hop(t, T.plane, T.plane + 0.25, [ax, ay], apex, 120); x = px; y = py; r = -20; }
        } else {
          const ti = T.planeHit[k];
          on = t >= T.plane + 0.25 && t < ti;
          if (on) {
            const [tx, ty] = toScreen(c, SEAT[ARRIVE[k]], CARD.y);
            const q = prog(T.plane + 0.25, ti, t);
            x = lerp(apex[0], tx, E.in2(q)) + Math.sin(q * Math.PI) * (k - 1) * 120; y = lerp(apex[1], ty, E.in2(q)) - Math.sin(q * Math.PI) * 60;
            r = 30 + 40 * q;
          }
        }
        g.style.display = on ? '' : 'none';
        if (on) g.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(r)}) scale(1.3)`);
      });
      hitBursts.forEach(({ sp, els }, i) => {
        const [tx, ty] = toScreen(c, SEAT[ARRIVE[i]], CARD.y);
        els.forEach((e, k) => { const q = sp.at(k, t - T.planeHit[i]); if (!q || q.o <= 0) { e.style.display = 'none'; return; } e.style.display = ''; e.setAttribute('transform', `translate(${f2(tx + q.x)} ${f2(ty + q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * 1.4)})`); e.setAttribute('opacity', f2(q.o)); });
      });
    };
    function press(el, k) { el.style.transform = `translateY(${f2(4 * k)}px) scale(${f2(1 - 0.06 * k)})`; }
  }, 10);
  return out;
}
