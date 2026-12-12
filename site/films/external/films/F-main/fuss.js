// F-main · the opening's five problems (3.4 to 10.4 s): no stamp laid over the picture; each problem HAPPENS in the
// room, drawn and printed like the rest of it, its words its own. What 阿团
// wants to show comes out of his laptop as a small framed copy of his game and sets off for the friends. A sign-up
// form slams down in its way (要注册) and it drops back onto his desk; an install window lands on the form, its bar
// crawls and stalls (要安装) while 阿点 yawns; the copy climbs the pile and a pay gate's arm slams down on it
// (要付费) and sends it flying, the gate shut in front of 阿点; it comes down on 小圆, whose phone pops up and refuses
// it (挑设备); it bounces on to 大聪明 and lands as a big picture of the game, clean but frozen, the buffering ring
// turning over it (延迟高: late, waiting). The five stand as a barricade until Piika's blast (T.blast): a wave goes
// out of Piika and blows each away as it reaches it, the nearest first.
// World px: the wide camera is the identity. Every frame is a pure function of film time (engine/ENGINE.md).
import { s } from '../../engine/core.js';
import { clamp, lerp, prog, E, spring, ring, hop, spray } from '../S-kit/kit.js';
import { painter } from '../S-kit/cast.js';
import { fitSize } from '../S-kit/ui.js';
import { gamePic } from './game.js';
import { T } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, PAINTER, SPARKS, frameSvg } from './look.js';

const f2 = v => (+v).toFixed(2);
const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
/** The five hits (4.0 to 6.0): the form, the install window, the gate's arm, the phone, the smeared picture. */
const [S0, S1, S2, S3, S4] = T.stamps;
/** A thing shows this long before its hit, falling onto its place (the stamps showed from the same moment). */
const DROP = 0.1;
/** The floor the things stand on, in front of the couch's left end. */
const GROUND = 1000;
// the five things (world px): the form and the gate stand on the floor (bottom centre), the install window on the
// form's top; the phone rises behind 小圆's card; the smeared picture hangs over 大聪明's card (its picture's centre)
const FORM = { x: 820, w: 250, h: 310, rot: -3 };
const INST = { x: 805, y: GROUND - FORM.h, w: 300, h: 196, rot: 2.5 };
const GATE = { x: 1090, h: 560, arm: 420 };
const PHONE = { x: 1410, y: 645, w: 310, h: 180 };
const SMEAR = { x: 1712, y: 405, w: 280, h: 176 };
/** The least space between a thing's words and the edges of the face they are printed on. */
const WORD_INSET = 12;
/** The copy of his game: its frame, where it comes out (his laptop's screen). */
const COPY = { w: 140, h: 88 };
const LAP = [400, 796];
// the copy's moments: out of the screen, drawn back, off; the smack is S0; the climb onto the pile ends on S2
const PEEL = S0 - 0.55, OUT = S0 - 0.4, ZOOM = S0 - 0.14, CLIMB = S2 - 0.26, ONTOP = S2 - 0.08;
/** The push the wave gives each thing [vx, vy, spin] (closed form, gravity G), and the point it hits (world). */
const FLY = { form: [1900, -1400, 300], inst: [2200, -1800, -380], gate: [1700, -2300, 260], phone: [2100, -1600, -480], smear: [1500, -2100, 360] };
const G = 2600;
const HIT = { form: [FORM.x, GROUND - FORM.h / 2], inst: [INST.x, INST.y - INST.h / 2], gate: [GATE.x, GROUND - GATE.h + 170], phone: [PHONE.x, PHONE.y], smear: [SMEAR.x, SMEAR.y + 30] };
/**
 * The wave out of Piika: its radius u s after the blast, slowing; and when it reaches r. Slow enough that the five go
 * one by one as the camera pulls back to the whole room (the nearest about 0.1 s after the blast, the late picture 0.4).
 */
const WAVE = { R: 1500, D: 0.55 };
const waveR = u => WAVE.R * (1 - (1 - clamp(u / WAVE.D)) ** 2);
const waveT = r => WAVE.D * (1 - Math.sqrt(1 - Math.min(r, WAVE.R) / WAVE.R));
/** The frozen instant 大聪明's picture shows: the hero mid-chain in the opening's highlight. */
const FROZEN = 0.55;

