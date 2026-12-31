// F-main · the room: one world under one camera from the opening's third shot to the last card. 阿团's desk on the
// left, the orange couch on the right, the page taped above the couch from the share on. The third shot opens close on
// his laptop, his shooter filling the frame, its view whipping round after 小圆's seagull (opening.js and pier.js draw
// the first two shots) onto the fifth robot: his headshot lands and his game holds through the hit stop; the
// camera pulls back onto him as he springs up, shouts and points at his game; his hand goes down to his laptop and the
// camera with it, in on 开始分享 as Piik's window opens round it, so that the button is big at his click. At the burst
// the camera is close on his laptop: Piik's small window docked in its corner grows into the room page round his
// running game, and the page flies up onto the wall over the empty couch as the camera opens, Piika out of it onto his
// desk. The link beat: he copies the invitation and throws its paper plane himself; it splits into the friends' three
// homes pinned over the seats and they drop onto the couch with their devices; back from the four homes the couch eggs
// him on and the fifth headshot lands live, the kill emblem in his game flashing gold, the couch up. After 小圆's phone
// bar (pier.js) her camera's picture of the pier lands on the wall beside his game, a gull landing in front of her lens,
// and the couch laughs. Then the camera goes into the page for the four features, each filling the frame: four shares
// tiled and 阿点's tap opening 大聪明's losing fight big; his fight big with her pointer and her name on it, the control
// his to give (his controller handed over on the couch, off the frame), her K.O. in the same shot, the game's HUD whole
// over it; on the couch his sulk and the tomato; 小圆's cartoon big with its player's bar, started, paused and played by
// her; the dock's voice pair over the couch, each one putting a headset on, live-green speaking rings, a late friend.
// On the list the camera pulls back and the room fades to its page alone, bigger and veiled a little, so that the chips
// round it and the line read first (scenes.js). Every frame is a pure function of film time (engine/ENGINE.md).
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, TAU, spring, ring, landSq, hop, hold, shakes, pressK, blinkAt, spray } from '../S-kit/kit.js';
import { painter, pawn, piika, couch } from '../S-kit/cast.js';
import { box, UI, PAWN } from '../S-kit/ui.js';
import { home, device } from './homes.js';
import { makePage, UIW, UIH, videoAt, pausedAt } from './page.js';
import { catVideo } from './pics.js';
import { PICS, glowK, KILL_EMBLEM, EMBLEM_OUT } from './games.js';
import { SHARE_AT, MIN, SEATED } from './minimal.js';
import { T, B, ARRIVE, BEAT, EIGHTH, SIXTEENTH } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, PAINTER, COUCH_C, SPARKS, frameSvg } from './look.js';

const f2 = v => (+v).toFixed(2);
const FW = 1920, FH = 1080;
export const WIN = { x: 732, y: 50, s: 0.78, rot: -1.2 };
export const COUCH = { x0: 770, x1: 1868 }, SEAT_Y = 990;
export const SEAT = { tuan: 966, dian: 1196, yuan: 1426, cong: 1656 };
/** The late friend of the voice card: the couch's free left seat, a colour none of the four wears. */
const LATE = { x: SEAT.tuan, colour: '#FF7EB6' };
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
/** His laptop's screen (world): the 330-wide laptop of homes.js on his desk. */
const LAP = { x: DESK.x - 138.6, y: DESK.top - 195.25, w: 277.2, h: 173.25 };
const LAPC = [LAP.x + LAP.w / 2, LAP.y + LAP.h / 2];
/**
 * Piik's window as he opens it to share, docked in the lower right corner of his screen: its top left and its width in
 * fractions of the screen (on a 16:9 screen 1620 wide: at 1220, 666, 380 wide; the page's own 1440 × 860 scaled to it),
 * and Piika in it beside the empty TV, right of the couch, its feet (page px) and its size on that 1620-wide screen.
 */
const DOCK_F = { x: 1220 / 1620, y: 666 / 911.25, w: 380 / 1620 };
const DOCK_PIIKA = { at: [1273, 755], s: 0.22 };
/**
 * That window on his laptop (world): its rect (opening.js draws it until the burst, the room page from it), its centre,
 * and the feet of the Piika in its stage.
 */
export const DOCK_W = { x: LAP.x + DOCK_F.x * LAP.w, y: LAP.y + DOCK_F.y * LAP.h, w: DOCK_F.w * LAP.w };
DOCK_W.s = DOCK_W.w / 1440;
const DOCKC = [DOCK_W.x + DOCK_W.w / 2, DOCK_W.y + 430 * DOCK_W.s];
export const DOCK_PK = [DOCK_W.x + DOCK_PIIKA.at[0] * DOCK_W.s, DOCK_W.y + DOCK_PIIKA.at[1] * DOCK_W.s];
/**
 * The empty TV's 开始分享, its centre in the room page (page px, minimal.js) and on his laptop (world): Piik's window
 * opens round it (opening.js) and the camera pushes in on it.
 */
export const SHARE_BTN = SHARE_AT;
export const DOCK_BTN = [DOCK_W.x + SHARE_BTN[0] * DOCK_W.s, DOCK_W.y + SHARE_BTN[1] * DOCK_W.s];
/**
 * The hit stop on the payoff (Masahiro Sakurai, "Stop for Big Moments!"): his game and he hold on the frame just after
 * the blow (STOP_AT) until T.hold, his kill emblem's fifth caught at its pop; the music and the camera's punch run on.
 * Then his game runs on from where it stopped (held) and he on the film's own clock (still), so that his leap, his point
 * and his hand to the mouse land on their beats.
 */
const STOP_AT = T.payoff + 0.05;
export const held = t => hold(t, STOP_AT, T.hold - STOP_AT);
const still = t => (t >= STOP_AT && t < T.hold ? STOP_AT : t);
/**
 * The burst's wave out of Piik's window: its radius u s after the burst, slowing to R over D seconds, and its three
 * rings' widths (world px, drawn for the close camera on his laptop, BURST_CAM).
 */
const WAVE = { R: 500, D: 0.32, w: [16, 12, 5] };
/**
 * Piika's entrance with 交给 Piik！ (main.js), which bursts out where the click was: it springs out of the window up in
 * front of his screen, right of the line (P_UP; its feet at P_TOP, its size P_BIG), then hops onto the desk beside the
 * laptop (P_LAND, on the eighth after the burst) as the camera opens.
 */
const P_UP = T.piikaOut + 0.1, P_LAND = T.room, P_TOP = [586, 875], P_BIG = 0.3;
export const P_SMALL = DOCK_PIIKA.s * LAP.w / 1620;
/**
 * The page out of his screen and up onto the wall: the docked window grows round his running game to fill his screen
 * (grow), then flies to the wall (fly) as the camera opens, at the camera's pace, so it never stands bigger on the
 * frame than on the wall; it lands on the beat after the burst (T.onWall).
 */
const PAGE = { grow: [T.blast, T.blast + 0.14], fly: [T.blast + 0.14, T.onWall] };
/**
 * Piika acts in each card, beside the friends (a recurring character that acts: System1 and the IPA
 * Databank's "fluent devices"): it hops up beside 大聪明's fight as 阿点 taps it, covers its eyes at the takeover, eats
 * popcorn through 小圆's pause, greets the late friend in its own headset. TAP: its hop up into the page's margin left
 * of the fight's tile (its feet at `at` on the multi card's frame, screen px), its size there, the hop home.
 */
const TAP = { up: T.focusClick - 0.42, off: T.focusClick + 0.25, home: T.focusClick + 0.62, s: 0.36, at: [150, 1050] };
/** The popcorn: its tub (bigger with a guest in it), the kernels at its rim in front of Piika, Piika's seat and bites. */
const CORN_K = 1.45, CORN_FRONT = [[-27, -57, 9], [-9, -58, 9], [9, -58, 9], [26, -56, 8]];
const CORN_T = { in: B.together + 0.375, out: B.voice, home: B.voice + 0.35 };
const CORN_S = 0.38, BITE = 0.5, BITE0 = T.pause - 0.45 * BITE;
/** The pause's hold on everything in the together card: film time to the room's playing time. */
const playing = t => (t < T.pause ? t : t < T.play ? T.pause : t - (T.play - T.pause));
/**
 * The paper plane: folded out of 复制邀请 as it turns to 已复制, it glides into 阿团's raised hand (PLANE.fold); he
 * throws it on T.plane; it flies up a sixteenth, then splits into three, one into each card.
 */
const PLANE = { fold: 0.14 }, PLANE_SPLIT = SIXTEENTH;
/**
 * Her pointer (阿点's, purple with her name): its size; its name tag's words, padding and height; the camera's zoom at
 * which these are the sizes on the frame (a pointer keeps its size on the screen as the camera goes in on the fight);
 * the control mark's size against them.
 */
const PTR = { k: 2.6, tag: 46, pad: 22, h: 78, z: 1.3, mark: 0.7 };
/**
 * 大聪明's controller: in his hands from his fight's tile on; he holds it out to 阿点 (T.letGo, his arms out over
 * PAD.out) and tosses it PAD.toss after: it flies high over 小圆's head, down between her and 阿点 and into 阿点's hands
 * from her right on T.take, turning once (a cubic: its handles PAD.up from where it leaves his hands, PAD.in from hers,
 * world px). It and the control mark on the corner of the fight's tile wear the colour of whoever has control: his
 * orange until he holds it out, her purple from that beat on, both popping as it turns (the product's remote control is
 * the sharer's to give, docs/guide/remote-control.md: his hand-over is the grant, her catch only the arrival).
 */
const PAD = { from: T.tilesIn[2], until: B.together, out: 0.15, toss: 0.05, up: [-200, -540], in: [140, 20], k: 1.25 };
const padHolder = t => (t >= T.take ? 'dian' : 'cong');
const padControl = t => (t >= T.letGo ? 'dian' : 'cong');
/**
 * Piika's round mitts over its eyes in the remote card (its units): their radii, big enough that the two overlap over
 * its face as a pair of hands rather than sit on its eyes like glasses; their pink plate's offset (its body's riso plate,
 * cast.js); their size where they fly up from and drop back to, its own hands'.
 */
const MITT_P = { r: [38, 46], plate: [10, 8], from: 0.5 };
/** The warm glow of the burst and of the fifth headshot: cream, strongest at the middle (strength: glowK). */
const GLOW_BG = 'radial-gradient(ellipse at 50% 45%, rgba(255,243,208,1) 0%, rgba(255,243,208,.6) 45%, rgba(255,243,208,0) 85%)';
/** The fifth's confetti leaves well before the multi card lands on its downbeat. */
const FIFTH_OUT = [T.fifth + 0.55, T.fifth + 0.75];

const COS = Math.cos(WIN.rot * Math.PI / 180), SIN = Math.sin(WIN.rot * Math.PI / 180);
/** A point of the page (UI px) on the wall, with the page's tilt. */
export const ui2w = (ux, uy) => { const x = ux * WIN.s, y = uy * WIN.s; return [WIN.x + x * COS - y * SIN, WIN.y + x * SIN + y * COS]; };

// ---------------------------------------------------------------- camera
const WIDE = [960, 540, 1];
/** Piik's window opens on his laptop (opening.js) on the first frame after 快看！ is gone (main.js: T.mouse + 0.12). */
export const WIN_OPEN = T.mouse + 0.095;
/**
 * The opening's third shot: close on his laptop's screen, his crosshair on the frame's centre where the gull flew
 * (SHOT_CAM; the game's kill feed and rifle inside the frame through the payoff's punch), creeping in to the brink and
 * pressing in to the payoff (PAYOFF_CAM), held through the hit stop; back onto
 * him as he springs up, room for the leap and 快看！ (TUAN_CAM, pinned on his screen so that it never leaves the frame);
 * down with his hand onto his laptop's lower right, where Piik's window opens (HAND_CAM, on WIN_OPEN); then in on
 * 开始分享 as the window grows round it, so close that the button is big at his click (BTN_CAM, pinned on the button;
 * it arrives before the click), creeping on to the burst.
 */
const SHOT_CAM = [...LAPC, 6.95], BRINK_CAM = [...LAPC, 7.1], PAYOFF_CAM = [...LAPC, 7.35], TUAN_CAM = [430, 600, 2.7];
const HAND_CAM = [455, 828, 6.4];
const BTN_CAM = [DOCKC[0], DOCKC[1] - 0.5, 24.5], BTN_CREEP = 1.065;
/** The burst: close on his laptop, Piik's window in its lower right corner, the desk Piika lands on at the edge. */
const BURST_CAM = [DOCKC[0] - 60, DOCKC[1] - 50, 4.6];
/** The link's journey: in on the three cards as the plane splits for them. */
const CARDS_CAM = [1430, 700, 1.45];
/** The cheer: in on the page with the couch under it. */
const AIM_CAM = [1250, 560, 1.15];
/** The camera with a point of the page (UI px) at a point of the frame (screen px) and the zoom z. */
const onPage = (ux, uy, sx, sy, z) => { const [x, y] = ui2w(ux, uy); return [x - (sx - FW / 2) / z, y - (sy - FH / 2) / z, z]; };
/** The middle of the stage's one share's picture and of the stage at its fullest (page px). */
const PIC_C = [MIN.line + MIN.pic.x + MIN.pic.w / 2, MIN.line + MIN.pic.y + MIN.pic.h / 2], STAGE_C = [PIC_C[0], 381];
/**
 * The feature cards inside the page, the feature filling the frame and the said line over it at the top left (a
 * product film's full-screen shot): the stage at its fullest, its middle right of and under the frame's so that the
 * line covers the least of it (MULTI_CAM), moving right and out a little from 阿点's tap as the fight opens big, there
 * by the time its tile overshoots, so that its HUD stays clear of the line and its small line in every frame and the
 * column of the other shares stays whole (MULTI2_CAM); 大聪明's fight big under the line through the K.O., its HUD
 * whole and clear of the line and its small line in every frame, the K.O.'s punch and shake included, its own bar
 * whole at the frame's foot (FIGHT_CAM; the move into it quick at its start, as the tile grows, so that the HUD stays
 * clear of the line landing over it); close on 大聪明 on the couch for his sulk (CONG_CAM); 小圆's cartoon big with its
 * player's bar (FILM_CAM, pushed in on its middle); the dock's voice pair, the friends' heads and their rings under it
 * (VOICE_CAM: the late friend's seat to 大聪明's).
 */
const MULTI_CAM = onPage(...STAGE_C, 1075, 590, 2.02), MULTI2_CAM = onPage(...STAGE_C, 1187, 545, 1.755), FIGHT_CAM = onPage(...PIC_C, 1093, 594, 2.05);
const CONG_CAM = [1500, 745, 2.3], FILM_CAM = onPage(...PIC_C, 1080, 560, 2.15), FILM_PIN = ui2w(...PIC_C);
const VOICE_CAM = [(LATE.x + SEAT.cong) / 2, SEAT_Y - 250, 2.35];
/**
 * The list: the page alone on the frame, a little right of and under the middle so that the line has its corner, and
 * as big as the chips round it allow (scenes.js lays them out from this). LIST: how long the room's ink takes to fade
 * as the camera pulls back (s), the paper veil over the page (its opacity, its corners' radius).
 */
const LIST_CAM = [1234, 340, 0.9];
const LIST = { fade: 0.2, veil: 0.32, r: 28 };
const CAM = [
  [0, ...SHOT_CAM], [T.cuts[1], ...SHOT_CAM], [T.brink, ...BRINK_CAM, E.io2], [T.payoff, ...PAYOFF_CAM, E.in2], [T.hold, ...PAYOFF_CAM],
  [T.leap + 0.2, ...TUAN_CAM, E.io3, LAPC], [T.mouse - 0.05, ...TUAN_CAM], [T.shareClick + 0.04, ...BTN_CAM, E.io2, DOCK_BTN],
  [T.blast - 1e-3, BTN_CAM[0], BTN_CAM[1], BTN_CAM[2] * BTN_CREEP],
  [T.blast, ...BURST_CAM], [T.onWall, ...WIDE, E.io2, PDESK],
  [T.plane, ...WIDE], [T.plane + 0.45, ...CARDS_CAM, E.io2], [T.wave - 0.3, ...CARDS_CAM], [T.wave + 0.2, ...WIDE, E.io2],
  [T.jeer, ...WIDE], [T.fifth - 0.1, ...AIM_CAM, E.io2], [B.multi, ...AIM_CAM], [B.multi + 0.5, ...MULTI_CAM, E.io3],
  [T.focusClick, ...MULTI_CAM], [T.focusClick + 0.25, ...MULTI2_CAM, E.io3],
  [B.remote, ...MULTI2_CAM], [B.remote + 0.4, ...FIGHT_CAM, E.out4],
  [T.sulk - 1e-3, ...FIGHT_CAM], [T.sulk, ...CONG_CAM], [T.laugh - 0.1, ...CONG_CAM], [T.laugh + 0.3, ...WIDE, E.io2],
  [B.together, ...WIDE], [B.together + 0.4, ...FILM_CAM, E.io3, FILM_PIN], [B.voice, ...FILM_CAM], [B.voice + 0.45, ...VOICE_CAM, E.io3],
  [B.list, ...VOICE_CAM], [B.list + 0.3, ...LIST_CAM, E.io3], [B.last + 1, ...LIST_CAM],
];
/**
 * The camera at t: the world point at the room's centre (fx, fy), the zoom z, and that centre on the frame (ox, oy). A
 * key with a world point (its sixth entry) pins it: the zoom changes by equal ratios and that point runs straight
 * across the frame, so a deep push in or out keeps its subject in the frame.
 */
export function camAt(t) {
  let i = 1;
  while (i < CAM.length - 1 && CAM[i][0] <= t) i++;
  const a = CAM[i - 1], b = CAM[i];
  const q = t <= a[0] ? 0 : t >= b[0] ? 1 : (b[4] || E.lin)((t - a[0]) / (b[0] - a[0]));
  let fx = lerp(a[1], b[1], q), fy = lerp(a[2], b[2], q), z = lerp(a[3], b[3], q);
  const pin = b[5];
  if (pin) {
    z = a[3] * (b[3] / a[3]) ** q;
    fx = pin[0] - lerp((pin[0] - a[1]) * a[3], (pin[0] - b[1]) * b[3], q) / z;
    fy = pin[1] - lerp((pin[1] - a[2]) * a[3], (pin[1] - b[2]) * b[3], q) / z;
  }
  // punches on the big hits: the opening's headshot (its own until the burst), the burst, the fifth headshot, her K.O.,
  // the tomato's splat (the remote card cuts in on his fight with the camera's move alone: a punch there would take the
  // fight's HUD under the card's line)
  z *= 1 + (t < T.blast ? 0.08 * Math.max(0, ring(t, T.payoff, 1, 0.35, 3)) : 0) + 0.05 * Math.max(0, ring(t, T.blast, 1, 0.35, 3)) + 0.08 * Math.max(0, ring(t, T.fifth, 1, 0.35, 3))
    + 0.04 * Math.max(0, ring(t, T.ko2, 1, 0.35, 3)) + 0.03 * Math.max(0, ring(t, T.splat, 1, 0.35, 3));
  return { fx, fy, z, ox: FW / 2, oy: FH / 2 };
}
export const toScreen = (c, x, y) => [(x - c.fx) * c.z + c.ox, (y - c.fy) * c.z + c.oy];
/**
 * Whether camera c sees any of a world box (its centre, half its width and height). What it does not see is not worked
 * out and not drawn: a close-up leaves most of the room outside the frame. (EDGE: the shakes, a line's width.)
 */
const EDGE = 60;
const sees = (c, x, y, w, h) => { const [sx, sy] = toScreen(c, x, y); return Math.abs(sx - FW / 2) < FW / 2 + w * c.z + EDGE && Math.abs(sy - FH / 2) < FH / 2 + h * c.z + EDGE; };
/** A figure standing at p (its feet) as camera c sees it: its reach is its crown's flip and its raised hands. */
const posed = (c, p) => (p.show === false || sees(c, p.x, p.y - 150, 240, 260) ? p : { show: false });
/** The camera's shakes on the big hits: the opening's headshot, the burst, the fifth, her K.O., the tomato's splat. */
const SHAKES = [[T.payoff, 0.3, 22, 3], [T.blast, 0.3, 24, 26], [T.fifth, 0.5, 26, 11], [T.ko2, 0.35, 12, 9], [T.splat, 0.3, 10, 7]];
/** The world's CSS transform at t (a div in world px under it) and its shake (the room's and the opening's layers). */
export function camCss(t) {
  const c = camAt(t), shk = shakes(t, SHAKES);
  return { transform: `translate(${f2(c.ox - c.fx * c.z)}px,${f2(c.oy - c.fy * c.z)}px) scale(${c.z.toFixed(4)})`, translate: `${f2(shk.x)}px ${f2(shk.y)}px` };
}
/** A world point on the frame at t (screen px), shaken as the room is, and the camera's zoom. */
export const onFrame = (t, x, y) => { const c = camAt(t), k = shakes(t, SHAKES), [sx, sy] = toScreen(c, x, y); return [sx + k.x, sy + k.y, c.z]; };
/** His laptop's kill emblem where it rests at t: its centre on the frame (screen px), screen px an emblem unit. */
export const lapEmblem = t => { const u = LAP.h / 100, [x, y, z] = onFrame(t, LAPC[0], LAP.y + KILL_EMBLEM.y * u); return [x, y, KILL_EMBLEM.k * u * z]; };

// ---------------------------------------------------------------- the screens' contents
/**
 * The room page in miniature, in its Minimal layout (a friend's screen as the link opens it): the title bar's and the
 * dock's lines, his share in its thin frame with its bar (his game: the crosshair's ring), the couch under it, whose
 * people hop on the beats; on a phone the same in a column, the share in the middle.
 */
let miniUid = 0;
export const MINI = (svg, w, hh) => {
  const tall = hh > w, line = Math.max(1, hh * 0.012), top = hh * (tall ? 0.07 : 0.1), foot = hh * 0.9;
  s('rect', { width: w, height: hh, fill: UI.paper }, svg);
  for (const y of [top, foot]) s('rect', { y: f2(y), width: w, height: f2(line), fill: UI.line }, svg);
  const cw = w * (tall ? 0.7 : 0.36), chh = cw * 0.2, cy = foot - chh - hh * 0.03, r = chh * 0.3;
  const room = cy - 2 * r - hh * 0.03 - (top + hh * 0.04), pw = Math.min(w * (tall ? 0.92 : 0.62), room / (0.5625 * 1.1)), ph = pw * 0.5625;
  const px = (w - pw) / 2, py = top + hh * 0.04 + (room - ph * 1.1) / 2;
  s('rect', { x: f2(px), y: f2(py), width: f2(pw), height: f2(ph * 1.1), rx: f2(ph * 0.05), fill: '#EEF2F9', stroke: UI.ink, 'stroke-width': f2(line) }, svg);
  const cid = `fmMini${++miniUid}`;
  const defs = svg.querySelector(':scope > defs') || s('defs', {}, svg);
  s('rect', { x: f2(px), y: f2(py), width: f2(pw), height: f2(ph), rx: f2(ph * 0.05) }, s('clipPath', { id: cid }, defs));
  const sc = s('g', { 'clip-path': `url(#${cid})` }, svg);
  const rx = px, ry = py, rw = pw, rh = ph;
  const bl = rx + rw * 0.2, br = rx + rw * 0.8, bt = ry + rh * 0.14, bb = ry + rh * 0.58;
  // miniature bright shooter hall matching games.js HALL
  s('rect', { x: f2(rx), y: f2(ry), width: f2(rw), height: f2(rh), fill: '#CDD6F4' }, sc);
  s('polygon', { points: `${f2(rx)},${f2(ry)} ${f2(rx + rw)},${f2(ry)} ${f2(br)},${f2(bt)} ${f2(bl)},${f2(bt)}`, fill: '#BAC5EA' }, sc);
  s('polygon', { points: `${f2(rx)},${f2(ry + rh)} ${f2(rx + rw)},${f2(ry + rh)} ${f2(br)},${f2(bb)} ${f2(bl)},${f2(bb)}`, fill: '#F3DDB2' }, sc);
  s('rect', { x: f2(bl), y: f2(bt), width: f2(br - bl), height: f2(bb - bt), fill: '#E3E8F9' }, sc);
  s('polygon', { points: `${f2(rx)},${f2(ry + rh * 0.36)} ${f2(bl)},${f2(ry + rh * 0.35)} ${f2(bl)},${f2(ry + rh * 0.39)} ${f2(rx)},${f2(ry + rh * 0.43)}`, fill: YEL }, sc);
  s('polygon', { points: `${f2(rx + rw)},${f2(ry + rh * 0.36)} ${f2(br)},${f2(ry + rh * 0.35)} ${f2(br)},${f2(ry + rh * 0.39)} ${f2(rx + rw)},${f2(ry + rh * 0.43)}`, fill: YEL }, sc);
  s('rect', { x: f2(bl), y: f2(ry + rh * 0.35), width: f2(br - bl), height: f2(rh * 0.04), fill: YEL }, sc);
  s('rect', { x: f2(rx + rw * 0.41), y: f2(ry + rh * 0.29), width: f2(rw * 0.18), height: f2(bb - (ry + rh * 0.29)), fill: '#2A2F5E' }, sc);
  // tiny robot target standing in the doorway
  s('rect', { x: f2(rx + rw * 0.465), y: f2(ry + rh * 0.45), width: f2(rw * 0.07), height: f2(rh * 0.15), rx: f2(rh * 0.015), fill: '#DDE4F7' }, sc);
  s('circle', { cx: f2(rx + rw * 0.5), cy: f2(ry + rh * 0.42), r: f2(rh * 0.055), fill: '#FF6B4A' }, sc);
  // subtle rifle corner at lower right
  s('polygon', { points: `${f2(rx + rw * 0.68)},${f2(ry + rh)} ${f2(rx + rw * 0.92)},${f2(ry + rh)} ${f2(rx + rw * 0.65)},${f2(ry + rh * 0.64)} ${f2(rx + rw * 0.59)},${f2(ry + rh * 0.69)}`, fill: '#3A3F68' }, sc);
  s('polygon', { points: `${f2(rx + rw * 0.72)},${f2(ry + rh)} ${f2(rx + rw * 0.85)},${f2(ry + rh)} ${f2(rx + rw * 0.74)},${f2(ry + rh * 0.82)} ${f2(rx + rw * 0.67)},${f2(ry + rh * 0.86)}`, fill: '#C98A4B' }, sc);
  // crosshair
  const cxm = rx + rw / 2, cym = ry + rh * 0.46, cr = rh * 0.13, cw2 = Math.max(0.8, rh * 0.032);
  s('circle', { cx: f2(cxm), cy: f2(cym), r: f2(cr), fill: 'none', stroke: BLUE, 'stroke-width': f2(cw2 * 1.45), opacity: 0.7 }, sc);
  s('circle', { cx: f2(cxm), cy: f2(cym), r: f2(cr), fill: 'none', stroke: PINK, 'stroke-width': f2(cw2) }, sc);
  s('path', { d: `M${f2(cxm - cr * 1.45)} ${f2(cym)}h${f2(cr * 0.65)}M${f2(cxm + cr * 0.8)} ${f2(cym)}h${f2(cr * 0.65)}M${f2(cxm)} ${f2(cym - cr * 1.45)}v${f2(cr * 0.65)}M${f2(cxm)} ${f2(cym + cr * 0.8)}v${f2(cr * 0.65)}`, stroke: PINK, 'stroke-width': f2(cw2), 'stroke-linecap': 'round' }, sc);
  s('rect', { x: f2(px), y: f2(py), width: f2(pw), height: f2(ph), rx: f2(ph * 0.05), fill: 'none', stroke: UI.ink, 'stroke-width': f2(line * 0.8), opacity: 0.45 }, svg);
  s('rect', { x: f2((w - cw) / 2), y: f2(cy), width: f2(cw), height: f2(chh), rx: f2(chh * 0.4), fill: UI.couch }, svg);
  const dots = ['tuan', 'dian', 'yuan', 'cong'].map((who, i) => s('circle', { cx: f2((w - cw) / 2 + cw * (0.2 + i * 0.2)), cy: f2(cy), r: f2(r), fill: PAWN[who] }, svg));
  return {
    set(t) {
      dots.forEach((d, i) => {
        const q = (((t - i * SIXTEENTH) % BEAT) + BEAT) % BEAT;
        d.setAttribute('cy', f2(cy - 1.6 * r * Math.max(0, Math.sin(Math.PI * q / EIGHTH)) * (q < EIGHTH ? 1 : 0)));
      });
    },
  };
};
/** The pause mark on a screen w × hh. */
function pauseMark(parent, w, hh) {
  const r = hh * 0.2, g = s('g', { transform: `translate(${f2(w / 2)} ${f2(hh / 2)})` }, parent);
  s('circle', { r, fill: PAPER, stroke: BLUE, 'stroke-width': f2(r * 0.12) }, g);
  for (const x of [-0.28, 0.28]) s('rect', { x: f2((x - 0.14) * r), y: f2(-0.46 * r), width: f2(0.28 * r), height: f2(0.92 * r), rx: f2(0.08 * r), fill: BLUE }, g);
  return g;
}
/**
 * A screen holding several pictures (opts: a picture's own options by its name); show(name, t, gt) draws one at its
 * own time gt (a hit stop) and hides the rest (null: all of them).
 */