/** Where the copy is at t (world, its centre) and how it is shaped; null when it is not in the picture. */
export function copyAt(t, deskY) {
  if (t < PEEL || t >= S4 - DROP) return null;
  // it hits the form's fields, under the heading, so 要注册 stays clear
  const spot = [615, deskY - COPY.h / 2], face = [FORM.x - FORM.w / 2 - COPY.w / 2 + 8, 880];
  const top = [INST.x + 10, INST.y - INST.h - COPY.h / 2], squashed = [top[0] + 14, top[1] + 22];
  const onPhone = [PHONE.x, PHONE.y - 30], toSmear = [SMEAR.x, SMEAR.y];
  const c = { x: 0, y: 0, k: 1, sx: 1, sy: 1, r: 0 };
  if (t < OUT) { const q = E.out3(prog(PEEL, OUT, t)); return { ...c, x: lerp(LAP[0], 440, q), y: lerp(LAP[1], 778, q), k: lerp(0.3, 1, q) }; }
  if (t < ZOOM) { const q = E.io2(prog(OUT, ZOOM, t)); return { ...c, x: lerp(440, 412, q), y: lerp(778, 782, q), sx: 1 - 0.12 * q, sy: 1 + 0.08 * q, r: -5 * q }; }
  if (t < S0) { const q = E.in2(prog(ZOOM, S0, t)); return { ...c, x: lerp(412, face[0], q), y: lerp(782, face[1], q), sx: 1 + 0.3 * q, sy: 1 - 0.16 * q }; }
  if (t < S0 + 0.05) return { ...c, x: face[0] + 22, y: face[1], sx: 0.55, sy: 1.18 }; // flat against the form
  if (t < S0 + 0.26) { const [x, y] = hop(t, S0 + 0.05, S0 + 0.26, face, spot, 20); return { ...c, x, y, r: -16 * prog(S0 + 0.05, S0 + 0.26, t) }; }
  if (t < CLIMB) {
    // dazed on the desk; startled by the window landing on the form
    const land = ring(t, S0 + 0.26, 0.2, 0.3, 4), jump = 26 * bump(t, S1 + 0.02, 0.16);
    return { ...c, x: spot[0], y: spot[1] - jump + 30 * land * 0.5, sx: 1 + 0.4 * land, sy: 1 - land, r: -16 + 6 * Math.sin((t - S0) * 9) * Math.exp(-(t - S0) * 2) };
  }
  if (t < ONTOP) { const [x, y] = hop(t, CLIMB, ONTOP, spot, top, 34); return { ...c, x, y, r: lerp(-16, 6, prog(CLIMB, ONTOP, t)), sy: 1.08 }; }
  if (t < S2 - 0.01) return { ...c, x: top[0], y: top[1], r: 6, sx: 0.96, sy: 0.94 + 0.04 * ring(t, ONTOP, 1, 0.3, 4) }; // about to cross
  if (t < S2 + 0.04) return { ...c, x: squashed[0], y: squashed[1], sx: 1.45, sy: 0.5 }; // the arm comes down on it
  if (t < S3 - 0.05) { const [x, y] = hop(t, S2 + 0.04, S3 - 0.05, squashed, onPhone, 230); return { ...c, x, y, r: 420 * prog(S2 + 0.04, S3 - 0.05, t) }; }
  if (t < S3 + 0.03) return { ...c, x: onPhone[0], y: onPhone[1], sx: 1.3, sy: 0.7 }; // against her phone
  const [x, y] = hop(t, S3 + 0.03, S4 - DROP, onPhone, toSmear, 110);
  return { ...c, x, y, r: -300 * prog(S3 + 0.03, S4 - DROP, t) };
}

/**
 * 阿团 through the five, from the idea to the slump (which room.js keeps): he sends the copy off with a lean back and
 * a push, flinches at each thing, watches the copy between them. Returns what he looks at (world) and his face, or
 * null outside the passage.
 */
export function fussTuan(t, deskY) {
  if (t < PEEL - 0.2 || t >= S4) return null;
  const cp = copyAt(t, deskY);
  const o = { at: cp ? [cp.x, cp.y] : [SMEAR.x, SMEAR.y], eyes: 'wide', mouth: 'o', mo: 0.6, lean: 0, hy: 0 };
  if (t < PEEL) { o.at = LAP; o.mo = 0.4; return o; } // an idea: send it to them
  if (t < ZOOM) { o.lean = -10 * E.out3(prog(PEEL, ZOOM, t)); o.eyes = 'happy'; o.mouth = 'grin'; o.mo = 0.9; return o; }
  if (t < S0) { o.lean = lerp(-10, 10, E.out3(prog(ZOOM, S0, t))); o.mo = 0.8; return o; }
  o.eyes = 'dot'; o.mouth = 'flat';
  if (t >= CLIMB && t < S2) { o.eyes = 'wide'; o.mouth = 'o'; o.mo = 0.5; } // hope: it climbs over
  if (t >= S2 + 0.3) { o.eyes = 'wide'; o.mouth = 'o'; o.mo = 0.4; } // after it, flying
  [S0, S1, S2, S3].forEach((tk, k) => {
    if (t >= tk && t < tk + 0.3) { const q = 1 - (t - tk) / 0.3; o.lean = -(k === 1 ? 4 : 8) * q; o.hy = 4 * q; o.eyes = 'squeeze'; o.mouth = 'wavy'; }
  });
  return o;
}

/**
 * A friend in their home card through the five: they look up when he sends it; 阿点 yawns through the install and
 * the gate shuts on her; 小圆's phone refuses it; 大聪明 squints at what reaches him. Each face falls with its thing
 * (sag 0..1, which room.js also gives the card) and stays fallen until Piika's blast; kick is the card's jolt as
 * its thing hits. Null outside the passage.
 */
export function fussFriend(who, t) {
  if (t < PEEL || t >= T.blast) return null;
  const o = { eyes: 'dot', mouth: 'smile', mo: 0.5, look: [-2.6, 0.4], tilt: 0, sag: 0, kick: 0 };
  const fall = (tk, eyes) => {
    o.eyes = t < tk + 0.3 ? eyes : 'closed'; o.mouth = 'wavy'; o.mo = 0.5; o.look = [0, 2.6];
    o.sag = E.out3(prog(tk, tk + 0.3, t)); o.kick = ring(t, tk, 1, 0.3, 5);
  };
  if (who === 'dian') {
    if (t >= S0 && t < S0 + 0.3) { o.eyes = 'wide'; o.mouth = 'o'; }
    if (t >= S1 + 0.05 && t < S2) { const y = bump(t, S1 + 0.05, 0.5); o.eyes = 'closed'; o.mouth = 'o'; o.mo = 0.3 + 0.7 * y; o.look = [0, -1]; }
    if (t >= S2) fall(S2, 'squeeze');
  } else if (who === 'yuan') {
    if (t >= S2 && t < S3 - 0.2) { o.eyes = 'wide'; o.mouth = 'o'; o.look = [-1.4, -2.4]; }
    if (t >= S3 - 0.2 && t < S3) { o.eyes = 'wide'; o.mouth = 'grin'; o.mo = 0.8; o.look = [0, -2.6]; }
    if (t >= S3) fall(S3, 'x');
  } else {
    if (t >= S3 && t < S4) { o.eyes = 'wide'; o.mouth = 'o'; o.look = [-1.2, -2.6]; }
    if (t >= S4) { fall(S4, 'squeeze'); if (t < S4 + 0.6) o.eyes = 'squeeze'; o.tilt = 10 * Math.sin((t - S4) * 22) * Math.exp(-(t - S4) * 2.5); }
  }
  return o;
}

/**
 * Builds the five things and the copy in the camera's world, above the room's ink; `from` is where the blast's wave
 * starts (Piika's body). set(t) draws film time t.
 */