function screenOf(svg, w, hh, kinds, L, opts = {}) {
  const P = {};
  for (const k of kinds) {
    const g = s('g', {}, svg);
    g.style.display = 'none';
    const p = k === 'mini' ? MINI(g, w, hh) : k === 'video' ? catVideo(g, w, hh) : PICS[k](g, w, hh, L, opts[k]);
    P[k] = { g, p, pz: k === 'video' ? pauseMark(g, w, hh) : null };
  }
  let cur = null;
  return {
    show(name, t, gt = t) {
      if (name !== cur) { for (const k in P) P[k].g.style.display = k === name ? '' : 'none'; cur = name; }
      const it = P[name];
      if (!it) return;
      if (it.pz) { it.p.set(videoAt(t), t); it.pz.style.display = pausedAt(t) ? '' : 'none'; }
      else it.p.set(gt, t);
    },
  };
}
// what each person's own screen shows, [from, picture]: his shooter throughout; each friend's own share as it goes up
// (小圆's camera from her pick, 阿点's drawing, 大聪明's fight), the fight in the remote card, the cartoon together, the
// shooter again for the voice
const SCREENS = {
  tuan: [[0, 'shooter']],
  dian: [[0, 'shooter'], [T.tilesIn[1], 'draw'], [B.remote, 'fight'], [B.together, 'video'], [B.voice, 'shooter']],
  yuan: [[0, 'shooter'], [T.camPick, 'pier'], [B.remote, 'fight'], [B.together, 'video'], [B.voice, 'shooter']],
  cong: [[0, 'shooter'], [T.tilesIn[2], 'fight'], [B.together, 'video'], [B.voice, 'shooter']],
};
const screenAt = (who, t) => { let v = SCREENS[who][0][1]; for (const [k, q] of SCREENS[who]) if (t >= k) v = q; return v; };

const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
/** 1 on every beat of the music (128 BPM, film 0 on a beat), falling to 0 within 0.2 s. */
const beatPulse = t => { const q = ((t % BEAT) + BEAT) % BEAT; return q < 0.2 ? 1 - q / 0.2 : 0; };
function lookAt(hx, hy, tx, ty, r = 3.4) {
  const dx = tx - hx, dy = ty - hy, d = Math.hypot(dx, dy) || 1;
  return [(dx / d) * r, (dy / d) * r * 0.75];
}
/**
 * Who talks in the voice card, and when (no words: a live-green speaking ring round the head, the mouth moving); only
 * someone who has joined the voice talks (JOIN: each one's own headset on, the late friend's pop onto the couch).
 */
const TALK = [['dian', B.voice + BEAT, 1.5 * BEAT], ['cong', B.voice + 2 * BEAT, BEAT], ['late', T.join + 1.5 * BEAT, 1.5 * BEAT], ['yuan', T.join + 3 * BEAT, 1.5 * BEAT], ['dian', T.join + 4.5 * BEAT, 1.2 * BEAT]];
const JOIN = { tuan: T.joins[0], dian: T.joins[1], yuan: T.joins[2], cong: T.joins[3], late: T.join };
const talking = (who, t) => t >= JOIN[who] && TALK.some(([w, t0, d]) => w === who && t >= t0 && t < t0 + d);
/**
 * The product pawn's head in its own units (Pawn.tsx: its headband's arc), where the page's couch strip wears its
 * headset: the centre and the radius.
 */
const STRIP_HEAD = { x: 24, y: 13, r: 9.2 };
/** A headset put on (the pawn's phones down onto the head, both hands at it) or, for 大聪明 who wears his, tapped on. */
const putOn = (p, t, t0, wearing) => {
  if (t < t0) { p.phones = wearing; return; }
  p.phones = true;
  const q = t - t0;
  if (!wearing) p.phonesY = -46 * (1 - E.out3(clamp(q / 0.16)));
  if (q < 0.3) { const k = Math.sin(Math.PI * q / 0.3); p.hands = wearing ? { R: [40, lerp(-110, -150, k)] } : { L: [-40, lerp(-120, -150, k)], R: [40, lerp(-120, -150, k)] }; p.eyes = 'happy'; p.mouth = 'grin'; }
};
/** The tomato: 阿团's throw from his desk onto 大聪明's head. */
const TOSS = { from: [TUAN[0] + 96, TUAN[1] - 200], lift: 300 };

// ---------------------------------------------------------------- 阿团 in the opening
/** The pawn's head (S-kit/cast.js): its centre's height over the feet and its radius, in the pawn's own units. */
const PAWN_HEAD = { y: 86, r: 24 };
/** His hand on the mouse behind his laptop's lid (his pawn's units): while he plays, and again from T.mouse. */
const MOUSE_HAND = [52, -30];
/** His fist in the opening (his pawn's units): on the mouse while he plays, up over his head on the payoff. [t, x, y, ease]. */
const FIST = [[0, ...MOUSE_HAND], [T.payoff - 0.06, ...MOUSE_HAND], [T.payoff, 38, -138, E.out3]];
/**
 * His leap on T.leap: the crouch before it (s), how high (world px), the rise and the fall back onto his chair (s), so
 * that he lands just before his point on T.turn; his crown's hop (how high in his units, how long) and its turn, round
 * and upright again before 快看！ pops.
 */
const LEAP = { crouch: 0.08, up: 115, rise: 0.21, fall: 0.25, crown: [22, 0.45, 0.28] };
/**
 * His point on T.turn (his pawn's units): his round mitt raised over his screen's corner, jabbing down toward his game
 * on the eighths (its direction in degrees, how far, how much it swells on each jab).
 */
const POINT = { hand: [80, -78], angle: 112, jab: 10, swell: 0.25 };
const keyedXY = (keys, t) => {
  let i = 1;
  while (i < keys.length - 1 && keys[i][0] <= t) i++;
  const a = keys[i - 1], b = keys[i];
  const q = t <= a[0] ? 0 : t >= b[0] ? 1 : (b[3] || E.lin)((t - a[0]) / (b[0] - a[0]));
  return [lerp(a[1], b[1], q), lerp(a[2], b[2], q)];
};
/**
 * 阿团 in the opening (his pawn's pose, the room's units): at his game, his eyes on it; round-eyed at the brink; the
 * win's sparkle and grin, his fist up; held through the hit stop; a crouch, the leap with both fists up and his crown
 * flipping, 快看！ at the top of it, straight at us; he lands pointing at his game with his whole mitt, and his hand
 * goes down to the mouse, his eyes to 开始分享.
 */
function openTuan(t) {
  const tg = still(t);
  const p = { x: TUAN[0], y: TUAN[1], s: 1, sy: 1 + 0.014 * Math.sin(TAU * tg / 2.1), lean: 0, tilt: 0, eyes: 'dot', look: [0, 3.4], mouth: 'smile', mo: 0.5, crownY: 0, crownR: 0, hx: 0, hy: 0, hands: null, phones: false };
  const at = (x, y) => lookAt(...TUAN_HEAD, x, y);
  if (tg < T.leap - LEAP.crouch) {
    // at his game: his eyes on it, his hand on the mouse until the fist goes up on the payoff
    p.look = at(...LAPC);
    let [fx, fy] = keyedXY(FIST, tg);
    if (tg >= T.brink) {
      // the brink: round eyes, a small round mouth, the fist trembling; the win: the sparkle and the grin
      p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.35;
      const tr = t >= T.payoff ? 3 : 1.6;
      fx += tr * Math.sin(t * 61); fy += tr * Math.sin(t * 53 + 1);
    }
    if (tg >= T.payoff) { p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.y -= 14 * bump(tg, T.payoff, 0.12); }
    p.hands = { R: [fx, fy] };
    return p;
  }
  const tl = tg - T.leap, land = T.leap + LEAP.rise + LEAP.fall;
  if (tg < T.leap) {
    // the crouch
    const q = E.in2(prog(T.leap - LEAP.crouch, T.leap, tg));
    p.sy = 1 - 0.12 * q; p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 0.8;
    p.hands = { L: [-40, lerp(-60, -90, q)], R: [40, lerp(-144, -96, q)] };
    return p;
  }
  if (tg < land) {
    // the leap: up fast, both fists up, the crown flipping; 快看！ at its top, straight at us
    const up = tl < LEAP.rise ? E.out2(tl / LEAP.rise) : 1 - E.in2((tl - LEAP.rise) / LEAP.fall);
    p.y -= LEAP.up * up; p.sy = 1 + 0.08 * (tl < LEAP.rise ? 1 - tl / LEAP.rise : 0);
    p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.look = [0, 0];
    p.crownY = -LEAP.crown[0] * bump(tg, T.leap, LEAP.crown[1]); p.crownR = 360 * E.io2(prog(T.leap, T.leap + LEAP.crown[2], tg));
    const reach = E.io2(prog(land - 0.1, T.turn, tg));
    p.hands = { L: [-44, lerp(-136, -40, reach)], R: [lerp(44, POINT.hand[0], reach), lerp(-136, POINT.hand[1], reach)] };
    if (tg >= T.shout) { p.eyes = 'happy'; p.mouth = 'o'; p.mo = 1.1; }
    return p;
  }
  // landed: he points at his game with his whole mitt, jabbing on the beat's eighths while 快看！ stands; then his hand
  // to the mouse
  p.sy = landSq(tg, land, 0.2, 0.3, 3.4);
  p.look = at(LAPC[0], LAPC[1]); p.eyes = 'happy'; p.mouth = tg < T.mouse ? 'grin' : 'smile'; p.mo = 0.9;
  if (tg < T.mouse) {
    const jq = Math.max(bump(tg, T.turn, 0.14), bump(tg, T.turn + EIGHTH, 0.14)), a = POINT.angle * Math.PI / 180;
    p.hands = { R: [POINT.hand[0] + Math.cos(a) * POINT.jab * jq, POINT.hand[1] + Math.sin(a) * POINT.jab * jq, 1 + POINT.swell * jq] };
    return p;
  }
  const q = E.in2(prog(T.mouse, T.mouse + 0.15, tg));
  p.hands = { R: [lerp(POINT.hand[0], MOUSE_HAND[0], q), lerp(POINT.hand[1], MOUSE_HAND[1], q)] };
  p.look = at(...DOCK_BTN); p.eyes = 'dot';
  return p;
}
/** His head on the frame in the opening (screen px: its centre, its radius), for 快看！'s bubble (main.js). */
export function tuanAt(t) {
  const p = openTuan(t), c = camAt(t);
  return { head: toScreen(c, p.x, p.y - PAWN_HEAD.y * PK * p.sy), r: PAWN_HEAD.r * PK * c.z };
}