export function makeFuss(cam, L, { deskY, from }) {
  /** When the wave reaches each thing. */
  const hitAt = Object.fromEntries(Object.entries(HIT).map(([k, [x, y]]) => [k, T.blast + waveT(Math.hypot(x - from[0], y - from[1]))]));
  const fsv = frameSvg(cam, 'pointer-events:none');
  const Pf = painter(fsv, 'riso', { ...PAINTER, paper: PAPER });
  /**
   * A thing's words: the film's type, its pink plate off register under it, at `size` or smaller as needed to fit the
   * `room` its thing gives them (the things are sized for three Chinese characters). They sit a few groups deep inside
   * their own thing, so the words tool (which joins characters that share one of the six elements above them) reads
   * each thing's words as a line of its own when two things pass level with each other.
   */
  const word = (parent, txt, x, y, size, room, anchor = 'middle') => {
    const a = { 'text-anchor': anchor, 'font-family': F.ui, 'font-weight': 900, 'font-size': fitSize(txt, z => `900 ${z}px ${F.ui}`, size, room), text: txt };
    let g = parent;
    for (let i = 0; i < 4; i++) g = s('g', {}, g);
    s('text', { ...a, x: x + 4, y: y + 4, fill: MIS }, g);
    s('text', { ...a, x, y, fill: BLUE }, g);
  };
  const plate = (parent, x, y, w, hh, rx) => s('rect', { x: x + 9, y: y + 9, width: w, height: hh, rx, fill: MIS }, parent);
  const dustL = s('g', {}, fsv);

  // ------------------------------------------------------------ the sign-up form on its clipboard (origin: bottom centre)
  const form = s('g', {}, fsv);
  {
    const { w, h: fh } = FORM;
    plate(form, -w / 2, -fh, w, fh, 16);
    Pf.shape(form, 'rect', { x: -w / 2, y: -fh, width: w, height: fh, rx: 16 }, '#F4C98E', { lineW: 4 });
    Pf.shape(form, 'rect', { x: -w / 2 + 14, y: -fh + 26, width: w - 28, height: fh - 40, rx: 6 }, PAPER, { lineW: 3 });
    Pf.shape(form, 'rect', { x: -44, y: -fh - 16, width: 88, height: 38, rx: 10 }, BLUE, { lineW: 3 });
    word(form, L.stamp.signup, 0, -fh + 104, 64, w - 28 - 2 * WORD_INSET);
    for (const k of [0, 1]) {
      const y0 = -fh + 132 + k * 60;
      s('rect', { x: -w / 2 + 32, y: y0, width: 58, height: 12, rx: 6, fill: '#B9C3E6' }, form);
      Pf.shape(form, 'rect', { x: -w / 2 + 32, y: y0 + 18, width: w - 64, height: 28, rx: 8 }, '#FFFFFF', { lineW: 3 });
    }
    Pf.shape(form, 'rect', { x: -64, y: -60, width: 128, height: 40, rx: 20 }, PINK, { lineW: 3 });
  }

  // ------------------------------------------------------------ the install window (origin: bottom centre)
  const inst = s('g', {}, fsv);
  let barFill, spinner, stripes;
  const BAR = { x: -INST.w / 2 + 20, y: -54, w: INST.w - 84, h: 28 };
  {
    const { w, h: ih } = INST;
    plate(inst, -w / 2, -ih, w, ih, 16);
    Pf.shape(inst, 'rect', { x: -w / 2, y: -ih, width: w, height: ih, rx: 16 }, '#EAF1FF', { lineW: 4 });
    Pf.shape(inst, 'path', { d: `M${-w / 2} ${-ih + 36}V${-ih + 16}Q${-w / 2} ${-ih} ${-w / 2 + 16} ${-ih}H${w / 2 - 16}Q${w / 2} ${-ih} ${w / 2} ${-ih + 16}V${-ih + 36}Z` }, BLUE, { lineW: 3 });
    s('path', { d: `M${w / 2 - 32} ${-ih + 11}l14 14m0-14l-14 14`, stroke: PAPER, 'stroke-width': 4, 'stroke-linecap': 'round' }, inst);
    // a parcel, its tape
    const bx = -w / 2 + 22, by = -ih + 54;
    Pf.shape(inst, 'path', { d: `M${bx} ${by + 14}l30-12 30 12v38l-30 12-30-12Z` }, YEL, { lineW: 3 });
    Pf.stroke(inst, `M${bx} ${by + 14}l30 12 30-12M${bx + 30} ${by + 26}v38`, 3);
    word(inst, L.stamp.install, -w / 2 + 92, -ih + 114, 62, w - 92 - WORD_INSET, 'start');
    // the bar: a track, a striped fill that crawls a little way and stops, a spinner that keeps turning
    const defs = Pf.defs;
    stripes = s('pattern', { id: 'fmFussStripe', width: 24, height: 24, patternUnits: 'userSpaceOnUse' }, defs);
    s('rect', { width: 24, height: 24, fill: '#FFC2E2' }, stripes);
    s('path', { d: 'M-6 24L18 0M6 24L30 0', stroke: PINK, 'stroke-width': 7 }, stripes);
    Pf.shape(inst, 'rect', { x: BAR.x, y: BAR.y, width: BAR.w, height: BAR.h, rx: 14 }, '#FFFFFF', { lineW: 3 });
    barFill = s('rect', { x: BAR.x + 3, y: BAR.y + 3, width: 0, height: BAR.h - 6, rx: 11, fill: 'url(#fmFussStripe)' }, inst);
    spinner = s('g', { transform: `translate(${w / 2 - 34} ${BAR.y + BAR.h / 2})` }, inst);
    s('circle', { r: 14, fill: 'none', stroke: '#C5CEEA', 'stroke-width': 5 }, spinner);
    s('circle', { r: 14, fill: 'none', stroke: BLUE, 'stroke-width': 5, 'stroke-dasharray': '22 66', 'stroke-linecap': 'round' }, spinner);
  }

  // ------------------------------------------------------------ the pay gate: post, coin box with its sign, striped arm
  const gate = s('g', {}, fsv);
  const arm = s('g', {}, gate);
  {
    const H = GATE.h, by = -H + 120;
    Pf.shape(gate, 'rect', { x: -12, y: -H, width: 24, height: H, rx: 6 }, '#C5CEEA', { lineW: 3 });
    Pf.shape(gate, 'rect', { x: -46, y: -24, width: 92, height: 24, rx: 8 }, BLUE, { lineW: 3 });
    plate(gate, -105, by, 210, 104, 14);
    Pf.shape(gate, 'rect', { x: -105, y: by, width: 210, height: 104, rx: 14 }, YEL, { lineW: 4 });
    Pf.shape(gate, 'ellipse', { cx: 0, cy: by + 2, rx: 8, ry: 17 }, '#FFF3B0', { lineW: 3 }); // a coin, half in its slot
    s('rect', { x: -32, y: by + 12, width: 64, height: 10, rx: 5, fill: BLUE }, gate);
    word(gate, L.stamp.pay, 0, by + 88, 60, 210 - 2 * WORD_INSET);
    gate.appendChild(arm); // over the box
    const A = GATE.arm;
    Pf.shape(arm, 'rect', { x: -A, y: -13, width: A, height: 26, rx: 13 }, PAPER, { lineW: 3 });
    for (let k = 0; k < 6; k++) s('path', { d: `M${-A + 26 + k * 66} 11l14-22h26l-14 22Z`, fill: PINK }, arm);
    Pf.shape(arm, 'circle', { cx: 0, cy: 0, r: 17 }, BLUE, { lineW: 3 });
  }

  // ------------------------------------------------------------ 小圆's phone, on its side (origin: centre)
  const phone = s('g', {}, fsv);
  {
    const { w, h: ph } = PHONE;
    plate(phone, -w / 2, -ph / 2, w, ph, 30);
    Pf.shape(phone, 'rect', { x: -w / 2, y: -ph / 2, width: w, height: ph, rx: 30 }, BLUE, { lineW: 4 });
    s('rect', { x: -w / 2 + 16, y: -ph / 2 + 14, width: w - 32, height: ph - 28, rx: 14, fill: PAPER }, phone);
    s('circle', { cx: -w / 2 + 8, cy: 0, r: 3.5, fill: PAPER }, phone);
    Pf.shape(phone, 'rect', { x: -36, y: -66, width: 72, height: 44, rx: 6 }, YEL, { lineW: 3 });
    Pf.shape(phone, 'path', { d: 'M-50-18h100l-8 10h-84Z' }, '#C5CEEA', { lineW: 3 });
    word(phone, L.stamp.platform, 0, 58, 58, w - 32 - 2 * WORD_INSET);
  }
  // its "no": quick strokes either side while it shakes
  const noMarks = [-1, 1].map(k => s('path', { d: `M${k * (PHONE.w / 2 + 18)} -40q${k * 14} 40 0 80`, fill: 'none', stroke: BLUE, 'stroke-width': 6, 'stroke-linecap': 'round' }, phone));

  // ------------------------------------------------------------ the late picture (origin: its picture's centre)
  const smear = s('g', {}, fsv);
  let lateGame, spin;
  {
    const { w, h: sh } = SMEAR;
    plate(smear, -w / 2 - 10, -sh / 2 - 10, w + 20, sh + 86, 18);
    Pf.shape(smear, 'rect', { x: -w / 2 - 10, y: -sh / 2 - 10, width: w + 20, height: sh + 86, rx: 18 }, BLUE, { lineW: 4 });
    const pic = s('svg', { x: -w / 2, y: -sh / 2, width: w, height: sh, viewBox: `0 0 ${w} ${sh}`, style: 'overflow:hidden' }, smear);
    // his game, sharp, held on one instant; a light veil and the buffering ring turning over it
    lateGame = gamePic(pic, w, sh);
    s('rect', { width: w, height: sh, fill: 'rgba(31,29,59,.22)' }, pic);
    const ringG = s('g', { transform: `translate(${w / 2} ${sh / 2})` }, pic);
    s('circle', { r: 34, fill: 'rgba(31,29,59,.38)' }, ringG);
    s('circle', { r: 22, fill: 'none', stroke: 'rgba(255,255,255,.35)', 'stroke-width': 8 }, ringG);
    spin = s('circle', { r: 22, fill: 'none', stroke: '#FFFFFF', 'stroke-width': 8, 'stroke-dasharray': '46 92', 'stroke-linecap': 'round' }, ringG);
    s('rect', { x: -w / 2, y: sh / 2 + 6, width: w, height: 66, rx: 10, fill: PAPER }, smear);
    word(smear, L.stamp.lag, 0, sh / 2 + 58, 56, w - 2 * WORD_INSET);
  }

  // ------------------------------------------------------------ the copy: a framed copy of his game (origin: centre)
  const copy = s('g', {}, fsv);
  plate(copy, -COPY.w / 2, -COPY.h / 2, COPY.w, COPY.h, 10);
  Pf.shape(copy, 'rect', { x: -COPY.w / 2, y: -COPY.h / 2, width: COPY.w, height: COPY.h, rx: 10 }, PAPER, { lineW: 3.5 });
  const csv = s('svg', { x: -COPY.w / 2 + 7, y: -COPY.h / 2 + 7, width: COPY.w - 14, height: COPY.h - 14, viewBox: `0 0 ${COPY.w - 14} ${COPY.h - 14}`, style: 'overflow:hidden' }, copy);
  const cpic = gamePic(csv, COPY.w - 14, COPY.h - 14);

  // ------------------------------------------------------------ dust, smack stars, the paper bits the click leaves
  const fxL = s('g', {}, fsv);
  const dusts = [[S0, FORM.x, GROUND, 125], [S1, INST.x, INST.y, 150], [S2 - 0.1, GATE.x, GROUND, 46]].map(([t0, x, y, half], k) => ({
    t0, x, y, half, sp: spray(150 + k, 8, { dir: -90, cone: 160, speed: [200, 520], g: 700, drag: 3, life: 0.5, size: [0.8, 1.4] }),
    els: Array.from({ length: 8 }, () => s('circle', { r: 11, fill: '#E9E2F2' }, dustL)),
  }));
  const STAR = 'M0-12 3-3 12 0 3 3 0 12-3 3-12 0-3-3Z';
  const smacks = [S0, S2, S3, S4].map((t0, k) => ({ t0, sp: spray(170 + k, 7, { dir: -90, cone: 300, speed: [260, 560], g: 900, drag: 2.6, life: 0.45 }), els: Array.from({ length: 7 }, (_, i) => s('path', { d: STAR, fill: SPARKS[i % 3] }, fxL)) }));
  const bits = Object.entries(HIT).map(([key, [x, y]], k) => ({ t0: hitAt[key], sp: spray(190 + k, 12, { x, y, dir: -40, cone: 220, speed: [600, 1500], g: 1600, drag: 1.8, life: 0.9 }), els: Array.from({ length: 12 }, (_, i) => s(i % 3 ? 'rect' : 'path', i % 3 ? { x: -9, y: -6, width: 18, height: 12, rx: 3, fill: SPARKS[i % 3] } : { d: STAR, fill: YEL }, fxL)) }));
  // the wave: a yellow band in blue ink going out of Piika, a pink one just behind it
  const waveG = s('g', {}, fsv);
  const waves = [[BLUE, 46, 0], [YEL, 34, 0], [PINK, 14, 0.05]].map(([stroke, sw, lag]) => ({ lag, sw, el: s('circle', { cx: from[0], cy: from[1], r: 1, fill: 'none', stroke }, waveG) }));

  const show = (el, on) => { el.style.display = on ? '' : 'none'; return on; };
  /** A thing dropped from `from` px above onto its place, landing on t0: [dy, sx, sy]. */
  const drop = (t, t0, from) => {
    if (t < t0) { const q = E.in2(prog(t0 - DROP, t0, t)); return [-from * (1 - q), 0.92, 1.1]; }
    const sq = ring(t, t0, 0.2, 0.32, 4.2);
    return [0, 1 + 0.5 * sq, 1 - sq];
  };
  /** The wave's push on a thing from the moment it reaches it: [dx, dy, spin, scale] (a jolt as it is hit). */
  const fly = (t, key) => {
    const u = t - hitAt[key];
    if (u <= 0) return [0, 0, 0, 1];
    const [vx, vy, w] = FLY[key];
    return [vx * u, vy * u + 0.5 * G * u * u, w * u, 1 + 0.25 * Math.max(0, ring(t, hitAt[key], 1, 0.4, 5))];
  };
  const gone = t => t >= T.blast + 1.3;

  return {
    set(t) {
      Pf.setBoil(t);
      // the form
      if (show(form, t >= S0 - DROP && !gone(t))) {
        const [dy, sx, sy] = drop(t, S0, 420), [fx, fy, fr, fk] = fly(t, 'form');
        const jolt = 1 - ring(t, S1, 0.05, 0.3, 5);
        form.setAttribute('transform', `translate(${f2(FORM.x + fx)} ${f2(GROUND + dy + fy)}) rotate(${f2(FORM.rot + fr)}) scale(${f2(sx * fk)} ${f2(sy * jolt * fk)})`);
      }
      // the install window: its bar crawls a little way and stops; the spinner turns on
      if (show(inst, t >= S1 - DROP && !gone(t))) {
        const [dy, sx, sy] = drop(t, S1, 260), [fx, fy, fr, fk] = fly(t, 'inst');
        inst.setAttribute('transform', `translate(${f2(INST.x + fx)} ${f2(INST.y + dy + fy)}) rotate(${f2(INST.rot + fr)}) scale(${f2(sx * fk)} ${f2(sy * fk)})`);
        const p = 0.22 * E.out2(prog(S1 + 0.06, S1 + 0.42, t)) - 0.012 * bump(t, S2 + 0.4, 0.2);
        barFill.setAttribute('width', f2(Math.max(0, (BAR.w - 6) * p)));
        stripes.setAttribute('patternTransform', `translate(${f2((t * 40) % 24)} 0)`);
        spinner.setAttribute('transform', `translate(${INST.w / 2 - 34} ${BAR.y + BAR.h / 2}) rotate(${f2((t * 540) % 360)})`);
      }
      // the gate rises behind the pile, its arm up; the arm slams down on the hit
      if (show(gate, t >= S2 - 0.22 && !gone(t))) {
        const gk = spring(t - (S2 - 0.22), 0.55, 3.6), [fx, fy, fr, fk] = fly(t, 'gate');
        gate.setAttribute('transform', `translate(${f2(GATE.x + fx)} ${f2(GROUND + (1 - gk) * 560 + fy)}) rotate(${f2(fr)}) scale(${f2(fk)})`);
        const th = t < S2 - 0.08 ? 90 : t < S2 ? 90 * (1 - E.in2(prog(S2 - 0.08, S2, t))) : -ring(t, S2, 7, 0.3, 4);
        arm.setAttribute('transform', `translate(0 ${-GATE.h}) rotate(${f2(th)})`);
      }
      // her phone comes up behind her card as the copy comes down, and shakes it off: no
      if (show(phone, t >= S3 - DROP && !gone(t))) {
        const pk = spring(t - (S3 - DROP), 0.5, 3.8), [fx, fy, fr, fk] = fly(t, 'phone');
        const no = ring(t, S3, 11, 0.22, 5), sway = t >= S3 + 0.6 ? 1.5 * Math.sin((t - S3) * 3) : 0;
        phone.setAttribute('transform', `translate(${f2(PHONE.x + fx + 0.9 * no)} ${f2(PHONE.y + (1 - pk) * 260 + fy)}) rotate(${f2(no + sway + fr)}) scale(${f2((0.75 + 0.25 * pk) * fk)})`);
        const nm = t >= S3 && t < S3 + 0.5 && t < T.blast;
        noMarks.forEach(m => { m.style.display = nm ? '' : 'none'; m.setAttribute('opacity', f2(1 - prog(S3 + 0.25, S3 + 0.5, t))); });
      }
      // what reaches 大聪明: the copy grown into a big picture of his game, sharp but stuck on one instant while the
      // buffering ring turns (late, not blurred)
      if (show(smear, t >= S4 - DROP && !gone(t))) {
        const k = lerp(COPY.w / SMEAR.w, 1, spring(t - (S4 - DROP), 0.45, 4)), sq = 1 - ring(t, S4, 0.18, 0.3, 4.5);
        const [fx, fy, fr, fk] = fly(t, 'smear');
        smear.setAttribute('transform', `translate(${f2(SMEAR.x + fx)} ${f2(SMEAR.y + fy)}) rotate(${f2(-2 + fr)}) scale(${f2(k * fk / Math.sqrt(sq))} ${f2(k * fk * sq)})`);
        lateGame.set(FROZEN, t);
        spin.setAttribute('transform', `rotate(${f2((t * 400) % 360)})`);
      }
      // the copy
      const cp = copyAt(t, deskY);
      if (show(copy, !!cp)) {
        copy.setAttribute('transform', `translate(${f2(cp.x)} ${f2(cp.y)}) rotate(${f2(cp.r)}) scale(${f2(cp.k * cp.sx)} ${f2(cp.k * cp.sy)})`);
        cpic.set(t);
      }
      // dust under what lands, stars where the copy is hit, the paper bits on the blast
      for (const d of dusts) d.els.forEach((e, k) => {
        const q = t < T.blast ? d.sp.at(k, t - d.t0) : null;
        if (!show(e, !!q && q.o > 0)) return;
        e.setAttribute('cx', f2(d.x + (k % 2 ? 1 : -1) * d.half + q.x * 0.6)); e.setAttribute('cy', f2(d.y - 8 + q.y * 0.25));
        e.setAttribute('opacity', f2(q.o * 0.9)); e.setAttribute('r', f2(10 + 14 * (1 - q.o)));
      });
      const at = [[FORM.x - FORM.w / 2 - 6, 780], [INST.x + 24, INST.y - INST.h - 8], [PHONE.x, PHONE.y - 40], [SMEAR.x, SMEAR.y]];
      smacks.forEach((m, i) => m.els.forEach((e, k) => {
        const q = t < T.blast ? m.sp.at(k, t - m.t0) : null;
        if (!show(e, !!q && q.o > 0)) return;
        e.setAttribute('transform', `translate(${f2(at[i][0] + q.x)} ${f2(at[i][1] + q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * 1.2)})`); e.setAttribute('opacity', f2(q.o));
      }));
      bits.forEach(b => b.els.forEach((e, k) => {
        const q = b.sp.at(k, t - b.t0);
        if (!show(e, !!q && q.o > 0)) return;
        e.setAttribute('transform', `translate(${f2(q.x)} ${f2(q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * 1.3)})`); e.setAttribute('opacity', f2(q.o));
      }));
      // the wave out of Piika, thinning as it slows
      for (const { el, sw, lag } of waves) {
        const u = t - T.blast - lag;
        if (!show(el, u >= 0 && u < WAVE.D)) continue;
        const q = u / WAVE.D;
        el.setAttribute('r', f2(waveR(u)));
        el.setAttribute('stroke-width', f2(sw * (1 - 0.7 * q)));
        el.setAttribute('opacity', f2(1 - q * q));
      }
    },
  };
}