/** Registers the room scene. Returns what the layers above need (the page, the anchors). */
export function roomScene(film, L) {
  const out = {};
  film.scene('room', 0, B.last + 0.05, root => {
    const cam = h('div', { class: 'abs' }, root);
    Object.assign(cam.style, { width: FW + 'px', height: FH + 'px', transformOrigin: '0 0' });
    // ---------------------------------------------------------- the page: in his screen at the burst, then on the wall
    const pageLow = h('div', { class: 'abs' }, cam);
    const winHost = h('div', { class: 'abs' }, cam);
    Object.assign(winHost.style, { left: '0px', top: '0px', width: UIW + 'px', height: UIH + 'px', transformOrigin: '0 0' });
    const plate = box(winHost, 30, 34, UIW, UIH, { borderRadius: '30px', background: PINK, opacity: '0.9' });
    const pg = makePage(winHost, F, L, { live: PAGE.fly });
    out.page = pg;
    // the page's couch strip wears the voice as the couch does: each one's headset drops on as they join, its open
    // mic's tip live green while they talk (the product's pawn headset, Pawn.tsx and pawn.css, on the strip's head)
    const stripPhones = pg.P.couch.seats.map((seat, i) => {
      const head = seat.querySelector('circle'), k = +head.getAttribute('r') / STRIP_HEAD.r;
      const g = s('g', { transform: `translate(${f2(+head.getAttribute('cx') - STRIP_HEAD.x * k)} ${f2(+head.getAttribute('cy') - STRIP_HEAD.y * k)}) scale(${f2(k)})` }, seat);
      const set = s('g', { fill: 'none', stroke: UI.ink, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g);
      s('path', { d: 'M14.8 15v-2a9.2 9.2 0 0 1 18.4 0v2', 'stroke-width': 1.6 }, set);
      s('path', { d: 'M14.8 13v5M33.2 13v5', 'stroke-width': 3.4 }, set);
      s('path', { d: 'M33 17v1.5q0 3-4 3h-2', 'stroke-width': 1.4 }, set);
      const tip = s('circle', { cx: 27, cy: 21.5, r: 1.2, stroke: 'none', fill: UI.ink }, set);
      return { who: SEATED[i], set, tip };
    });
    /** The shared shooter's kill emblem where it rests at t: its centre on the frame (screen px), screen px an emblem unit. */
    out.tileEmblem = t => { const [ux, uy, k] = pg.emblemAt('shooter', t), [x, y, z] = onFrame(t, ...ui2w(ux, uy)); return [x, y, k * WIN.s * z]; };
    const tapes = [[-40, -26, -8], [UIW - 150, -30, 7], [UIW - 170, UIH - 34, -6]].map(([x, y, r]) => box(winHost, x, y, 210, 60, { background: YEL, opacity: '0.8', transform: `rotate(${r}deg)`, zIndex: 5, mixBlendMode: 'multiply' }));
    // (the paper veil that dims the page on the list, under the tapes)
    const veil = box(winHost, 0, 0, UIW, UIH, { background: PAPER, borderRadius: LIST.r + 'px' });
    // ---------------------------------------------------------- the world in ink: desk, couch, cast
    const wsvg = frameSvg(cam);
    const Pt = painter(wsvg, 'riso', { ...PAINTER, paper: PAPER });
    const deskG = s('g', {}, wsvg);
    Pt.stroke(deskG, `M175 ${DESK.top}v-150`, 6);
    Pt.shape(deskG, 'path', { d: `M135 ${DESK.top - 150}l40-66 40 66Z` }, YEL, { lineW: 3 });
    const tuanG = s('g', {}, wsvg);
    const tuan = pawn(Pt, tuanG, 'tuan', { k: PK, crown: true, phones: true });
    const lap = device(Pt, wsvg, 'laptop', DESK.x, DESK.top, 330);
    // (his game's kill emblem is out of it, big over the film, from the opening's fifth until it is back: emblem.js)
    const lapScreen = screenOf(lap.screen, lap.sw, lap.sh, ['shooter'], L, { shooter: { lift: [[EMBLEM_OUT.open[0], EMBLEM_OUT.open[2]]], inset: 8, close: true } });
    Pt.shape(wsvg, 'rect', { x: 110, y: DESK.top - 14, width: 580, height: 28, rx: 9 }, '#F5A66B', { lineW: 3 });
    Pt.stroke(wsvg, `M150 ${DESK.top + 14}v170M650 ${DESK.top + 14}v170`, 7);
    const couchG = s('g', {}, wsvg);
    couch(Pt, couchG, { ...COUCH, seatY: SEAT_Y, ...COUCH_C });
    const pawnG = s('g', {}, wsvg);
    const pawns = {};
    for (const who of ARRIVE) pawns[who] = pawn(Pt, pawnG, who, { k: PK, phones: true });
    const late = pawn(Pt, pawnG, 'yuan', { k: PK, phones: true, colour: LATE.colour });
    // their own devices on their laps
    const devG = s('g', {}, wsvg);
    const LAPDEV = { dian: ['laptop', 150, 1002], yuan: ['phoneL', 112, 992], cong: ['tablet', 150, 1002] };
    const devs = {};
    for (const who of ARRIVE) {
      const [kind, w, y] = LAPDEV[who];
      const g = s('g', {}, devG);
      const d = device(Pt, g, kind, 0, 0, w);
      devs[who] = { g, d, y, scr: screenOf(d.screen, d.sw, d.sh, [...new Set(SCREENS[who].map(x => x[1]))], L) };
    }
    // the popcorn of the together card, on the couch between 阿点 and 小圆
    const corn = s('g', {}, wsvg);
    const CORN = [1311, SEAT_Y - 6];
    for (const [x, y, r] of [[-22, -66, 13], [-6, -74, 14], [12, -70, 13], [24, -62, 11], [-14, -58, 12], [6, -60, 12]]) Pt.shape(corn, 'circle', { cx: x, cy: y, r }, '#FFF6D8', { lineW: 2.6 });
    const CORN_P = [CORN[0], CORN[1] - 85];
    // the page goes above the ink while it grows out of his screen and flies to the wall
    const pageHigh = h('div', { class: 'abs' }, cam);
    // the burst's waves and its confetti, behind Piika springing out of the window
    const fxBack = frameSvg(cam, 'pointer-events:none');
    // Piika, over the page and the ink
    const psvg = frameSvg(cam, 'pointer-events:none');
    const pk = piika(Pt, s('g', {}, psvg), { k: 1, body: PAPER });
    // its headset for the voice card, on its body (piika's root, squash, lean: S-kit/cast.js), like the pawns' own
    const pkPhones = s('g', { transform: 'translate(-160 -292)' }, pk.g.firstChild.firstChild.firstChild);
    Pt.stroke(pkPhones, 'M30 128C30 14 290 14 290 128', 14, Pt.line);
    for (const x of [12, 272]) Pt.shape(pkPhones, 'rect', { x, y: 112, width: 36, height: 74, rx: 18 }, '#FF48B0', { lineW: 9 });
    Pt.stroke(pkPhones, 'M30 182Q38 236 90 238', 9, Pt.line);
    s('circle', { cx: 98, cy: 238, r: 13, fill: Pt.line }, pkPhones);
    // its mitts for covering its eyes in the remote card: two round mitts in its own hands' dress (cast.js) with its
    // body's pink plate, no thumb and no finger
    const mitts = s('g', {}, psvg);
    const mittEls = [1, -1].map(() => {
      const g = s('g', {}, mitts), [rx, ry] = MITT_P.r;
      s('ellipse', { cx: MITT_P.plate[0], cy: MITT_P.plate[1], rx, ry, fill: PINK, opacity: 0.28, style: 'mix-blend-mode:multiply' }, g);
      s('ellipse', { rx, ry, fill: PAPER, stroke: Pt.line, 'stroke-width': 9 }, g);
      return g;
    });
    // the popcorn's tub in front of it (it sits in the popcorn in the together card) and the kernel in its hand
    const cornFront = s('g', {}, psvg);
    for (const [x, y, r] of CORN_FRONT) Pt.shape(cornFront, 'circle', { cx: x, cy: y, r }, '#FFF6D8', { lineW: 2.6 });
    Pt.shape(cornFront, 'path', { d: 'M-34-60H34L26 0H-26Z' }, PAPER, { lineW: 3.2 });
    for (const x of [-20, 0, 20]) s('path', { d: `M${x - 6} -58h12l-2 56h-8Z`, fill: '#FF5A5F', opacity: 0.85 }, cornFront);
    const kernel = s('g', {}, psvg);
    Pt.shape(kernel, 'circle', { cx: 0, cy: 0, r: 8 }, '#FFF6D8', { lineW: 2.4 });
    // ---------------------------------------------------------- doodles and effects in the world
    const fx = frameSvg(cam, 'pointer-events:none');
    // the tomato and its splat
    const tomato = s('g', {}, fx);
    s('circle', { r: 30, fill: '#FF4B3E' }, tomato); s('path', { d: 'M-12 -26l12 8 12-8-6 12h-12Z', fill: '#3CC47C' }, tomato);
    const splat = s('g', {}, fx);
    s('path', { d: 'M-50 -10C-60 -44-20-60 0-48S56-52 54-14 40 40 10 34-44 40-50-10Z', fill: '#FF4B3E', opacity: 0.92 }, splat);
    for (const [x, y, r] of [[-60, 20, 9], [58, 26, 7], [-20, 50, 8], [30, 58, 6], [64, -30, 6]]) s('circle', { cx: x, cy: y, r, fill: '#FF4B3E' }, splat);
    const drips = Array.from({ length: 10 }, () => s('circle', { r: 7, fill: '#FF4B3E' }, fx));
    const dripSpray = spray(41, 10, { x: HEAD('cong')[0], y: HEAD('cong')[1], dir: -90, cone: 220, speed: [300, 700], g: 1800, drag: 1.6, life: 0.9 });
    // 大聪明's sweat while his fighter hangs on a sliver
    const sweat = [0, 1].map(() => s('path', { d: 'M0-16C5-7 9-2 9 3A9 9 0 0 1-9 3C-9-2-5-7 0-16Z', fill: '#BFE3FF', stroke: BLUE, 'stroke-width': 3.5 }, fx));
    // the speaking rings of the voice card: the product's live green
    const rings = ['dian', 'yuan', 'cong', 'late'].map(who => ({ who, els: [0, 1].map(() => s('circle', { r: 10, fill: 'none', stroke: UI.live, 'stroke-width': 6 }, fx)) }));
    // the burst's wave out of Piik's window
    const waves = [[BLUE, WAVE.w[0], 0], [YEL, WAVE.w[1], 0], [PINK, WAVE.w[2], 0.05]].map(([stroke, sw, lag]) => ({ lag, sw, el: s('circle', { cx: DOCKC[0], cy: DOCKC[1], r: 1, fill: 'none', stroke }, fxBack) }));
    // 大聪明's controller (its colour: whoever holds it) and the control mark on his fight's tile
    const padG = s('g', {}, fx);
    const padBody = 'M-34-10Q-34-22-20-22H20Q34-22 34-10L40 14Q42 26 31 26Q24 26 20 16H-20Q-24 26-31 26Q-42 26-40 14Z';
    s('path', { d: padBody, fill: MIS, transform: 'translate(4 4)' }, padG);
    const padFill = s('path', { d: padBody, fill: PAWN.cong, stroke: BLUE, 'stroke-width': 4, 'stroke-linejoin': 'round' }, padG);
    s('path', { d: 'M-22-6h12M-16-12v12', stroke: PAPER, 'stroke-width': 5, 'stroke-linecap': 'round' }, padG);
    for (const [x, y] of [[14, -4], [24, -10]]) s('circle', { cx: x, cy: y, r: 4.2, fill: PAPER }, padG);
    const mark = s('g', {}, fx);
    s('circle', { r: 40, fill: MIS, transform: 'translate(5 5)' }, mark);
    const markFill = s('circle', { r: 40, fill: PAWN.cong, stroke: PAPER, 'stroke-width': 5 }, mark);
    const markPad = s('g', { transform: 'scale(0.62)' }, mark);
    s('path', { d: padBody, fill: PAPER }, markPad);
    // 阿点's pointer: purple with her name (the product's remote pointer), and the rings of her clicks
    const ptrG = s('g', {}, fx);
    s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: MIS, transform: `translate(5 5) scale(${PTR.k})` }, ptrG);
    s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: PAWN.dian, stroke: '#FFFFFF', 'stroke-width': 1.6, 'stroke-linejoin': 'round', transform: `scale(${PTR.k})` }, ptrG);
    const ptrRing = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 8 }, fx);
    // a tap's ring (小圆's pause, the late friend's click into the voice)
    const tapRing = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 8 }, fx);
    const pkRing = s('circle', { r: 10, fill: 'none', stroke: UI.live, 'stroke-width': 7 }, fx);
    const over = h('div', { class: 'abs' }, cam);
    Object.assign(over.style, { width: FW + 'px', height: FH + 'px', pointerEvents: 'none' });
    const ptrTag = box(over, 0, 0, null, PTR.h, { display: 'flex', alignItems: 'center', padding: `0 ${PTR.pad}px`, background: PAWN.dian, color: '#fff', borderRadius: '22px', font: `800 ${PTR.tag}px ${F.ui}`, boxShadow: `6px 6px 0 ${MIS}`, whiteSpace: 'nowrap', transformOrigin: '0 0' }, L.names.dian);
    // the paper plane, the three home cards and the flash: screen space, above the world
    const top = h('div', { class: 'abs' }, root);
    Object.assign(top.style, { width: FW + 'px', height: FH + 'px', pointerEvents: 'none' });
    const cards = ARRIVE.map((who, i) => {
      const el = box(top, 0, 0, CARD.w, CARD.h, { background: PAPER, padding: '7px', boxSizing: 'border-box', borderRadius: '6px', boxShadow: `8px 8px 0 ${MIS}`, transformOrigin: '50% 50%' });
      const sv = s('svg', { width: CARD.w - 14, height: CARD.h - 14, viewBox: '0 -300 440 330', preserveAspectRatio: 'xMidYMid slice', style: 'display:block;border-radius:3px;overflow:hidden' }, el);
      const cp = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
      const hm = home(cp, s('g', {}, sv), who);
      const lit = s('g', {}, hm.dev.screen);
      const mini = MINI(lit, hm.dev.sw, hm.dev.sh);
      const tapC = s('circle', { cx: hm.dev.sx + hm.dev.sw / 2, cy: hm.dev.sy + hm.dev.sh / 2, r: 10, fill: 'none', stroke: PINK, 'stroke-width': 8 }, sv);
      box(el, CARD.w / 2 - 60, -22, 120, 36, { background: YEL, opacity: '0.85', transform: `rotate(${[-4, 3, -2][i]}deg)`, mixBlendMode: 'multiply' });
      return { el, sv, cp, hm, lit, mini, tapC, who };
    });
    const fxTop = frameSvg(top);
    const flash = box(top, 0, 0, FW, FH, { background: GLOW_BG, zIndex: 2 });
    const planes = [0, 1, 2, 3].map(() => {
      const g = s('g', {}, fxTop);
      s('path', { d: 'M-34 6 30-18 4 22Z', fill: MIS, transform: 'translate(5 5)' }, g);
      s('path', { d: 'M-34 6 30-18 4 22Z', fill: PAPER, stroke: BLUE, 'stroke-width': 4, 'stroke-linejoin': 'round' }, g);
      s('path', { d: 'M-34 6 30-18-6 10Z', fill: '#DDE6FF', stroke: BLUE, 'stroke-width': 3, 'stroke-linejoin': 'round' }, g);
      // (its number, tiny)
      s('text', { x: 4.4, y: 12, 'font-family': F.brand, 'font-size': 7, 'font-weight': 800, fill: BLUE, 'text-anchor': 'middle', transform: 'rotate(-39 4.4 12)', text: L.pic.plane }, g);
      return g;
    });
    const hitBursts = ARRIVE.map((who, i) => ({ sp: spray(80 + i, 10, { dir: -90, cone: 260, speed: [250, 600], g: 900, drag: 2.4, life: 0.6 }), els: Array.from({ length: 10 }, (_, k) => s('path', { d: 'M0-10 3-3 10 0 3 3 0 10-3 3-10 0-3-3Z', fill: SPARKS[k % 3] }, fxTop)) }));
    // the confetti of the burst, the fifth and her K.O.
    const CONF = ['#FF5A5F', '#FFD23F', '#4D7CFE', '#3CC47C', '#FF8A3D', '#B57CEB'];
    const confetti = (n, seed, opts, parent = fx) => ({ sp: spray(seed, n, opts), els: Array.from({ length: n }, (_, k) => (k % 3
      ? s('rect', { x: -10, y: -6, width: 20, height: 12, rx: 3, fill: CONF[k % 6] }, parent)
      : s('path', { d: 'M0-14 4-4 14 0 4 4 0 14-4 4-14 0-4-4Z', fill: YEL, stroke: BLUE, 'stroke-width': 3, 'stroke-linejoin': 'round' }, parent))) });
    const BLOWS = [
      // (the burst's: a dozen pieces out of the window, gone within half a second, sized for the close camera)
      { t0: T.blast, ...confetti(12, 73, { x: DOCKC[0], y: DOCKC[1], dir: -90, cone: 220, speed: [240, 480], g: 500, drag: 2.4, life: 0.4, size: [0.32, 0.46] }, fxBack) },
      // the fifth: confetti thrown up over the couch
      { t0: T.fifth, until: FIFTH_OUT, ...confetti(44, 74, { x: SEAT.yuan, y: 760, dir: -90, cone: 160, speed: [900, 2000], g: 1500, drag: 1.7, life: 1.8, size: [1, 1.7] }) },
      // her K.O.
      { t0: T.ko2, ...confetti(26, 75, { x: SEAT.dian, y: 760, dir: -90, cone: 140, speed: [700, 1600], g: 1500, drag: 1.7, life: 1.4, size: [0.9, 1.4] }) },
    ];
    // sparkles round a head
    const twinkleEls = Array.from({ length: 12 }, () => s('path', { d: 'M0-15 4-4 15 0 4 4 0 15-4 4-15 0-4-4Z', fill: YEL, stroke: BLUE, 'stroke-width': 3, 'stroke-linejoin': 'round' }, fx));

    // ---------------------------------------------------------- acting
    const STAGE = () => ui2w(...pg.at('shooter', 0));
    /** 小圆's camera picture on the wall once it has landed beside his game. */
    const HERS = () => ui2w(...pg.at('pier', T.phoneUp + 0.3));
    function actTuan(t) {
      if (t < T.blast) return openTuan(t);
      const p = { x: TUAN[0], y: TUAN[1], s: 1, sy: 1 + 0.014 * Math.sin(TAU * t / 2.1), lean: 0, tilt: 0, eyes: 'dot', look: [0, 3], mouth: 'smile', mo: 0.5, crownY: 0, crownR: 0, hx: 0, hy: 0, hands: null, phones: false };
      const stage = lookAt(...TUAN_HEAD, ...STAGE());
      if (t < B.watch) {
        // the burst lifts him; then his eyes follow the page, the plane, the cards and each friend landing
        const yj = bump(t, B.arrive, 0.45);
        if (yj > 0) { p.y -= 70 * yj; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.crownY = -30 * yj; }
        else {
          p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.6;
          let tgt = STAGE();
          if (t >= T.plane && t < T.planeHit[2]) tgt = [1300, 500];
          else if (t >= T.planeHit[2] && t < T.seat[0]) tgt = [SEAT.yuan, CARD.y];
          else if (t >= T.seat[0] && t < T.wave) tgt = [SEAT[ARRIVE[Math.min(2, T.seat.filter(x => t >= x).length - 1)]] || SEAT.dian, 860];
          p.look = lookAt(...TUAN_HEAD, tgt[0], tgt[1]);
          const wv = bump(t, T.wave, 0.36);
          if (wv > 0) { p.y -= 50 * wv; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; }
          // the invitation copied: he takes the folded plane in his raised hand, winds up and throws it himself
          if (t >= T.copied && t < T.plane + 0.2) {
            const take = E.out3(prog(T.copied, T.copied + PLANE.fold, t)), wind = E.io2(prog(T.copied + PLANE.fold, T.plane, t)), fling = bump(t, T.plane - 0.03, 0.2);
            p.hands = { R: [lerp(40, 60, take) - 18 * wind + 46 * fling, lerp(-70, -150, take) + 16 * wind - 36 * fling] };
            p.lean = -7 * wind + 12 * fling; p.eyes = t < T.plane ? 'happy' : 'spark'; p.mouth = 'grin'; p.mo = 0.8;
            p.look = lookAt(...TUAN_HEAD, ...(t < T.plane ? ui2w(...pg.at('copy')) : [1300, 420]));
          }
        }
        p.sy *= landSq(t, B.arrive + 0.45, 0.18, 0.3, 3.4);
      } else if (t < B.multi) {
        // playing on: in at his screen, a grin at the danmaku; the fifth: he leaps with the couch, then bounces; after
        // 小圆's phone bar her camera's picture lands beside his game: a hop
        p.look = [0, 3.4]; p.eyes = 'dot'; p.mouth = 'smile';
        if (t >= T.jeer) { p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.7; }
        if (t >= T.fifth - 0.35 && t < T.fifth) { p.eyes = 'wide'; p.mouth = 'o'; p.hy = 4; }
        if (t >= B.phone) {
          // (her gull staring into the lens: he laughs)
          p.look = lookAt(...TUAN_HEAD, ...HERS()); p.eyes = 'happy'; p.mouth = 'smile'; p.mo = 0.6;
          const j = bump(t, T.phoneUp, 0.4);
          if (j > 0) { p.y -= 50 * j; p.mouth = 'grin'; p.mo = 1; }
          if (t >= T.phoneUp) { p.mouth = 'grin'; p.mo = 1; p.y -= 7 * Math.abs(Math.sin((t - T.phoneUp) * 17)); }
        } else if (t >= T.fifth) {
          const j = bump(t, T.fifth, 0.5);
          p.y -= 110 * j; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.look = stage;
          p.crownY = -60 * bump(t, T.fifth, 0.6); p.crownR = 360 * E.out2(prog(T.fifth, T.fifth + 0.6, t));
          p.hands = { L: [-44, -130], R: [44, -130] };
          p.sy *= landSq(t, T.fifth + 0.5, 0.2, 0.3, 3.4);
          if (t >= T.fifth + 0.5) p.y -= 18 * Math.max(0, Math.sin(TAU * (t - T.fifth) * 2));
        }
      } else if (t < B.remote) {
        // the shares: he watches them come in, and 大聪明's fight open big
        p.look = stage; p.eyes = t >= T.focusClick - 0.4 && t < T.focusClick + 0.3 ? 'wide' : 'happy'; p.mouth = 'smile';
      } else if (t < B.together) {
        // her takeover: he watches; the K.O.: he cheers; the sulk: he laughs; then the tomato from his desk
        p.look = stage; p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.5;
        if (t >= T.ko2) { p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.y -= 60 * bump(t, T.ko2, 0.4); if (t < T.ko2 + 0.8) p.hands = { L: [-44, -126], R: [44, -126] }; }
        if (t >= T.sulk) { p.look = lookAt(...TUAN_HEAD, ...HEAD('cong')); p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.6; p.hands = null; }
        if (t >= T.laugh) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1; p.y -= 12 * Math.abs(Math.sin((t - T.laugh) * 13)); }
        // the throw: wind up, let go on T.tomato
        if (t >= T.tomato - 0.35 && t < T.tomato + 0.35) {
          const wind = bump(t, T.tomato - 0.35, 0.35), fling = bump(t, T.tomato, 0.35);
          p.hands = { R: [lerp(44, 70, wind) - 30 * fling, lerp(-60, -140, wind) + 40 * fling] }; p.lean = -8 * wind + 10 * fling;
          p.eyes = 'squeeze'; p.mouth = 'grin';
        }
        if (t >= T.splat) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1; p.y -= 16 * Math.abs(Math.sin((t - T.splat) * 12)); }
      } else {
        // the cartoon and the voice: watching his screen, at ease; his own headset on first
        p.look = [0, 3.4]; p.eyes = 'happy'; p.mouth = 'smile';
        if (t >= T.join) p.y -= 30 * bump(t, T.join + 0.1, 0.35);
        putOn(p, t, JOIN.tuan, false);
      }
      p.blink = blinkAt(t, [B.arrive + 1.6, B.link + 1.5, T.seat[2] + 0.9, T.back2 + 0.3, B.multi + 0.75, T.hand + 0.2, B.together + 0.55]);
      return p;
    }
    /** A friend's laugh: squeezed eyes, the mouth wide open, shaking. */
    const laugh = (p, u, i, k = 1) => {
      p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1;
      p.y -= 16 * k * Math.abs(Math.sin(u * 13 + i)); p.lean = 7 * k * Math.sin(u * 17 + i * 2);
    };
    /** The whole couch's leap on the fifth headshot (and on her K.O.), hands up, landing together. */
    const leap = (p, t, t0, i, hgt) => {
      const j = bump(t, t0 + i * 0.03, 0.5);
      p.y -= hgt * j; if (j > 0.1) p.hands = { L: [-42, -132], R: [42, -132] };
      p.sy *= landSq(t, t0 + i * 0.03 + 0.5, 0.22, 0.3, 3.4);
      return j;
    };
    function actFriend(who, t) {
      const i = ARRIVE.indexOf(who), sx = SEAT[who], tIn = T.seat[i];
      const [hx, hy] = HEAD(who);
      const p = { x: sx, y: SEAT_Y, s: 1, sy: 1 + 0.014 * Math.sin(TAU * (t / 2.1 + i * 0.27)), lean: 0, tilt: 0, eyes: 'dot', look: [0, -1], mouth: 'smile', mo: 0.5, hands: null, hx: 0, hy: 0, show: true, phonesY: 0, phones: who === 'cong' };
      if (t < tIn - 0.44) return { show: false };
      if (t < tIn) {
        // pulled out of the card, down onto the seat
        const [x, y, vy] = hop(t, tIn - 0.44, tIn, [sx, CARD.y + 40], [sx, SEAT_Y], 120);
        return { ...p, x, y, s: lerp(0.5, 1, E.out3(prog(tIn - 0.44, tIn - 0.2, t))), sy: 1 + clamp(Math.abs(vy) / 2600, 0, 0.25), eyes: 'wide', mouth: 'o', mo: 0.8 };
      }
      p.sy *= landSq(t, tIn, 0.26, 0.3, 3.4);
      if (t - tIn < 0.5) { p.eyes = t - tIn < 0.25 ? 'squeeze' : 'happy'; p.mouth = 'grin'; p.mo = 0.7; }
      const stage = lookAt(hx, hy, ...STAGE()), atTuan = lookAt(hx, hy, ...TUAN_HEAD), atCong = lookAt(hx, hy, ...HEAD('cong'));
      p.look = t >= T.wave ? stage : atTuan;
      const wv = bump(t, T.wave + i * 0.05, 0.36);
      if (wv > 0) { p.y -= 60 * wv; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.phonesY = 10 * wv; }
      if (t >= B.cheer && t < B.multi) {
        // the cheer: eyes on his share, egging him on; the fifth: the whole couch up in the air, then on the beats
        p.look = stage; p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.6;
        if (t >= T.jeer && t < T.fifth - 0.3) { p.y -= 10 * Math.abs(Math.sin((t - T.jeer) * 9 + i)); if (who !== 'yuan') p.hands = { R: [40, lerp(-60, -100, Math.abs(Math.sin((t - T.jeer) * 9 + i)))] }; }
        if (t >= T.fifth - 0.3 && t < T.fifth) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.8; p.hy = -4; }
        if (t >= T.fifth && t < B.phone) {
          leap(p, t, T.fifth, i, 130); p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1;
          if (t >= T.fifth + 0.5) { p.eyes = 'happy'; p.y -= 24 * Math.max(0, Math.sin(TAU * (t - T.fifth) * 2 + i)); p.hands = { L: [-44, -116], R: [44, -116] }; }
        }
        if (t >= B.phone) {
          // 小圆's camera picture landing beside his game, a gull landing in front of her lens: she leaps with her arms
          // up; the others burst out laughing, shaking, hands on their tummies
          p.look = lookAt(hx, hy, ...HERS()); p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.6;
          if (who === 'yuan' && t >= T.phoneUp) { leap(p, t, T.phoneUp, 0, 120); p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.hands = { L: [-44, -128], R: [44, -128] }; }
          else if (t >= T.phoneUp) {
            const j = bump(t, T.phoneUp + i * 0.04, 0.4), q = t - T.phoneUp;
            p.y -= 40 * j + 8 * Math.abs(Math.sin(q * 17 + i)); p.lean = 5 * Math.sin(q * 9 + i * 2);
            p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 1; p.hands = { L: [-30, -40], R: [30, -40] };
          }
        }
      }
      if (t >= B.multi && t < B.remote) {
        // all four sharing: each at the stage; 大聪明 losing his fight, sweating over his controller; 阿点 leans in to
        // tap his fight open big
        p.look = stage; p.eyes = 'happy'; p.mouth = 'smile';
        if (who === 'cong' && t >= PAD.from) { p.hands = { L: [-26, -44], R: [26, -44] }; if (t >= T.focusClick - 0.2) { p.eyes = 'wide'; p.mouth = 'wavy'; p.hy = 4; p.lean = -3 + 2 * Math.sin(t * 31); } }
        if (who === 'dian' && t >= T.focusClick - 0.45 && t < T.focusClick + 0.3) { p.lean = 6 * bump(t, T.focusClick - 0.45, 0.75); p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.7; }
      }
      if (t >= B.remote && t < B.together) {
        p.look = stage; p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.4;
        if (who === 'cong') {
          // his fighter on a sliver: sweating over his controller; asked, he holds it out to her; once she has it his
          // hands go up; the K.O.; his sulk
          p.eyes = 'wide'; p.mouth = 'wavy'; p.hy = 4; p.lean = -3; p.hands = { L: [-26, -44], R: [26, -44] };
          if (t >= T.hand + 0.15 && t < T.letGo) { p.look = lookAt(hx, hy, ...HEAD('dian')); p.eyes = 'wide'; }
          if (t >= T.letGo && t < T.take) {
            const out = E.out3(prog(T.letGo, T.letGo + PAD.out, t));
            p.hands = { L: [lerp(-26, -78, out), lerp(-44, -70, out)], R: [lerp(26, -46, out), lerp(-44, -74, out)] };
            p.lean = -8 * out; p.look = lookAt(hx, hy, ...HEAD('dian')); p.eyes = 'happy'; p.mouth = 'wavy'; p.blush = 1;
          }
          if (t >= T.take) {
            const up = spring(t - T.take, 0.5, 3.2) * (1 - E.io2(prog(T.combo[0] - 0.1, T.combo[0] + 0.2, t)));
            p.hands = { L: [-46, lerp(-40, -118, up)], R: [46, lerp(-40, -118, up)] }; p.eyes = 'happy'; p.mouth = 'wavy'; p.tilt = 6 * up; p.blush = 1;
          }
          if (t >= T.ko2) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.9; p.hands = null; p.sy *= 1 - 0.06 * ring(t, T.ko2, 1, 0.4, 4); }
          if (t >= T.sulk) {
            // 没你帮忙我也能赢！: tsundere whip-turn away from 阿点, arms crossed, cheeks puffed & bright red
            const sq = t - T.sulk;
            const whip = E.out3(clamp(sq / 0.14));
            const huff = bump(t, T.sulk, 0.24);
            p.look = [lerp(-2.5, 5.4, whip), -0.4]; p.eyes = 'squeeze'; p.mouth = 'wavy'; p.blush = 1;
            p.tilt = 13 * whip + 3.2 * Math.sin(sq * 22) * Math.exp(-sq * 3.2);
            p.lean = 7 * whip;
            p.sx *= 1 + 0.08 * huff + 0.03 * whip;
            p.sy *= 1 - 0.05 * huff;
            p.hands = { L: [22, -68], R: [-28, -72] };
            p.y -= 20 * huff;
          }
          if (t >= T.tomato - 0.1 && t < T.splat) { p.look = lookAt(hx, hy, ...TUAN_HEAD); p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.8; p.hands = null; p.tilt = 0; }
          if (t >= T.splat) {
            p.hands = null; p.tilt = 0; p.lean = 0; p.eyes = 'squeeze'; p.mouth = 'wavy';
            p.sy *= 1 - ring(t, T.splat, 0.22, 0.3, 3.4);
            if (t >= T.splat + 0.45) laugh(p, t - T.splat, i);
          }
        } else {
          if (who === 'dian' && t >= T.hand) { p.eyes = 'happy'; p.mouth = 'smile'; p.mo = 0.7; p.look = lookAt(hx, hy, ...HEAD('cong')); }
          if (who === 'dian' && t >= T.take && t < T.sulk) { p.hands = { L: [-26, -44], R: [26, -44] }; p.look = stage; }
          if (who === 'dian' && t >= T.combo[0] - 0.1 && t < T.ko2) { p.eyes = 'dot'; p.mouth = 'flat'; p.lean = 3 * Math.sin((t - T.combo[0]) * 30); }
          if (t >= T.ko2) { leap(p, t, T.ko2, i, who === 'dian' ? 110 : 70); p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; }
          if (t >= T.sulk) { p.look = atCong; p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.6; }
          if (t >= T.laugh) laugh(p, t - T.laugh, i);
          if (t >= T.tomato - 0.1 && t < T.splat) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.8; }
          if (t >= T.splat) laugh(p, t - T.splat, i);
        }
      }
      if (t >= B.together && t < B.voice) {
        // the cartoon together, 小圆's share: her tap starts it; her tap pauses every screen at once; her tap plays it on
        p.look = stage; p.eyes = 'happy'; p.mouth = 'smile'; p.mo = 0.6;
        if (t >= T.pause && t < T.play) { p.look = who === 'yuan' ? [0, 3.4] : lookAt(hx, hy, ...HEAD('yuan')); p.eyes = 'dot'; p.mouth = 'o'; p.mo = 0.3; }
        if (who === 'yuan') for (const tp of [T.film, T.pause, T.play]) if (t >= tp - 0.2 && t < tp + 0.2) { p.hands = { R: [16, lerp(-34, -44, bump(t, tp - 0.2, 0.4))], L: [-26, -34] }; p.look = [0, 3.4]; }
        if (t >= T.play) { p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.6; p.y -= 14 * bump(t, T.play + i * 0.05, 0.3); }
      }
      if (t >= B.voice) {
        // each puts a headset on, one after another; talking in turns, a speaking ring round whoever talks; the late
        // friend: all wave
        p.look = lookAt(hx, hy, ...[LATE.x, SEAT_Y - 139]); p.eyes = 'happy'; p.mouth = 'smile';
        if (t < T.join) p.look = atCong;
        putOn(p, t, JOIN[who], who === 'cong');
        if (talking(who, t)) { p.mouth = Math.sin(t * 28) > 0 ? 'grin' : 'o'; p.mo = 0.7; p.eyes = 'happy'; }
        if (t >= T.join + 0.1 && t < T.join + 0.9) { const w2 = Math.sin((t - T.join) * 22); p.hands = { R: [44 + 10 * w2, -118] }; p.eyes = 'spark'; p.mouth = 'grin'; }
      }
      if (who === 'yuan' && !p.hands) p.hands = { L: [-26, -34], R: [26, -34] };
      p.blink = blinkAt(t, [T.seat[2] + 1.1, T.back2 + 0.8, B.multi + 1.0, T.hand + 0.4, B.together + 0.85, B.voice + 0.9].map(b => b + i * 0.13 + (i === 2 ? 0.4 : 0)));
      return p;
    }
    function actLate(t) {
      if (t < T.join) return { show: false };
      const pop = spring(t - T.join, 0.45, 3.4);
      const p = { x: LATE.x, y: SEAT_Y, s: Math.max(0.01, pop), sy: landSq(t, T.join + 0.12, 0.2, 0.3, 3.4), eyes: 'spark', mouth: 'grin', mo: 0.9, look: [3.4, -0.5], phones: true };
      if (t >= T.join + 0.1 && t < T.join + 0.9) { const w2 = Math.sin((t - T.join) * 22); p.hands = { R: [44 + 10 * w2, -118] }; }
      if (t >= T.join + 0.9) { p.eyes = 'happy'; p.mouth = talking('late', t) ? (Math.sin(t * 28) > 0 ? 'grin' : 'o') : 'smile'; }
      return p;
    }
    /** Piika: out of Piik's window in the burst, onto the couch's arm; it looks at whatever matters and reacts with the room. */
    const PIIKA_BLINKS = [5.4, 7.3, 9.1, 12.4, 14.0, 16.2, 18.7, 22.6, 25.0, 27.0];
    /** What Piika looks at from the desk (room px): the page on its way to the wall, then the said line's corner. */
    const PIIKA_PAGE = [1150, 420], PIIKA_WORDS = [300, 140];
    const pLook = (x, y, px, py, sc) => { const dx = x - px, dy = y - (py - 120 * sc), d = Math.hypot(dx, dy) || 1; return [(dx / d) * 16, (dy / d) * 12]; };
    function actPiika(t) {
      const p = { x: PARM[0], y: PARM[1], s: PARM_K, sy: 1, lean: 0, eyes: 'dot', look: [12, -10], mouth: 'smile', mo: 1, antenna: 0, spark: 0, hands: null };
      if (t < T.piikaOut) return { show: false };
      if (t < P_UP) {
        const q = E.out3(prog(T.piikaOut, P_UP, t));
        return { ...p, x: lerp(DOCK_PK[0], P_TOP[0], q), y: lerp(DOCK_PK[1], P_TOP[1], q), s: lerp(P_SMALL, P_BIG, q), sy: lerp(1.35, 1.1, q), eyes: 'wide', mouth: 'grin', spark: 1, antenna: 26 * Math.sin(t * 70), r: 6 };
      }
      if (t < P_LAND) {
        const [x, y] = hop(t, P_UP, P_LAND, P_TOP, PDESK, 30), q = prog(P_UP, P_LAND, t);
        return { ...p, x, y, s: lerp(P_BIG, PDESK_K, E.in2(q)), sy: 1.14, eyes: 'wide', mouth: 'grin', spark: 1 - 0.6 * q, antenna: 16 * Math.sin(t * 50), r: 6 - 10 * q };
      }
      const hop0 = T.piikaArm - 0.45;
      if (t < hop0) {
        // on the desk it stays put, so that the words and the page have the eye: it lands, watches the page fly up to
        // the wall, then looks at the words at the upper left, with one blink
        p.x = PDESK[0]; p.y = PDESK[1]; p.s = PDESK_K;
        p.sy = landSq(t, P_LAND, 0.3, 0.3, 3.4);
        p.antenna = ring(t, P_LAND, 18, 0.25, 3);
        if (t < P_LAND + 0.15) { p.eyes = 'squeeze'; p.mouth = 'grin'; }
        else if (t < PAGE.fly[1] + 0.05) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.6; p.look = pLook(...PIIKA_PAGE, PDESK[0], PDESK[1], PDESK_K); }
        else { p.look = pLook(...PIIKA_WORDS, PDESK[0], PDESK[1], PDESK_K); p.blink = blinkAt(t, [PAGE.fly[1] + 0.2]); }
        return p;
      }
      if (t < T.piikaArm) {
        const [x, y] = hop(t, hop0, T.piikaArm, PDESK, PARM, 170);
        return { ...p, x, y, s: lerp(PDESK_K, PARM_K, prog(hop0, T.piikaArm, t)), sy: 1.12, lean: 10, eyes: 'happy', mouth: 'grin', antenna: -10 };
      }
      const [px, py] = PARM, sc = PARM_K;
      const look = (x, y) => pLook(x, y, px, py, sc);
      const bp = beatPulse(t);
      p.sy = landSq(t, T.piikaArm, 0.24, 0.3, 3.4) * (1 - 0.035 * bp);
      p.antenna = ring(t, T.piikaArm, 16, 0.3, 3) + 6 * bp + 3 * Math.sin(t * 2.3);
      if (t < T.piikaArm + 0.35) { p.eyes = 'squeeze'; p.mouth = 'grin'; }
      let tgt = STAGE();
      if (t >= T.linkClick - 0.2 && t < T.plane) tgt = ui2w(...pg.at(t < T.copyClick - 0.1 ? 'link' : 'copy'));
      else if (t >= T.plane && t < T.planeHit[2]) tgt = [lerp(1300, SEAT.cong, prog(T.plane + PLANE_SPLIT, T.planeHit[2], t)), lerp(400, CARD.y, prog(T.plane + PLANE_SPLIT, T.planeHit[2], t))];
      else if (t >= T.planeHit[2] && t < T.wave) tgt = [SEAT[ARRIVE[clamp(T.seat.filter(x => t >= x - 0.3).length - 1, 0, 2)]], 880];
      else if (t >= T.sulk && t < B.together) tgt = HEAD('cong');
      else if (t >= B.voice) tgt = [LATE.x, SEAT_Y - 139];
      p.look = look(...tgt);
      const b1 = bump(t, T.wave, 0.34);
      if (b1 > 0) { p.y -= 40 * b1; p.eyes = 'wink'; p.mouth = 'grin'; p.antenna = ring(t, T.wave, 14, 0.3, 3); }
      for (const tl of T.pageLit) { const b2 = bump(t, tl, 0.22); if (b2 > 0) { p.y -= 16 * b2; p.eyes = 'happy'; p.mouth = 'grin'; } }
      for (const ts of T.seat) if (t >= ts && t < ts + 0.3) { p.eyes = 'happy'; p.mouth = 'grin'; p.sy *= landSq(t, ts, 0.1, 0.3, 3.4); }
      if (t >= T.plane && t < T.plane + 0.4) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.7; }
      // the cheer: wide at the fourth line, a leap with sparks on the fifth, bouncing on the beats after
      if (t >= T.jeer && t < T.fifth) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.y -= 10 * Math.abs(Math.sin((t - T.jeer) * 13)); }
      if (t >= T.fifth && t < B.phone) {
        const j = bump(t, T.fifth, 0.5);
        p.y -= 110 * j; p.eyes = j > 0 ? 'wide' : 'happy'; p.mouth = 'grin'; p.spark = j; p.antenna = ring(t, T.fifth, 20, 0.3, 3);
        if (t >= T.fifth + 0.5) p.y -= 40 * Math.abs(Math.sin(Math.PI * (t - T.fifth) / 0.5));
      }
      // 小圆's camera picture landing beside his game: a hop with its sparks
      if (t >= B.phone && t < B.multi) {
        p.look = look(...HERS());
        const j = bump(t, T.phoneUp, 0.45);
        if (j > 0) { p.y -= 80 * j; p.eyes = 'wide'; p.mouth = 'grin'; p.spark = j; p.antenna = ring(t, T.phoneUp, 18, 0.3, 3); }
      }
      // 全员同屏！: a hop up beside 大聪明's fight as 阿点 taps it open, wide-eyed at his sliver of health; home to the arm
      if (t >= TAP.up && t < TAP.home) {
        const spot = tapSpot();
        if (t < T.focusClick) {
          const [x, y] = hop(t, TAP.up, T.focusClick, PARM, spot, 130), q = prog(TAP.up, T.focusClick, t);
          return { ...p, x, y, s: lerp(PARM_K, TAP.s, q), sy: 1.12, lean: 8, eyes: 'happy', mouth: 'grin', look: [10, -6], antenna: -12 };
        }
        if (t < TAP.off) return { ...p, x: spot[0], y: spot[1], s: TAP.s, sy: landSq(t, T.focusClick, 0.14, 0.3, 3.4), eyes: 'wide', mouth: 'o', mo: 0.8, look: [14, -8], spark: bump(t, T.focusClick, 0.3), antenna: ring(t, T.focusClick, 18, 0.3, 3) };
        const [x, y] = hop(t, TAP.off, TAP.home, spot, PARM, 90), q = prog(TAP.off, TAP.home, t);
        return { ...p, x, y, s: lerp(TAP.s, PARM_K, q), sy: 1.1, lean: -8, eyes: 'happy', mouth: 'grin', antenna: 10 };
      }
      // 打不过？我来！: its hands over its eyes while 大聪明 sweats, watching from the let go, up cheering on her K.O.
      if (t >= B.remote && t < T.letGo + 0.2) {
        // (the hands fly up over its eyes, one slides down for a peek, both drop as she takes over)
        const tr = 3 * Math.sin(t * 38), jump = bump(t, B.remote, 0.28);
        const cover = E.out3(prog(B.remote, B.remote + 0.14, t)) * (1 - E.in2(prog(T.letGo + 0.05, T.letGo + 0.2, t)));
        const peek = bump(t, T.hand + 0.1, 0.32);
        p.y -= 46 * jump; p.sy *= 0.9 + 0.12 * jump; p.lean = -8 + 2.5 * Math.sin(t * 21); p.antenna = 14 * Math.sin(t * 30);
        p.hands = null;
        const mk = lerp(MITT_P.from, 1, cover);
        p.mitts = [[lerp(-130, -36, cover) + tr, lerp(-20, -110, cover), lerp(-30, 18, cover), mk],
          [lerp(130, 36, cover) - tr, lerp(-20, -110, cover) + 62 * peek, lerp(30, -18, cover) - 24 * peek, mk]];
        p.eyes = cover < 0.5 ? 'wide' : peek > 0.3 ? 'dot' : 'closed'; p.mouth = 'o'; p.mo = 0.5;
      } else if (t >= T.letGo + 0.2 && t < T.ko2) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.5; }
      if (t >= T.ko2 && t < T.sulk) {
        const j = bump(t, T.ko2, 0.45), up = 1 - prog(T.ko2 + 0.7, T.ko2 + 0.9, t);
        p.y -= 110 * j; p.eyes = 'happy'; p.mouth = 'grin'; p.spark = j;
        if (up > 0) p.hands = { L: [lerp(-60, -120, up), lerp(120, -100, up), 1.4], R: [lerp(60, 120, up), lerp(120, -100, up), 1.4] };
      }
      if (t >= T.laugh && t < T.tomato) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.y -= 10 * Math.abs(Math.sin((t - T.laugh) * 13)); }
      if (t >= T.tomato && t < T.splat) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.9; p.look = look(...HEAD('cong')); }
      if (t >= T.splat && t < B.together) { p.eyes = 'squeeze'; p.mouth = 'grin'; p.lean = 6 * Math.sin((t - T.splat) * 16) * Math.exp(-(t - T.splat) * 1.5); }
      // 一起追剧！: in the popcorn
      if (t >= B.together && t < CORN_T.home) return cornPiika(t, p);
      if (t >= T.join && t < T.join + 0.6) { p.eyes = 'happy'; p.mouth = 'grin'; p.y -= 30 * bump(t, T.join + 0.05, 0.35); }
      p.blink = blinkAt(t, PIIKA_BLINKS);
      return p;
    }
    /** Beside 大聪明's fight where 阿点's tap opens it (world): in the page's margin left of its tile, at TAP.at on the frame. */
    const tapSpot = () => [MULTI_CAM[0] + (TAP.at[0] - FW / 2) / MULTI_CAM[2], MULTI_CAM[1] + (TAP.at[1] - FH / 2) / MULTI_CAM[2]];
    /**
     * Piika in the popcorn: the hop in and out; a bite every BITE seconds (a kernel up to its mouth, the chomp, the
     * chewing). The pause holds it mid-bite, the kernel at its open mouth, until play.
     */
    function cornPiika(t, p) {
      if (t < CORN_T.in) {
        const [x, y] = hop(t, B.together, CORN_T.in, PARM, CORN_P, 150), q = prog(B.together, CORN_T.in, t);
        return { ...p, x, y, s: lerp(PARM_K, CORN_S, q), sy: 1.12, lean: 10, eyes: 'happy', mouth: 'grin', antenna: -12 };
      }
      if (t >= CORN_T.out) {
        const [x, y] = hop(t, CORN_T.out, CORN_T.home, CORN_P, PARM, 120), q = prog(CORN_T.out, CORN_T.home, t);
        return { ...p, x, y, s: lerp(CORN_S, PARM_K, q), sy: 1.1, lean: -10, eyes: 'happy', mouth: 'grin', antenna: 10 };
      }
      const tc = playing(t), u = ((((tc - BITE0) / BITE) % 1) + 1) % 1;
      const toMouth = u < 0.45 ? E.io2(u / 0.45) : u < 0.5 ? 1 : 1 - E.io2(clamp((u - 0.5) / 0.4));
      const hand = [lerp(74, 34, toMouth), lerp(168, 100, toMouth)];
      const chewing = u >= 0.58 || u < 0.3;
      const q = {
        ...p, x: CORN_P[0], y: CORN_P[1], s: CORN_S, eyes: 'dot', look: pLook(...STAGE(), CORN_P[0], CORN_P[1], CORN_S),
        sy: landSq(tc, CORN_T.in, 0.2, 0.3, 3.4) * (1 + (chewing ? 0.03 * Math.sin(tc * 25) : 0)),
        hands: { R: hand }, antenna: 4 * Math.sin(tc * 9),
        kernel: u < 0.5 ? [CORN_P[0] + (hand[0] - 9) * CORN_S, CORN_P[1] + (hand[1] - 170 - 8) * CORN_S] : null,
      };
      if (u >= 0.5 && u < 0.58) { q.mouth = 'smile'; q.eyes = 'happy'; }
      else if (u >= 0.3) { q.mouth = 'o'; q.mo = lerp(0.5, 1.15, clamp((u - 0.3) / 0.15)); }
      else { q.mouth = Math.sin(tc * 30) > 0 ? 'o' : 'smile'; q.mo = 0.45; }
      return q;
    }
    /** Her pointer (world) at t: from her lap onto 大聪明's fight, round his fighter, jabbing her combo; null when off. */
    const lapDian = [SEAT.dian + 30, 950];
    const fightAt = () => ui2w(...pg.at('fight', B.remote + 0.6));
    const ptrAt = t => {
      if (t >= T.focusClick - 0.45 && t < T.focusClick + 0.4) {
        const F1 = ui2w(...pg.at('fight', T.focusClick - 0.02)), q = E.io3(prog(T.focusClick - 0.45, T.focusClick - 0.08, t));
        const x = lerp(lapDian[0], F1[0] - 20, q), y = lerp(lapDian[1], F1[1] + 10, q) - 60 * Math.sin(Math.PI * q);
        return { x, y, k: spring(t - (T.focusClick - 0.45), 0.5, 3.6), o: 1 - prog(T.focusClick + 0.2, T.focusClick + 0.4, t), press: pressK(t, T.focusClick) };
      }
      if (t < T.hand || t >= T.sulk) return null;
      const F0 = fightAt();
      const KEYS = [[T.hand, lapDian], [T.hand + 0.4, [F0[0] - 150, F0[1] + 60]], [T.letGo, [F0[0] - 60, F0[1] + 20]], [T.combo[0] - 0.2, [F0[0] - 40, F0[1] + 40]], [T.ko2, [F0[0] - 40, F0[1] + 40]]];
      let i = 1;
      while (i < KEYS.length - 1 && KEYS[i][0] <= t) i++;
      const a = KEYS[i - 1], b = KEYS[i], q = t <= a[0] ? 0 : t >= b[0] ? 1 : E.io3((t - a[0]) / (b[0] - a[0]));
      let x = lerp(a[1][0], b[1][0], q), y = lerp(a[1][1], b[1][1], q) - 40 * Math.sin(Math.PI * q) * (i === 1 ? 1 : 0);
      if (t >= T.ko2 + 0.15) { x += 18 * Math.sin((t - T.ko2) * 9); y -= 14 * Math.abs(Math.sin((t - T.ko2) * 9)); }
      const arrive = spring(t - T.hand, 0.5, 3.6), fade = 1 - prog(T.sulk - 0.4, T.sulk - 0.1, t);
      return { x, y, k: arrive, o: fade, press: Math.max(...T.combo.map(c => pressK(t, c)), pressK(t, T.ko2 - 0.02)) };
    };
    /**
     * The page's place at t: docked in his screen's corner, growing round his game to fill the screen (PAGE.grow); then up onto the wall
     * (PAGE.fly), its size by equal ratios like the camera's, with a small bounce as it lands.
     */
    function pagePlace(t) {
      const s0 = DOCK_W.s, s1 = LAP.w / UIW;
      if (t < PAGE.fly[0]) {
        const q = E.out2(prog(...PAGE.grow, t)), sc = lerp(s0, s1, q);
        return { x: lerp(DOCK_W.x, LAPC[0] - UIW / 2 * s1, q), y: lerp(DOCK_W.y, LAPC[1] - UIH / 2 * s1, q), s: sc, rot: 0, ok: 0, clip: true };
      }
      const ok = E.io2(prog(...PAGE.fly, t)), rot = WIN.rot * ok;
      const sc = s1 * (WIN.s / s1) ** ok * (1 + Math.max(0, ring(t, PAGE.fly[1], 0.03, 0.35, 3)));
      const [wcx, wcy] = ui2w(UIW / 2, UIH / 2), q = ok;
      const cx = lerp(LAPC[0], wcx, q), cy = lerp(LAPC[1], wcy, q);
      const c = Math.cos(rot * Math.PI / 180), sn = Math.sin(rot * Math.PI / 180), hx = UIW / 2 * sc, hy = UIH / 2 * sc;
      return { x: cx - (hx * c - hy * sn), y: cy - (hx * sn + hy * c), s: sc, rot, ok, clip: false };
    }

    // ---------------------------------------------------------- per frame
    return (lt, t) => {
      const c = camAt(t), css = camCss(t);
      cam.style.transform = css.transform;
      cam.style.translate = css.translate;
      // --- the page: in his screen from the burst (over the ink), then on the wall (under it)
      const pageOn = t >= PAGE.grow[0];
      winHost.style.display = pageOn ? '' : 'none';
      if (pageOn) {
        const pl = pagePlace(t), parent = t < T.onWall ? pageHigh : pageLow;
        if (winHost.parentNode !== parent) parent.appendChild(winHost);
        winHost.style.transform = `translate(${f2(pl.x)}px,${f2(pl.y)}px) rotate(${f2(pl.rot)}deg) scale(${pl.s.toFixed(5)})`;
        if (pl.clip) {
          const cl = (v) => f2(Math.max(0, v));
          winHost.style.clipPath = `inset(${cl((LAP.y - pl.y) / pl.s)}px ${cl(UIW - (LAP.x + LAP.w - pl.x) / pl.s)}px ${cl(UIH - (LAP.y + LAP.h - pl.y) / pl.s)}px ${cl((LAP.x - pl.x) / pl.s)}px)`;
        } else winHost.style.clipPath = '';
        tapes.forEach(tp => { tp.style.display = pl.ok > 0.9 ? '' : 'none'; });
        plate.style.display = pl.ok > 0.6 ? '' : 'none';
        const turn = pl.rot * Math.PI / 180, rx = pl.s * Math.cos(turn), ry = pl.s * Math.sin(turn);
        pg.set(t, (x, y, w, h) => sees(c, pl.x + x * rx - y * ry, pl.y + x * ry + y * rx, w * pl.s, h * pl.s));
      }
      // --- the list: the room's ink fades as the camera pulls back, leaving the page brighter during the feature sweep
      const inkK = 1 - E.out2(prog(B.list, B.list + LIST.fade, t));
      const veilRamp = E.io2(prog(T.allSay, T.allSay + 0.18, t));
      for (const el of [wsvg, psvg, fx]) { el.style.display = inkK > 0 ? '' : 'none'; el.style.opacity = f2(inkK); }
      veil.style.display = inkK < 1 ? '' : 'none';
      veil.style.opacity = f2(lerp(0.1, LIST.veil, veilRamp) * (1 - inkK));
      // --- 阿团 and his laptop
      const pt = actTuan(t);
      tuan.set(posed(c, pt));
      lapScreen.show(sees(c, ...LAPC, LAP.w / 2, LAP.h / 2) ? 'shooter' : null, t, t < T.blast ? held(t) : t);
      for (const bl of BLOWS) bl.els.forEach((e, k) => {
        const q = bl.sp.at(k, t - bl.t0), o = q ? q.o * (bl.until ? 1 - E.in2(prog(...bl.until, t)) : 1) : 0;
        if (o <= 0) { e.style.display = 'none'; return; }
        e.style.display = ''; e.setAttribute('transform', `translate(${f2(q.x)} ${f2(q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * 1.3)})`); e.setAttribute('opacity', f2(o));
      });
      // the glow: the burst's and the fifth's, warm and partial
      const fl = Math.max(glowK(t, T.blast), glowK(t, T.fifth));
      flash.style.display = fl > 0 ? '' : 'none';
      if (fl > 0) flash.style.opacity = f2(fl);
      // sparkles round a head: Piika's out of the window, 阿团's on the fifth, 阿点's on her K.O.
      let nTw = 0;
      for (const [t0, [x, y], r, k0 = 1] of [[T.blast + 0.04, [P_TOP[0], P_TOP[1] - 50], 62, 0.4], [T.fifth + 0.1, [TUAN[0], TUAN_HEAD[1] - 260], 110], [T.ko2 + 0.1, [SEAT.dian, HEAD('dian')[1] - 220], 110], [T.splat + 0.05, [SEAT.cong, HEAD('cong')[1] - 150], 100]]) {
        const u = t - t0;
        if (u < 0 || u >= 0.6) continue;
        for (let k = 0; k < 3 && nTw < twinkleEls.length; k++) {
          const e = twinkleEls[nTw++], a = -Math.PI / 2 + (k - 1) * 1.1, q = clamp((u - k * 0.06) / 0.45);
          e.style.display = q > 0 && q < 1 ? '' : 'none';
          e.setAttribute('transform', `translate(${f2(x + Math.cos(a) * r * (0.8 + 0.3 * q))} ${f2(y + Math.sin(a) * r * (0.8 + 0.3 * q))}) rotate(${f2(90 * q)}) scale(${f2(Math.sin(Math.PI * q) * 1.2 * k0)})`);
        }
      }
      for (let k = nTw; k < twinkleEls.length; k++) twinkleEls[k].style.display = 'none';
      // --- the friends, their devices, the late friend, the popcorn, Piika
      const heads = {};
      for (const who of ARRIVE) {
        const pa = actFriend(who, t);
        pawns[who].set(posed(c, pa));
        const dv = devs[who], i = ARRIVE.indexOf(who);
        const on = pa.show !== false;
        dv.g.style.display = on ? '' : 'none';
        if (!on) continue;
        heads[who] = [pa.x, pa.y - 139 * (pa.s ?? 1) * (pa.sy ?? 1)];
        const landed = t >= T.seat[i] + 0.3, y = landed ? dv.y + 0.3 * (pa.y - SEAT_Y) : pa.y + (dv.y - SEAT_Y);
        // (his tablet down on his lap while his hands are up)
        dv.g.setAttribute('transform', `translate(${f2(pa.x)} ${f2(y)}) scale(${f2(pa.s ?? 1)})`);
        dv.scr.show(sees(c, pa.x, y, dv.d.sw, dv.d.sw) ? screenAt(who, t) : null, t);
      }
      for (const sp of stripPhones) {
        const q = clamp((t - JOIN[sp.who]) / 0.16);
        sp.set.style.display = q > 0 ? '' : 'none';
        if (q <= 0) continue;
        sp.set.setAttribute('transform', `translate(0 ${f2(-6 * (1 - E.out3(q)))})`);
        sp.tip.setAttribute('fill', talking(sp.who, t) ? UI.live : UI.ink);
      }
      const pl2 = actLate(t);
      late.set(posed(c, pl2));
      if (pl2.show !== false) heads.late = [LATE.x, SEAT_Y - 139 * (pl2.s ?? 1)];
      const cornOn = t >= B.together && t < CORN_T.home;
      for (const e of [corn, cornFront]) {
        e.style.display = cornOn ? '' : 'none';
        if (cornOn) e.setAttribute('transform', `translate(${CORN[0]} ${CORN[1]}) scale(${f2(CORN_K * (1 + 0.05 * beatPulse(playing(t))) * (1 - E.in2(prog(CORN_T.out + 0.1, CORN_T.home, t))))})`);
      }
      const pkp = actPiika(t);
      pk.set(pkp);
      mitts.style.display = pkp.mitts ? '' : 'none';
      if (pkp.mitts) {
        mitts.setAttribute('transform', `translate(${f2(pkp.x)} ${f2(pkp.y)}) scale(${f2(pkp.s)}) rotate(${f2(pkp.lean || 0)})`);
        pkp.mitts.forEach(([x, y, r, k], i) => mittEls[i].setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(r)}) scale(${f2(k)})`));
      }
      kernel.style.display = pkp.kernel ? '' : 'none';
      if (pkp.kernel) kernel.setAttribute('transform', `translate(${f2(pkp.kernel[0])} ${f2(pkp.kernel[1])})`);
      pkPhones.style.display = t >= B.voice ? '' : 'none';
      // its own speaking ring (the live green), once, as the late friend joins
      const prq = (t - T.join - 0.2) / 0.45;
      pkRing.style.display = prq >= 0 && prq < 1 ? '' : 'none';
      if (prq >= 0 && prq < 1) {
        pkRing.setAttribute('cx', f2(pkp.x)); pkRing.setAttribute('cy', f2(pkp.y - 123 * pkp.s * (pkp.sy ?? 1)));
        pkRing.setAttribute('r', f2((150 + 90 * E.out3(prq)) * pkp.s)); pkRing.setAttribute('stroke-width', f2(8 * (1 - prq))); pkRing.setAttribute('opacity', f2(1 - prq));
      }
      Pt.setBoil(t);
      // --- 大聪明's sweat, the speaking rings
      const swOn = t >= B.remote && t < T.letGo + 0.2;
      sweat.forEach((e, k) => {
        e.style.display = swOn ? '' : 'none';
        if (!swOn) return;
        const [hx, hy] = heads.cong || HEAD('cong'), q = ((t - B.remote) * 1.6 + k * 0.5) % 1;
        e.setAttribute('transform', `translate(${f2(hx + (k ? 44 : -40))} ${f2(hy - 30 + 50 * q)}) scale(${f2(0.9 + 0.3 * Math.sin(Math.PI * q))})`);
        e.setAttribute('opacity', f2(Math.sin(Math.PI * q)));
      });
      for (const rg of rings) {
        const on = talking(rg.who, t) && heads[rg.who];
        rg.els.forEach((e, k) => {
          e.style.display = on ? '' : 'none';
          if (!on) return;
          const [hx, hy] = heads[rg.who], q = ((t * 2.4) + k * 0.5) % 1;
          e.setAttribute('cx', f2(hx)); e.setAttribute('cy', f2(hy));
          e.setAttribute('r', f2(52 + 46 * q)); e.setAttribute('stroke-width', f2(7 * (1 - q))); e.setAttribute('opacity', f2(1 - q));
        });
      }
      // a tap's ring: 小圆's taps on her phone (start, pause, play), the late friend popping into the row
      const taps = [[T.film, [SEAT.yuan, 960]], [T.pause, [SEAT.yuan, 960]], [T.play, [SEAT.yuan, 960]], [T.join, [LATE.x, SEAT_Y - 139]]];
      const tp = taps.filter(([t0]) => t >= t0 && t < t0 + 0.36).pop();
      tapRing.style.display = tp ? '' : 'none';
      if (tp) {
        const q = (t - tp[0]) / 0.36;
        tapRing.setAttribute('cx', f2(tp[1][0])); tapRing.setAttribute('cy', f2(tp[1][1]));
        tapRing.setAttribute('r', f2((tp[0] === T.join ? 60 : 12) + 90 * E.out3(q))); tapRing.setAttribute('opacity', f2(1 - q));
      }
      // --- her pointer on his fight, its name with it; the rings of her combo
      const pp = ptrAt(t), pz = PTR.z / c.z;
      ptrG.style.display = pp ? '' : 'none';
      ptrTag.style.display = pp ? 'flex' : 'none';
      if (pp) {
        ptrG.setAttribute('transform', `translate(${f2(pp.x)} ${f2(pp.y)}) scale(${(pp.k * pz * (1 - 0.14 * pp.press)).toFixed(4)})`);
        ptrG.setAttribute('opacity', f2(pp.o));
        ptrTag.style.left = f2(pp.x + 46 * pz) + 'px'; ptrTag.style.top = f2(pp.y + 64 * pz) + 'px';
        ptrTag.style.transform = `scale(${(pp.k * pz).toFixed(4)})`; ptrTag.style.opacity = f2(pp.o);
      }
      const lastHit = [T.focusClick, ...T.combo, T.ko2].filter(x => t >= x).pop(), rq = lastHit == null ? 2 : (t - lastHit) / 0.3;
      ptrRing.style.display = pp && rq >= 0 && rq < 1 ? '' : 'none';
      if (pp && rq >= 0 && rq < 1) {
        ptrRing.setAttribute('cx', f2(pp.x + 8 * pz)); ptrRing.setAttribute('cy', f2(pp.y + 6 * pz)); ptrRing.setAttribute('r', f2((12 + 54 * E.out3(rq)) * pz));
        ptrRing.setAttribute('stroke-width', f2(8 * pz)); ptrRing.setAttribute('opacity', f2(1 - rq));
      }
      // --- 大聪明's controller in the holder's hands (tossed, it lands as she takes it), the control mark on his fight
      const padOn = t >= PAD.from && t < PAD.until && heads.cong;
      padG.style.display = padOn ? '' : 'none';
      mark.style.display = padOn ? '' : 'none';
      if (padOn) {
        const at = who => { const [hx2, hy2] = heads[who] || HEAD(who); return [hx2, hy2 + 92]; };
        const holder = padHolder(t), colour = PAWN[padControl(t)], tossed = T.letGo + PAD.toss;
        const held = tt => { const [x, y] = at('cong'), out = E.out3(prog(T.letGo, T.letGo + PAD.out, tt)); return [x - 92 * out, y - 40 * out, -14 * out]; };
        let [px, py] = at(holder), rot = 0;
        if (t >= T.letGo && t < tossed) [px, py, rot] = held(t);
        else if (t >= tossed && t < T.take) {
          const [x0, y0, r0] = held(tossed), [x3, y3] = at('dian'), u = (t - tossed) / (T.take - tossed), v = 1 - u;
          const cubic = (a, b, c, d) => v * v * v * a + 3 * v * v * u * b + 3 * v * u * u * c + u * u * u * d;
          px = cubic(x0, x0 + PAD.up[0], x3 + PAD.in[0], x3); py = cubic(y0, y0 + PAD.up[1], y3 + PAD.in[1], y3); rot = lerp(r0, 360, u);
        }
        if (holder === 'dian' && t >= T.combo[0] - 0.1 && t < T.ko2 + 0.2) { px += 4 * Math.sin(t * 60); py += 3 * Math.sin(t * 47); }
        padFill.setAttribute('fill', colour); markFill.setAttribute('fill', colour);
        padG.setAttribute('transform', `translate(${f2(px)} ${f2(py)}) rotate(${f2(rot)}) scale(${f2(PAD.k * (1 + 0.2 * bump(t, T.letGo, 0.2) + 0.2 * bump(t, T.take - 0.02, 0.2)))})`);
        const [ex, ey] = pg.at('fight', t), tl = pg.tileHalf('fight', t);
        const [cx2, cy2] = ui2w(ex + tl[0], ey - tl[1]);
        mark.setAttribute('transform', `translate(${f2(cx2)} ${f2(cy2)}) scale(${((0.5 + 0.5 * tl[2]) * PTR.mark * pz * (1 + 0.3 * bump(t, T.letGo, 0.25))).toFixed(4)})`);
      }
      // --- the burst's wave out of the window, thinning as it slows
      for (const { el, sw, lag } of waves) {
        const u = t - T.blast - lag, on = u >= 0 && u < WAVE.D;
        el.style.display = on ? '' : 'none';
        if (!on) continue;
        const q = u / WAVE.D;
        el.setAttribute('r', f2(WAVE.R * (1 - (1 - q) ** 2)));
        el.setAttribute('stroke-width', f2(sw * (1 - 0.7 * q)));
        el.setAttribute('opacity', f2(1 - q * q));
      }
      // --- the tomato: 阿团's throw from his desk, the splat on 大聪明
      const tq = prog(T.tomato, T.splat, t);
      const congHead = heads.cong || HEAD('cong');
      tomato.style.display = t >= T.tomato && t < T.splat ? '' : 'none';
      if (t >= T.tomato && t < T.splat) { const [x, y] = hop(t, T.tomato, T.splat, TOSS.from, [congHead[0] + 6, congHead[1] + 4], TOSS.lift); tomato.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(tq * 540)})`); }
      const spOn = t >= T.splat && t < B.together;
      splat.style.display = spOn ? '' : 'none';
      if (spOn) { const k = 1 + 0.25 * (t < T.splat + 0.16 ? 1 - E.out2((t - T.splat) / 0.16) : 0); splat.setAttribute('transform', `translate(${f2(congHead[0])} ${f2(congHead[1] - 4)}) scale(${f2(k * 0.95)})`); }
      drips.forEach((e, k) => { const q = dripSpray.at(k, t - T.splat); if (!q || q.o <= 0 || t >= B.together) { e.style.display = 'none'; return; } e.style.display = ''; e.setAttribute('cx', f2(q.x)); e.setAttribute('cy', f2(q.y)); e.setAttribute('opacity', f2(q.o)); });
      // --- the home cards: pinned up over the empty seats in the link beat, then to the corners, until the homes
      cards.forEach((cd, i) => {
        const who = cd.who, t0 = T.cards[i];
        const vis = t >= t0 && t < T.homesIn + 0.05;
        cd.el.style.display = vis ? '' : 'none';
        if (!vis) return;
        const [sx, sy] = toScreen(c, SEAT[who], CARD.y);
        const pop = spring(t - t0, 0.45, 3.4);
        const away = E.io2(prog(T.seat[i] - 0.2, T.seat[i] + 0.25, t));
        const [cx2, cy2, cr] = CORNER[who];
        const x = lerp(sx, cx2, away), y = lerp(sy, cy2, away);
        const scl = lerp(c.z * pop, CARD_SMALL, away);
        const rot = lerp([-4, 3, -3][i], cr, away);
        cd.el.style.left = f2(x - CARD.w / 2) + 'px';
        cd.el.style.top = f2(y - CARD.h / 2) + 'px';
        cd.el.style.transform = `rotate(${f2(rot)}deg) scale(${f2(scl)})`;
        const gone = t >= T.seat[i] - 0.44;
        const pp2 = { x: cd.hm.base[0], y: cd.hm.base[1] - 8 * bump(t, T.planeHit[i], 0.3) * 3, show: !gone, eyes: 'dot', mouth: 'smile', look: [0, 2.5], blink: blinkAt(t, [t0 + 0.25]), sy: 1 + 0.012 * Math.sin(t * 3 + i), hands: who === 'yuan' ? { L: [-26, -34], R: [26, -34] } : null };
        if (t >= T.pageLit[i]) { pp2.eyes = 'spark'; pp2.mouth = 'grin'; pp2.mo = 1; }
        cd.hm.pawn.set(pp2);
        const tq4 = (t - (T.planeHit[i] + 0.12)) / 0.32;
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
      // the paper plane: folded out of 复制邀请 as it turns to 已复制, into his raised hand; his throw; split into three,
      // one into each card
      planes.forEach((g, k) => {
        const [ax, ay] = toScreen(c, ...ui2w(...pg.at('copy')));
        const hand = pt.hands && pt.hands.R ? toScreen(c, pt.x + pt.hands.R[0] * PK, pt.y + pt.hands.R[1] * PK * (pt.sy ?? 1)) : toScreen(c, TUAN[0] + 90, TUAN[1] - 230);
        const apex = [1300, 300];
        let on = false, x = 0, y = 0, r = 0, sc = 1.3;
        if (k === 3) {
          on = t >= T.copied && t < T.plane + PLANE_SPLIT;
          if (on && t < T.copied + PLANE.fold) { const q = E.io2(prog(T.copied, T.copied + PLANE.fold, t)); x = lerp(ax, hand[0], q); y = lerp(ay, hand[1] - 20, q) - 60 * Math.sin(Math.PI * q); r = lerp(0, -30, q); sc = lerp(0.6, 1.3, q); }
          else if (on && t < T.plane) { x = hand[0]; y = hand[1] - 20; r = -30 - 20 * E.io2(prog(T.copied + PLANE.fold, T.plane, t)); }
          else if (on) { const [px, py] = hop(t, T.plane, T.plane + PLANE_SPLIT, [hand[0], hand[1] - 20], apex, 120); x = px; y = py; r = -20; }
        } else {
          const ti = T.planeHit[k];
          on = t >= T.plane + PLANE_SPLIT && t < ti;
          if (on) {
            const [tx, ty] = toScreen(c, SEAT[ARRIVE[k]], CARD.y);
            const q = prog(T.plane + PLANE_SPLIT, ti, t);
            x = lerp(apex[0], tx, E.in2(q)) + Math.sin(q * Math.PI) * (k - 1) * 120; y = lerp(apex[1], ty, E.in2(q)) - Math.sin(q * Math.PI) * 60;
            r = 30 + 40 * q;
          }
        }
        g.style.display = on ? '' : 'none';
        if (on) g.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(r)}) scale(${f2(sc)})`);
      });
      hitBursts.forEach(({ sp, els }, i) => {
        const [tx, ty] = toScreen(c, SEAT[ARRIVE[i]], CARD.y);
        els.forEach((e, k) => { const q = sp.at(k, t - T.planeHit[i]); if (!q || q.o <= 0) { e.style.display = 'none'; return; } e.style.display = ''; e.setAttribute('transform', `translate(${f2(tx + q.x)} ${f2(ty + q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * 1.4)})`); e.setAttribute('opacity', f2(q.o)); });
      });
    };
  }, 10);
  return out;
}
