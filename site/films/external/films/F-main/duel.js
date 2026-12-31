// F-main · 大聪明's fight, which 阿点 takes over (the multi and the remote cards): the duel every fighting-game player
// knows, played by our own two, drawn as the cover draws it. He wears a white training suit with a red headband, the
// computer a purple one with a mask, on a castle roof at sunset. What a player smiles at, none of it needed by anyone
// else: 大聪明 leaps into a rising punch that hits nothing and is kicked as he lands; with 阿点 at the controls, on the
// last sliver of life, a flurry of kicks is parried blow by blow; a counter; down, down-forward, forward and a punch
// (the inputs show at the side as she plays them); the ball of light leaves both palms and the round is his.
// Units: 100 to the picture's height, the stage 178 wide round the middle (STAGE_W), scaled down in a narrower picture.
// Every frame a pure function of film time (engine/ENGINE.md).
import { s } from '../../engine/core.js';
import { clamp, lerp, E, spring, rng } from '../S-kit/kit.js';
import { printer } from './pics.js';
import { T, B, BEAT, EIGHTH, SIXTEENTH } from './story.js';
import { PAPER, BLUE, PINK, YEL, F } from './look.js';
import { f2, show, bump, lastOf, starD, poly, gameWord, slam, koWord, glowK, CREAM } from './gamekit.js';

const INK = '#22264A', TAU = Math.PI * 2;
/** The game's outline round a filled shape (half its stroke, picture units). */
const LINE = 1.1;
const STAGE_W = 178, FEET = 88;
/** How large the stage stands before the camera goes in on the ball (the ball's shot is 1). */
const NEAR = 0.88;
const HE = { skin: '#FF8A4C', shade: '#E8622F', suit: '#FFFFFF', fold: '#CBD6F4', shoe: '#FF8A4C', belt: '#2A2F5E', band: '#FF3B30', card: '#FFD9B0' };
const BOSS = { skin: '#8FD0F7', shade: '#5FA6DE', suit: '#8E55DB', fold: '#6B3BB5', shoe: '#FFD23F', belt: '#FFD23F', mask: '#6B3BB5', card: '#D6E8FF' };

// ====================================================================================== the poses
/**
 * A pose in the fighter's own units, facing +x, its feet's middle at 0 0: hip and chest; the head's centre and its tilt
 * (degrees); each arm [elbow, hand] and leg [knee, ankle], near (n) and far (f), a foot's toe from its ankle (nt, ft);
 * open: how far the mouth is open; x: 1 where the eyes are crossed.
 */
const TOE = [6.4, 0.6];
const pose = p => ({ tilt: 0, nt: TOE, ft: TOE, open: 0, x: 0, ...p });
const POSE = {
  idle: pose({ hip: [-2, -21], chest: [2, -41], head: [8, -59], na: [[8, -30], [18, -37]], fa: [[16, -35], [25, -44]], nl: [[10, -14], [8, -4]], fl: [[-10, -14], [-17, -4]] }),
  hurt: pose({ hip: [1, -20], chest: [-5, -40], head: [-9, -57], tilt: -16, na: [[-4, -27], [6, -22]], fa: [[6, -42], [15, -52]], nl: [[11, -14], [10, -4]], fl: [[-6, -12], [-13, -4]], open: 1, x: 1 }),
  crouch: pose({ hip: [-6, -15], chest: [2, -32], head: [10, -49], na: [[-6, -22], [2, -14]], fa: [[14, -26], [20, -36]], nl: [[12, -13], [9, -4]], fl: [[-12, -9], [-19, -4]] }),
  // the rising punch: one fist straight up, a knee drawn up, the other leg hanging
  rise: pose({ hip: [-1, -25], chest: [3, -44], head: [-1, -60], tilt: -12, na: [[17, -52], [20, -72]], fa: [[-10, -36], [-3, -27]], nl: [[15, -29], [9, -17]], fl: [[-5, -13], [-11, -3]], nt: [5.5, 3], ft: [3, 5.6], open: 1 }),
  // the parry: weight forward, an open palm meets the blow
  parry: pose({ hip: [-7, -20], chest: [1, -39], head: [7, -57], tilt: 6, na: [[14, -40], [22, -52]], fa: [[-8, -31], [0, -25]], nl: [[13, -15], [12, -4]], fl: [[-14, -12], [-22, -4]] }),
  parryLow: pose({ hip: [-7, -19], chest: [1, -38], head: [7, -56], tilt: 8, na: [[12, -30], [23, -36]], fa: [[-8, -31], [0, -25]], nl: [[13, -15], [12, -4]], fl: [[-14, -12], [-22, -4]] }),
  punch: pose({ hip: [-3, -20], chest: [6, -39], head: [12, -56], tilt: 4, na: [[-4, -30], [5, -26]], fa: [[20, -39], [36, -40]], nl: [[14, -15], [14, -4]], fl: [[-15, -13], [-25, -4]], open: 1 }),
  // the charge: turned aside, both palms cupped at the hip
  charge: pose({ hip: [-4, -18], chest: [0, -37], head: [8, -54], tilt: 4, na: [[-13, -31], [-15, -20]], fa: [[-2, -27], [-13, -15]], nl: [[13, -16], [13, -4]], fl: [[-16, -12], [-25, -4]] }),
  // the push, the cover's own: a deep lunge, both arms straight out
  push: pose({ hip: [-3, -19], chest: [5, -40], head: [12, -58], na: [[15, -34.5], [30.6, -27.8]], fa: [[18, -39.5], [30.6, -38.6]], nl: [[14, -16.5], [14, -4]], fl: [[-18, -14], [-27.5, -4]], open: 1 }),
  win: pose({ hip: [0, -22], chest: [1, -43], head: [3, -61], tilt: -4, na: [[17, -50], [21, -69]], fa: [[11, -34], [3, -27]], nl: [[8, -13], [7, -4]], fl: [[-7, -13], [-9, -4]], open: 1 }),
  chamber: pose({ hip: [1, -23], chest: [-3, -43], head: [-2, -61], na: [[-11, -34], [-3, -28]], fa: [[9, -37], [16, -45]], nl: [[16, -33], [15, -22]], fl: [[-2, -13], [-5, -4]], nt: [5, 4] }),
  kick: pose({ hip: [3, -24], chest: [-6, -42], head: [-7, -60], tilt: -6, na: [[-15, -34], [-7, -27]], fa: [[5, -40], [13, -46]], nl: [[20, -32], [37, -39]], fl: [[0, -13], [-4, -4]], nt: [2.4, -6.2], open: 1 }),
  kickLow: pose({ hip: [3, -23], chest: [-5, -42], head: [-6, -60], tilt: -4, na: [[-14, -34], [-6, -27]], fa: [[6, -39], [14, -45]], nl: [[20, -26], [37, -26]], fl: [[0, -13], [-4, -4]], nt: [2.8, -6], open: 1 }),
  reel: pose({ hip: [4, -20], chest: [-5, -39], head: [-12, -55], tilt: -20, na: [[-6, -28], [4, -24]], fa: [[7, -43], [17, -48]], nl: [[12, -14], [14, -4]], fl: [[-5, -12], [-11, -4]], open: 1, x: 1 }),
  // off its feet, the cover's own: thrown back, arms and legs left behind
  fly: pose({ hip: [8, -20], chest: [-4, -40], head: [-14, -54], tilt: -24, na: [[4, -43], [8, -55]], fa: [[7, -42], [18, -47]], nl: [[12, -12], [17, -5]], fl: [[16, -18], [24, -15]], nt: [4, -2.4], ft: [2.4, -3.4], open: 1, x: 1 }),
  down: pose({ hip: [6, -8], chest: [-14, -8], head: [-32, -11.5], tilt: -84, na: [[-10, -3.6], [1, -3.6]], fa: [[-20, -17], [-14, -25]], nl: [[17, -16], [25, -5]], fl: [[20, -6], [31, -4.6]], nt: [2.4, -5.4], ft: [1.6, -6], open: 1, x: 1 }),
};
const mixP = (a, b, q) => a.map((v, i) => (Array.isArray(v) ? mixP(v, b[i], q) : lerp(v, b[i], q)));
const mixPose = (a, b, q) => {
  const o = {};
  for (const k in a) o[k] = Array.isArray(a[k]) ? mixP(a[k], b[k], q) : k === 'x' ? (q < 0.5 ? a.x : b.x) : lerp(a[k], b[k], q);
  return o;
};

// ====================================================================================== the bout
/** The computer's kicks that land, on the beats; the punch of his own that hits nothing, a beat and a quarter before one. */
const KICKS = [B.multi + 2.5 * BEAT, B.multi + 4.5 * BEAT, B.remote + 0.5 * BEAT, B.remote + 1.5 * BEAT];
const WHIFF = B.multi + 3.25 * BEAT;
const [HIT, BALL] = T.combo;
/** Her inputs, one each on the way from the counter to the ball (s). */
const INPUTS = Array.from({ length: 4 }, (_, i) => lerp(HIT + 0.05, BALL - 0.02, i / 3));
/**
 * What each does, [film s, pose, where it stands (stage units), how high off the floor], the way to a row eased by its
 * last entry (out, unless named). Between two equal rows it holds.
 */
const his = [
  [B.multi - 9, 'idle', 58, 0], [KICKS[0] - 0.02, 'idle', 58, 0], [KICKS[0] + 0.03, 'hurt', 54, 0], [KICKS[0] + 0.16, 'hurt', 52, 0], [KICKS[0] + 0.32, 'idle', 56, 0],
  [WHIFF, 'idle', 55, 0], [WHIFF + 0.09, 'crouch', 52, 0], [WHIFF + 0.2, 'rise', 53, 3], [WHIFF + 0.35, 'rise', 55, 5], [WHIFF + 0.5, 'crouch', 58, 0, E.in2],
  [KICKS[1] - 0.01, 'crouch', 58, 0], [KICKS[1] + 0.03, 'hurt', 54, 3], [KICKS[1] + 0.22, 'hurt', 49, 0], [KICKS[1] + 0.42, 'idle', 55, 0],
  [KICKS[2] - 0.02, 'idle', 55, 0], [KICKS[2] + 0.03, 'hurt', 51, 0], [KICKS[2] + 0.16, 'hurt', 49, 0], [KICKS[2] + 0.34, 'idle', 53, 0],
  [KICKS[3] - 0.02, 'idle', 54, 0], [KICKS[3] + 0.03, 'hurt', 50, 0], [KICKS[3] + 0.16, 'hurt', 48, 0], [KICKS[3] + 0.34, 'idle', 53, 0],
  [T.parries[0] - 0.1, 'idle', 55, 0], [T.parries[0] - 0.02, 'parry', 57, 0], [T.parries[0] + 0.02, 'parry', 57, 0], [T.parries[1] - 0.01, 'parryLow', 57, 0], [T.parries[1] + 0.02, 'parryLow', 57, 0], [T.parries[2] - 0.01, 'parry', 57, 0], [T.parries[2] + 0.03, 'parry', 57, 0],
  [HIT, 'punch', 71, 0], [HIT + 0.06, 'punch', 72, 0], [HIT + 0.13, 'charge', 55, 0, E.io2], [BALL - 0.035, 'charge', 53, 0],
  [BALL, 'push', 49, 0], [T.ko2 + 0.62, 'push', 48, 0], [T.ko2 + 0.9, 'win', 54, 0, E.io2],
];
const theirs = [
  [B.multi - 9, 'idle', 122, 0],
  ...KICKS.flatMap((k, i) => [[k - 0.16, 'idle', i === 1 ? 128 : 121, 0], [k - 0.06, 'chamber', 116, 0], [k, 'kick', 106, 0], [k + 0.09, 'kick', 105, 0], [k + 0.3, 'idle', 121, 0, E.io2]]),
  // (from his third kick on: the flurry, a kick into each parry)
  ...T.parries.flatMap((p, i) => [[p - 0.027, 'chamber', 114, 0], [p, i % 2 ? 'kickLow' : 'kick', 113, 0], [p + 0.012, i % 2 ? 'kickLow' : 'kick', 113, 0]]),
  [HIT - 0.01, 'chamber', 115, 0], [HIT + 0.02, 'reel', 120, 0], [BALL - 0.03, 'reel', 129, 0],
  [BALL + 0.03, 'fly', 134, 2], [T.ko2 + 0.3, 'fly', 135, 8, q => q], [T.ko2 + 0.5, 'down', 127, 0, E.in2],
].sort((a, b) => a[0] - b[0]);
function at(track, t) {
  let i = 1;
  while (i < track.length - 1 && track[i][0] <= t) i++;
  const [t0, a, x0, y0] = track[i - 1], [t1, b, x1, y1, ease = E.out2] = track[i];
  const q = ease(clamp((t - t0) / (t1 - t0)));
  return { p: a === b ? POSE[a] : mixPose(POSE[a], POSE[b], q), x: lerp(x0, x1, q), y: lerp(y0, y1, q), idle: (a === 'idle' ? 1 - q : 0) + (b === 'idle' ? q : 0) };
}

// ====================================================================================== a fighter
/** One fighter in `parent`: set(p, x, y, face, t) stands it in the pose p. */
function fighter(P, parent, a) {
  const g = s('g', {}, parent);
  const limb = (width, fill, into = g) => {
    const els = [[BLUE, width + 2 * LINE], [fill, width]].map(([c, k]) => s('path', { d: '', fill: 'none', stroke: c, 'stroke-width': f2(k), 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, into));
    return d => els.forEach(e => e.setAttribute('d', d));
  };
  const hand = () => s('circle', { r: 4.6, fill: a.skin, stroke: BLUE, 'stroke-width': LINE }, g);
  // (back to front: the cloth's ends, the far arm and leg, the near leg, the jacket and its belt, the head, the near arm)
  const tails = [2.9, 2.5].map(w => limb(w, a.band ?? a.mask)), beltTail = limb(2.3, a.belt);
  const farArm = limb(6.4, a.skin), farHand = hand(), farSleeve = limb(8.4, a.fold);
  const farFoot = limb(5, a.shoe), farLeg = limb(9.4, a.fold), nearFoot = limb(5, a.shoe), nearLeg = limb(10.2, a.suit);
  const jacket = s('path', { d: '', fill: a.suit, stroke: BLUE, 'stroke-width': 2 * LINE, 'stroke-linejoin': 'round', style: 'paint-order:stroke' }, g);
  const cut = P.clip(cp => s('path', { d: '' }, cp)), cutPath = P.defs.lastElementChild.firstElementChild;
  const inside = s('g', { 'clip-path': cut }, g);
  const back = s('path', { d: '', fill: a.fold }, inside), bare = s('path', { d: '', fill: a.skin }, inside), belt = s('path', { d: '', fill: a.belt }, inside);
  const lapel = s('path', { d: '', fill: 'none', stroke: INK, 'stroke-width': 0.9, 'stroke-linecap': 'round' }, inside);
  const knot = limb(2, a.belt);
  // the head round its centre: skin, shade, headband or mask, eyes, brows, mouth
  const head = s('g', {}, g), R = 13;
  s('circle', { r: R, fill: a.skin, stroke: BLUE, 'stroke-width': 2 * LINE, style: 'paint-order:stroke' }, head);
  const face = s('g', { 'clip-path': P.clip(cp => s('circle', { r: R }, cp)) }, head);
  s('circle', { cx: -12, cy: 4, r: 12.4, fill: a.shade, opacity: 0.6 }, face);
  const stroke = (d, colour, width, into) => s('path', { d, fill: 'none', stroke: colour, 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, into);
  if (a.band) { s('path', { d: 'M-16 -4.4Q0 -12.2 16 -4.6V-9.6Q0 -17.4 -16 -9.4Z', fill: a.band }, face); stroke('M-16 -4.4Q0 -12.2 16 -4.6M-16 -9.4Q0 -17.4 16 -9.6', BLUE, 0.9, face); }
  else { s('path', { d: 'M-16 -5.6H16V3.6H-16Z', fill: a.mask }, face); stroke('M-16 -5.6H16M-16 3.6H16', BLUE, 0.9, face); }
  const eyes = s('g', {}, head), crossed = s('g', {}, head);
  if (a.band) {
    for (const [x, r] of [[2.6, 2], [9, 1.8]]) { s('ellipse', { cx: x, cy: 0.4, rx: r, ry: 2.9, fill: INK }, eyes); s('circle', { cx: x + 0.5, cy: -0.8, r: 0.8, fill: PAPER }, eyes); }
    stroke('M-1 -4.2L4.4 -2.4M11.6 -4.2L7.6 -2.4', INK, 1.4, eyes);
  } else s('path', { d: 'M-0.4 -3.8L5.2 -1.6Q5 1.8 2.8 1.8Q0 1.6 -0.4 -3.8ZM11.8 -3.6L7.4 -1.6Q7.4 1.6 9.2 1.8Q11.4 1.4 11.8 -3.6Z', fill: PAPER }, eyes);
  for (const x of [2.4, 9]) stroke(`M${x - 1.9} -2.4l3.8 3.8m0 -3.8l-3.8 3.8`, a.band ? INK : PAPER, 1.5, crossed);
  const shut = stroke('M3.6 7.6h4.6', INK, 1.2, head), open = s('g', {}, head);
  s('path', { d: 'M2.4 5.8Q6.4 4.6 10 5.6Q9.8 10.6 6 10.8Q2.4 10.4 2.4 5.8Z', fill: INK }, open); s('ellipse', { cx: 6, cy: 9.3, rx: 1.9, ry: 1, fill: PINK }, open);
  const nearArm = limb(6.8, a.skin), nearHand = hand(), nearSleeve = limb(9, a.suit);
  const L2 = (p, q) => `M${f2(p[0])} ${f2(p[1])}L${f2(q[0])} ${f2(q[1])}`, L3 = (p, q, r) => `${L2(p, q)}L${f2(r[0])} ${f2(r[1])}`;
  const part = (p, q, k) => [lerp(p[0], q[0], k), lerp(p[1], q[1], k)], plus = (p, d) => [p[0] + d[0], p[1] + d[1]];
  return {
    g,
    set({ hip, chest, head: hd, tilt, na, fa, nl, fl, nt, ft, open: mouth, x: down }, x, y, dir, t, rush = 0) {
      g.setAttribute('transform', `translate(${f2(x)} ${f2(FEET - y)}) scale(${dir} 1)`);
      // the body's own axes: u up the spine, n to its front
      const L = Math.hypot(chest[0] - hip[0], chest[1] - hip[1]), u = [(chest[0] - hip[0]) / L, (chest[1] - hip[1]) / L], n = [-u[1], u[0]];
      const at2 = (a1, b1) => `${f2(hip[0] + n[0] * a1 + u[0] * b1)} ${f2(hip[1] + n[1] * a1 + u[1] * b1)}`, pt = (a1, b1) => [hip[0] + n[0] * a1 + u[0] * b1, hip[1] + n[1] * a1 + u[1] * b1];
      const d = `M${at2(-8, -1.6)}Q${at2(-10.6, L * 0.5)} ${at2(-6, L)}Q${at2(-2, L + 7.4)} ${at2(5, L + 4)}Q${at2(11, L)} ${at2(8.6, L * 0.55)}Q${at2(9.4, 4)} ${at2(8, -1.6)}Q${at2(0, -5)} ${at2(-8, -1.6)}Z`;
      jacket.setAttribute('d', d); cutPath.setAttribute('d', d);
      back.setAttribute('d', `M${at2(-14, -6)}L${at2(-14, L + 8)}L${at2(-3.4, L + 6)}Q${at2(-7.4, L * 0.5)} ${at2(-3.6, -6)}Z`);
      bare.setAttribute('d', `M${at2(1.4, L + 9)}L${at2(13, L + 6)}L${at2(9.6, L * 0.52)}Q${at2(3.4, L * 0.7)} ${at2(1.4, L + 9)}Z`);
      lapel.setAttribute('d', `M${at2(1.4, L + 8)}Q${at2(3.2, L * 0.72)} ${at2(9.4, L * 0.52)}M${at2(6, L * 0.62)}Q${at2(1.4, L * 0.34)} ${at2(-4, 5)}`);
      belt.setAttribute('d', `M${at2(-13, 5.8)}Q${at2(0, 2)} ${at2(13, 5.8)}V0L${at2(13, 1)}Q${at2(0, -2.6)} ${at2(-13, 1)}Z`.replace('V0L', 'L'));
      const kn = pt(6, 3), sway = Math.sin(t * 7) * 1.4;
      knot(`${L2(kn, [kn[0] + 3 + sway * 0.6, kn[1] + 7.4])}${L2(kn, [kn[0] - 1.6 + sway * 0.6, kn[1] + 7.8])}`);
      // the cloth streams behind him, longer and flatter with a rush of wind (the push)
      const nape = plus(hd, [-11.6 * Math.cos((tilt * Math.PI) / 180), -6 - 11 * Math.sin((tilt * Math.PI) / 180) * 0.6]), w1 = Math.sin(t * 9), w2 = Math.sin(t * 9 + 1.6), long = 14 + 8 * rush;
      tails[0](`M${f2(nape[0] + 2)} ${f2(nape[1])}q${f2(-long * 0.45)} ${f2(-3.4 + w1 * 1.6)} ${f2(-long * 0.72)} ${f2(1.4 + w1)}t${f2(-long * 0.42)} ${f2(-2.2 + w2 * 2 + 5 * (1 - rush))}`);
      tails[1](`M${f2(nape[0] + 2)} ${f2(nape[1] + 2)}q${f2(-long * 0.4)} ${f2(1.4 + w2)} ${f2(-long * 0.62)} ${f2(5 + w2 - 1.6 * rush)}t${f2(-long * 0.36)} ${f2(1 + w1 * 1.6 + 5 * (1 - rush))}`);
      const hb = pt(-8, 3);
      beltTail(`M${f2(hb[0])} ${f2(hb[1])}q${f2(-5 - 3 * rush)} ${f2(-1.4 + w2)} ${f2(-8 - 5 * rush)} ${f2(2 + w2 + 5 * (1 - rush))}t${f2(-4 - 3 * rush)} ${f2(-1 + w1 + 3 * (1 - rush))}`);
      const nearS = pt(-1.6, L - 2.4), farS = pt(4.4, L - 0.6);
      farArm(L3(farS, fa[0], fa[1])); farSleeve(L2(farS, part(farS, fa[0], 1))); farHand.setAttribute('cx', f2(fa[1][0])); farHand.setAttribute('cy', f2(fa[1][1]));
      nearArm(L3(nearS, na[0], na[1])); nearSleeve(L2(nearS, part(nearS, na[0], 0.98))); nearHand.setAttribute('cx', f2(na[1][0])); nearHand.setAttribute('cy', f2(na[1][1]));
      const nearH = pt(1.4, -0.6), farH = pt(-2.4, 0.4);
      farFoot(L2(plus(fl[1], [0, 0.4]), plus(fl[1], ft))); farLeg(L3(farH, fl[0], part(fl[0], fl[1], 0.86)));
      nearFoot(L2(plus(nl[1], [0, 0.4]), plus(nl[1], nt))); nearLeg(L3(nearH, nl[0], part(nl[0], nl[1], 0.86)));
      head.setAttribute('transform', `translate(${f2(hd[0])} ${f2(hd[1])}) rotate(${f2(tilt)})`);
      show(eyes, !down); show(crossed, !!down); show(open, mouth > 0.5); show(shut, mouth <= 0.5);
    },
  };
}
/** A fighter's head for its portrait, facing +x (radius 5.6). */
function portrait(parent, a) {
  const g = s('g', {}, parent), line = (d, c, w, into = g) => s('path', { d, fill: 'none', stroke: c, 'stroke-width': w, 'stroke-linecap': 'round' }, into);
  s('circle', { r: 5.6, fill: a.skin, stroke: BLUE, 'stroke-width': 0.8 }, g);
  if (a.band) s('path', { d: 'M-5.4 -1.7Q0 -4.4 5.4 -1.7V-4Q0 -6.4 -4.6 -4Z', fill: a.band }, g); else s('path', { d: 'M-5.5 -2.4H5.5V1H-5.5Z', fill: a.mask }, g);
  const eyes = s('g', {}, g), crossed = s('g', {}, g);
  for (const x of [1, 3.6]) s('ellipse', { cx: x, cy: a.band ? 0.3 : -0.7, rx: 0.65, ry: a.band ? 1.05 : 0.9, fill: a.band ? INK : PAPER }, eyes);
  for (const x of [0.6, 3.4]) line(`M${x - 0.8} -1.5l1.6 1.6m0 -1.6l-1.6 1.6`, a.band ? INK : PAPER, 0.6, crossed);
  return { g, eyes, crossed };
}

// ====================================================================================== the picture
/** The HUD (picture units): the bars' top, height, outer inset and the gap round the clock; a portrait's size. */
const HUD = { top: 5, h: 6.4, inset: 19, gap: 10.4, port: 13.4 };
/** The K.O.'s middle: under their faces, over the light as it goes out. */
const KO_Y = 57;
/** The lives as the bout stands when the fight comes in: his last sliver, theirs. */
const LIFE = { his: 0.07, theirs: 0.42, clock: 31 };

export function fightPic(svg, w, hh, L) {
  const u = hh / 100, W = w / u, cx = W / 2, small = w < 420, P = printer(svg, small ? 0.8 : 0.5, small);
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, svg);
  const grad = (stops, radial = false) => {
    const id = P.uid(), g = s(radial ? 'radialGradient' : 'linearGradient', radial ? { id } : { id, x1: 0, y1: 0, x2: 0, y2: 1 }, P.defs);
    for (const [o, c, a = 1] of stops) s('stop', { offset: o, 'stop-color': c, 'stop-opacity': a }, g);
    return `url(#${id})`;
  };
  const clip = (into, build) => s('g', { 'clip-path': P.clip(build) }, into);
  const line = (d, colour, width, into) => s('path', { d, fill: 'none', stroke: colour, 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, into);

  // ---- a castle roof at sunset: the great low sun, the hills and the castle in violet, petals, the watching crowd at the
  // rail, a floor of planks. The camera goes in a little on the ball (cam)
  const cam = s('g', {}, root), scene = s('g', {}, cam);
  s('rect', { x: -20, y: -20, width: W + 40, height: 90, fill: grad([[0, '#6C4BC4'], [0.42, '#E56BA8'], [0.78, '#FFB07A']]) }, scene);
  s('circle', { cx, cy: 47, r: 46, fill: grad([[0, '#FFF3B8', 0.95], [0.5, '#FFD27A', 0.55], [1, '#FFB07A', 0]], true) }, scene);
  s('circle', { cx, cy: 47, r: 25, fill: '#FFF0A8' }, scene);
  s('path', { d: `M-20 66V54Q18 44 34 53T72 54Q96 46 120 55T${f2(W + 20)} 50V66Z`, fill: '#B070C8', opacity: 0.75 }, scene);
  const castle = (x, y, k, tiers) => { let d = '', top = y; for (let i = 0; i < tiers; i++) { const rw = (9 + 4.2 * i) * k, h = 5 * k; d += `M${f2(x - rw)} ${f2(top + h)}Q${f2(x - rw * 0.62)} ${f2(top + h * 0.7)} ${f2(x - rw * 0.5)} ${f2(top)}H${f2(x + rw * 0.5)}Q${f2(x + rw * 0.62)} ${f2(top + h * 0.7)} ${f2(x + rw)} ${f2(top + h)}Z M${f2(x - rw * 0.62)} ${f2(top + h)}h${f2(rw * 1.24)}v${f2(4.4 * k)}h${f2(-rw * 1.24)}Z`; top += h + 4.4 * k; } return `${d}M${f2(x - 15 * k)} ${f2(top)}H${f2(x + 15 * k)}V68H${f2(x - 15 * k)}Z`; };
  s('path', { d: castle(W * 0.1, 25, 1.05, 3), fill: '#7A48B4' }, scene);
  s('path', { d: castle(W - W * 0.073, 34, 0.86, 3), fill: '#8A55C2' }, scene);
  const R = rng(31), fans = [];
  if (!small) for (const [x0, x1] of [[0.2, 0.34], [0.68, 0.82]]) for (let i = 0; i < 4; i++) {
    const g = s('g', {}, scene), x = W * lerp(x0, x1, i / 3), tone = ['#8A4FA8', '#9A5CB8', '#7E469C'][i % 3], r = 3 + R() * 0.7;
    s('ellipse', { cx: f2(x), cy: 66, rx: f2(r * 1.6), ry: f2(r * 1.6), fill: tone }, g); s('circle', { cx: f2(x), cy: f2(60.6 - R()), r: f2(r), fill: tone }, g);
    fans.push({ g, ph: R() });
  }
  s('rect', { x: -20, y: 66, width: W + 40, height: 56, fill: '#E79A5C' }, scene);
  let floor = ''; for (let i = -14; i <= 14; i++) floor += `M${f2(cx + i * 9)} 66L${f2(cx + i * 24)} 102`; for (const y of [70, 76, 85, 96]) floor += `M-20 ${y}H${f2(W + 20)}`;
  line(floor, '#B9683A', 0.6, scene);
  s('rect', { x: -20, y: 64.6, width: W + 40, height: 2.6, fill: '#7A3F6B' }, scene);
  const petals = Array.from({ length: small ? 0 : 9 }, () => ({ el: s('path', { d: 'M0 0Q1.6 -1.6 3 0Q1.6 1.2 0 0Z', fill: '#FFC4DE', stroke: '#D9639E', 'stroke-width': 0.25 }, scene), x: R(), y: R(), v: 0.6 + R() * 0.6 }));

  // ---- the fight on the stage: shadows, the light's push, the two, the light, what flies off a hit
  const kw = Math.min(1, W / 150), stage = s('g', {}, cam);
  const inkL = P.layer(stage).l;
  const shadows = [0, 1].map(() => s('ellipse', { cy: FEET + 1.6, rx: 22, ry: 3, fill: '#7A3F6B', opacity: 0.42 }, inkL));
  const push = s('g', {}, inkL);
  const streaks = line('', '#CFF6FF', 1.5, push), wake = s('path', { d: '', fill: '#46B4FF', opacity: 0.9 }, push), core = s('path', { d: '', fill: '#D9FAFF' }, push);
  const boss = fighter(P, inkL, BOSS), he = fighter(P, inkL, HE);
  const speed = line('', PAPER, 1.3, inkL);
  const ball = s('g', {}, inkL), burst = s('g', {}, ball);
  s('path', { d: starD(23.6, 15, 13, 0.2), fill: PAPER, stroke: BLUE, 'stroke-width': LINE, 'stroke-linejoin': 'round' }, burst);
  s('path', { d: starD(19.8, 13, 13, 0.42), fill: '#7FE3FF' }, burst);
  s('circle', { r: 12.6, fill: grad([[0, '#FFFFFF'], [0.42, '#E4FCFF'], [0.72, '#6FD3FF'], [1, '#2F7DF6']], true), stroke: BLUE, 'stroke-width': LINE }, ball);
  const swirl = line('M-8.4 -3.6Q-3 -10.4 5.4 -8M8.8 2.6Q4.4 9.8 -4.6 8.4M-4.6 1.4Q-1.6 -4.4 4 -1.8', PAPER, 1.5, ball);
  const spark = s('g', {}, inkL);
  s('path', { d: starD(15, 6, 12), fill: PAPER, stroke: BLUE, 'stroke-width': 0.7, 'stroke-linejoin': 'round' }, spark);
  s('path', { d: starD(10.5, 4.6, 8), fill: YEL }, spark); s('path', { d: starD(5.6, 2.6, 8, 0), fill: '#FF8A3D' }, spark);
  const parryG = s('g', {}, inkL);
  s('path', { d: starD(14, 5.6, 10), fill: '#46B4FF', stroke: BLUE, 'stroke-width': 0.7, 'stroke-linejoin': 'round' }, parryG); s('path', { d: starD(7.4, 3.4, 10, 0), fill: '#E8F8FF' }, parryG);
  const ring = s('circle', { fill: 'none', stroke: '#CFF6FF' }, inkL);
  const arc = line('', YEL, 3, inkL);

  // ---- the HUD as the genre reads: a bar each in fifths, the clock, the round, the portraits and the names; at the foot
  // each one's meter: his fills with the parries and the ball spends it
  const hud = s('g', {}, root), { top, h, inset, gap, port: z } = HUD;
  const bars = [[-1, HE, L.names.cong, '#FF3B30'], [1, BOSS, L.game.cpu, YEL]].map(([sd, who, name, colour]) => {
    const o = sd < 0 ? inset : W - inset, i = cx + sd * gap, d = poly([[o, top], [i, top], [i + sd * 2.4, top + h], [o, top + h]]), len = Math.abs(i - o);
    s('path', { d, fill: PAPER, stroke: PAPER, 'stroke-width': 2.4, 'stroke-linejoin': 'round' }, hud); s('path', { d, fill: '#2B2F5C' }, hud);
    const inner = clip(hud, cp => s('path', { d }, cp)), [lost, life] = ['#FF9C8F', colour].map(fill => s('rect', { y: top, height: h, fill }, inner));
    if (!small) line([1, 2, 3, 4].map(k => `M${f2(o - sd * len * k / 5)} ${top}v${h}`).join(''), '#2B2F5C', 0.4, inner);
    s('path', { d, fill: 'none', stroke: BLUE, 'stroke-width': 0.9, 'stroke-linejoin': 'round' }, hud);
    const x = sd < 0 ? 3.4 : W - 3.4 - z, y = 3;
    s('rect', { x: x - 0.8, y: y - 0.8, width: z + 1.6, height: z + 1.6, rx: 2.8, fill: PAPER }, hud); s('rect', { x, y, width: z, height: z, rx: 2.2, fill: who.card }, hud);
    const face = portrait(clip(hud, cp => s('rect', { x, y, width: z, height: z, rx: 2.2 }, cp)), who);
    face.g.setAttribute('transform', `translate(${f2(x + z / 2)} ${f2(y + z * 0.56)}) scale(${-sd} 1)`);
    s('rect', { x, y, width: z, height: z, rx: 2.2, fill: 'none', stroke: BLUE, 'stroke-width': 0.9 }, hud);
    if (!small) gameWord(hud, name, 5, { fill: PAPER, font: F.say, anchor: sd < 0 ? 'start' : 'end' }).setAttribute('transform', `translate(${f2(sd < 0 ? inset + 0.4 : W - inset - 0.4)} 16.8)`);
    // (the meter at the foot)
    const mw = Math.min(46, W * 0.26), mx = sd < 0 ? 5 : W - 5 - mw;
    s('rect', { x: f2(mx), y: 94, width: f2(mw), height: 3.2, rx: 1.2, fill: '#2B2F5C', stroke: PAPER, 'stroke-width': 1 }, hud);
    const meter = s('rect', { y: 94.4, height: 2.4, rx: 0.9, fill: sd < 0 ? '#7FE3FF' : '#B57CEB' }, hud);
    const set = (el, k) => { const v = Math.max(0, len * k); el.setAttribute('x', f2(sd < 0 ? o : o - v)); el.setAttribute('width', f2(v)); };
    return { face, fill(k, gone) { set(life, k); set(lost, Math.max(k, gone)); }, life, charge(k, gold) { const v = (mw - 0.8) * k; meter.setAttribute('x', f2(sd < 0 ? mx + 0.4 : mx + mw - 0.4 - v)); meter.setAttribute('width', f2(v)); meter.setAttribute('fill', gold ? YEL : sd < 0 ? '#7FE3FF' : '#B57CEB'); } };
  });
  const hex = poly([[cx - 6.8, 1.6], [cx + 6.8, 1.6], [cx + 9.6, 9], [cx + 6.8, 16.4], [cx - 6.8, 16.4], [cx - 9.6, 9]]);
  s('path', { d: hex, fill: PAPER, stroke: PAPER, 'stroke-width': 2.4, 'stroke-linejoin': 'round' }, hud); s('path', { d: hex, fill: '#2B2F5C', stroke: YEL, 'stroke-width': 0.9, 'stroke-linejoin': 'round' }, hud);
  const clocks = {}, clockAt = n => { if (!clocks[n]) { clocks[n] = gameWord(hud, String(n), 9, { font: F.brand, fill: YEL }); clocks[n].setAttribute('transform', `translate(${f2(cx)} 9.3)`); } return clocks[n]; };
  const stars = small ? [] : [-1, 1].flatMap(sd => [0, 1].map(i => {
    const g = s('g', { transform: `translate(${f2(cx + sd * (14.2 + i * 4.6))} 15.8)` }, hud);
    s('path', { d: starD(2, 0.9), fill: '#2B2F5C', stroke: PAPER, 'stroke-width': 0.5, 'stroke-linejoin': 'round' }, g);
    return { sd, i, on: s('path', { d: starD(2, 0.9), fill: YEL, stroke: BLUE, 'stroke-width': 0.5, 'stroke-linejoin': 'round' }, g) };
  }));
  let parryTag = null, parryWord = null;
  if (!small) {
    const rp = s('g', { transform: `translate(${f2(cx)} 20.6)` }, hud);
    s('rect', { x: -11.4, y: -2.4, width: 22.8, height: 4.8, rx: 2.4, fill: '#2B2F5C', stroke: PAPER, 'stroke-width': 0.6 }, rp); gameWord(rp, 'ROUND 2', 3, { font: F.brand, fill: PAPER, edge: '#2B2F5C' });
    for (const [x, word, fill, anchor] of [[5.6, 'SUPER', PAPER, 'start'], [W - 5.6, 'EX', PAPER, 'end']]) gameWord(hud, word, 3.3, { font: F.brand, fill, anchor, edge: '#2B2F5C' }).setAttribute('transform', `translate(${f2(x)} 91.4)`);
    parryTag = s('g', {}, hud); s('path', { d: 'M-14 -4.6H15L12.8 4.6H-16.2Z', fill: '#2B2F5C', stroke: '#7FE3FF', 'stroke-width': 0.9, 'stroke-linejoin': 'round' }, parryTag);
    parryWord = gameWord(parryTag, 'PARRY!', 4.6, { font: F.brand, fill: '#E8F8FF' });
  }
  // her inputs at the side: down, down-forward, forward, a fist
  const keys = small ? [] : INPUTS.map((_, i) => {
    const g = s('g', {}, hud);
    s('rect', { x: -4.6, y: -4.6, width: 9.2, height: 9.2, rx: 2.4, fill: i === 3 ? PINK : PAPER, stroke: BLUE, 'stroke-width': 0.9 }, g);
    if (i < 3) s('path', { d: 'M-2.8 -0.7H0.4V-2.6L3 0L0.4 2.6V0.7H-2.8Z', fill: BLUE, transform: `rotate(${[90, 45, 0][i]})` }, g);
    else s('path', { d: 'M-2.6 -1.4Q-2.6 -2.6 -1.4 -2.6H1.4Q2.8 -2.6 2.8 -1V0.8Q2.8 2.6 1 2.6H-1Q-2.6 2.6 -2.6 1ZM-1 -2.4V-0.4M0.7 -2.4V-0.4', fill: PAPER, stroke: BLUE, 'stroke-width': 0.6 }, g);
    return g;
  });

  // ---- K.O.: rays behind, the word; the cream glow
  const koG = s('g', {}, root), rays = s('g', {}, koG);
  { let d = ''; for (let i = 0; i < 16; i++) { const a0 = (i / 16) * TAU, a1 = a0 + Math.PI / 18, R2 = 1.2 * W; d += `M0 0L${f2(Math.cos(a0) * R2)} ${f2(Math.sin(a0) * R2)}L${f2(Math.cos(a1) * R2)} ${f2(Math.sin(a1) * R2)}Z`; } s('path', { d, fill: '#FFF6C8', opacity: 0.36 }, rays); }
  const ko = s('g', {}, koG); koWord(P, ko, L.game.ko, Math.min(30, W * 0.22));
  const flash = s('rect', { x: -1, y: -1, width: f2(W + 2), height: 102, fill: CREAM }, root);

  return {
    set(t, bt = t) {
      P.step(bt);
      const a = at(his, t), b = at(theirs, t), breath = f => 1.1 * Math.abs(Math.sin(t * Math.PI * 2 + f));
      const lift = (p, y) => (y ? { ...p, hip: [p.hip[0], p.hip[1] - y], chest: [p.chest[0], p.chest[1] - y * 1.2], head: [p.head[0], p.head[1] - y * 1.3], na: p.na.map(v => [v[0], v[1] - y]), fa: p.fa.map(v => [v[0], v[1] - y]) } : p);
      const rush = clamp((t - BALL + 0.03) / 0.06) * (1 - clamp((t - T.ko2 - 0.6) / 0.3)), drift = 0.7 * Math.sin(t * 22) * rush;
      he.set(lift(a.p, a.idle * breath(0) - 0.6), a.x + drift, a.y, 1, t, rush);
      boss.set(lift(b.p, b.idle * breath(1.1)), b.x, b.y, -1, t, t >= BALL ? 1 : 0);
      [a, b].forEach((f, i) => { shadows[i].setAttribute('cx', f2(f.x)); shadows[i].setAttribute('rx', f2((i && t >= T.ko2 + 0.4 ? 30 : 22) * (1 - f.y / 40))); });

      // the light: gathering between his palms at the hip, then out of them into the computer; it stands until the K.O. has
      // landed and goes out
      const px = a.x + 34, hold = clamp((t - BALL + 0.03) / 0.05), out = clamp((t - T.ko2 - 0.2) / 0.3), gather = clamp((t - HIT - 0.12) / (BALL - HIT - 0.16));
      const on = t >= HIT + 0.12 && out < 1, bx = lerp(a.x - 15, 99, E.out2(hold)), by = lerp(FEET - 17, 55, E.out2(hold));
      show(ball, on); show(burst, hold > 0); show(push, on && hold > 0);
      if (on) {
        const k = hold > 0 ? lerp(0.8, 1, E.out2(hold)) * (1 + 0.05 * Math.sin(t * 40)) + 0.5 * out : 0.2 + 0.5 * E.out2(gather);
        ball.setAttribute('transform', `translate(${f2(bx)} ${f2(by)}) scale(${f2(k)})`); ball.setAttribute('opacity', f2(1 - out));
        burst.setAttribute('transform', `rotate(${f2(t * 160)})`); swirl.setAttribute('transform', `rotate(${f2(t * -300)})`);
        push.setAttribute('opacity', f2(1 - out));
        const x0 = px + 1, xe = bx - 2;
        streaks.setAttribute('d', `M${f2(x0)} 47.5H${f2(xe)}M${f2(x0 - 4)} 63H${f2(xe)}`);
        wake.setAttribute('d', `M${f2(x0)} 55Q${f2(xe - 9)} 41 ${f2(xe + 4)} 41L${f2(xe + 4)} 69Q${f2(xe - 9)} 69 ${f2(x0)} 55Z`);
        core.setAttribute('d', `M${f2(x0 + 2)} 55Q${f2(xe - 5)} 46 ${f2(xe + 2)} 47V63Q${f2(xe - 5)} 64 ${f2(x0 + 2)} 55Z`);
      }
      // his rising punch's trail; the computer's speed lines as it flies
      const wq = (t - WHIFF - 0.09) / 0.32;
      arc.setAttribute('d', wq > 0 && wq < 1 ? `M${f2(a.x + 25)} ${f2(FEET - a.y - 20)}Q${f2(a.x + 31)} ${f2(FEET - a.y - 48)} ${f2(a.x + 21)} ${f2(FEET - a.y - 74)}` : ''); arc.setAttribute('opacity', f2(1 - clamp(wq) ** 2));
      const flying = t >= BALL + 0.02 && t < T.ko2 + 0.34;
      speed.setAttribute('d', flying ? `M${f2(b.x + 22)} ${f2(58 - b.y)}l9 -4M${f2(b.x + 20)} ${f2(67 - b.y)}l11 -1M${f2(b.x + 17)} ${f2(76 - b.y)}l10 1.4` : '');

      // a kick landing on him, the counter landing on the computer; a parry's blue flash and ring
      const lk = lastOf(KICKS, t), hitT = t >= HIT ? HIT : lk, sq = hitT == null || t >= BALL ? 2 : (t - hitT) / 0.2;
      show(spark, sq < 1);
      if (sq < 1) spark.setAttribute('transform', `translate(${hitT === HIT ? 108 : 68} ${hitT === HIT ? 49 : 48}) rotate(${f2(40 * sq)}) scale(${f2(lerp(0.5, 1.15, E.out2(sq)) * (1 - 0.6 * sq))})`);
      const pl = lastOf(T.parries, t), pq = pl == null || t >= HIT ? 2 : (t - pl) / 0.075;
      show(parryG, pq < 1); show(ring, pq < 1);
      if (pq < 1) {
        const i = T.parries.indexOf(pl), y = i % 2 ? 54 : 40;
        parryG.setAttribute('transform', `translate(83 ${y}) rotate(${f2(22 * i + 30 * pq)}) scale(${f2(lerp(1.05, 0.72, E.out2(pq)))})`); parryG.setAttribute('opacity', f2(1 - pq * pq * 0.7));
        ring.setAttribute('cx', 83); ring.setAttribute('cy', y); ring.setAttribute('r', f2(10 + 14 * E.out3(pq))); ring.setAttribute('stroke-width', f2(2.6 * (1 - pq)));
      }

      // the lives, the meters, the clock, the rounds, the portraits
      const l0 = t >= BALL ? LIFE.theirs * 0.62 : LIFE.theirs, l1 = t >= BALL ? 0 : t >= HIT ? LIFE.theirs * 0.62 : LIFE.theirs, h0 = t >= BALL ? BALL : HIT;
      bars[1].fill(lerp(l0, l1, E.out2(clamp((t - h0) / 0.1))), lerp(l0, l1, E.in2(clamp((t - h0 - 0.2) / 0.35))));
      bars[0].fill(LIFE.his, LIFE.his); bars[0].life.setAttribute('opacity', f2(0.72 + 0.28 * Math.cos(t * 16)));
      const parried = T.parries.filter(p => t >= p).length, full = 0.7 + 0.1 * parried;
      bars[0].charge(t >= BALL - 0.03 ? full * (1 - clamp((t - BALL + 0.03) / 0.1)) : full, parried === 3); bars[1].charge(0.62, false);
      for (const k in clocks) show(clocks[k], false); show(clockAt(Math.max(1, Math.floor(LIFE.clock - (Math.min(t, T.ko2) - B.multi)))), true);
      const beaten = t >= BALL;
      show(bars[1].face.eyes, !beaten); show(bars[1].face.crossed, beaten); show(bars[0].face.eyes, !a.p.x); show(bars[0].face.crossed, !!a.p.x);
      for (const st of stars) {
        const won = st.i === 0 && (st.sd > 0 || t >= T.ko2 + 0.45);
        show(st.on, won);
        if (won && st.sd < 0) st.on.setAttribute('transform', `scale(${f2(spring(t - T.ko2 - 0.45, 0.4, 3.4))})`);
      }
      // the parries' count, gone as the counter lands
      if (parryTag) {
        show(parryTag, parried > 0 && t < HIT);
        if (parried > 0 && t < HIT) { parryTag.setAttribute('transform', `translate(24 31) rotate(-6) scale(${f2(1 + 0.25 * (1 - clamp((t - pl) / 0.08)))})`); for (const el of parryWord.children) el.textContent = `PARRY x${parried}!`; }
      }
      // her inputs, each popping in as she plays it, gone with the K.O.
      keys.forEach((g, i) => { const q = t - INPUTS[i], gone = clamp((t - T.ko2) / 0.12); show(g, q >= 0 && gone < 1); if (q >= 0 && gone < 1) { g.setAttribute('transform', `translate(9.6 ${f2(29 + i * 11.4)}) scale(${f2(spring(q, 0.5, 7))})`); g.setAttribute('opacity', f2(1 - gone)); } });

      // the crowd on the beats, up on the hits and the K.O.; the petals across the sun
      fans.forEach(({ g, ph }) => { const q = ((((t - ph * SIXTEENTH) % BEAT) + BEAT) % BEAT) / EIGHTH; g.setAttribute('transform', `translate(0 ${f2(-(q < 1 ? 0.9 * Math.sin(Math.PI * q) : 0) - 2 * bump(t, HIT + ph * 0.04, 0.22) - 4 * bump(t, T.ko2 + ph * 0.06, 0.42))})`); });
      petals.forEach(({ el, x, y, v }) => { const q = (((x + t * 0.05 * v) % 1) + 1) % 1; el.setAttribute('transform', `translate(${f2(lerp(W + 6, -10, q))} ${f2(16 + ((y * 46 + q * 34) % 50) + 2 * Math.sin(t * 2 + y * 9))}) rotate(${f2(t * 90 * v + x * 360)})`); });
      // the camera in on the ball, home after the K.O.
      const zq = E.out3(clamp((t - BALL + 0.05) / 0.09)) * (1 - E.io2(clamp((t - T.ko2 - 0.5) / 0.4)));
      cam.setAttribute('transform', `translate(${f2(cx)} 60) scale(${f2(1 + 0.05 * zq)}) translate(${f2(-cx)} -60)`);
      stage.setAttribute('transform', `translate(${f2(cx)} ${FEET}) scale(${f2(kw * lerp(NEAR, 1, zq))}) translate(${-STAGE_W / 2} ${-FEET})`);

      const kq = slam(t, T.ko2);
      show(koG, kq > 0);
      if (kq > 0) { ko.setAttribute('transform', `translate(${f2(cx)} ${KO_Y}) rotate(-5) scale(${f2(kq)})`); rays.setAttribute('transform', `translate(${f2(cx)} ${KO_Y}) rotate(${f2(t * 30)}) scale(${f2(Math.min(1, (t - T.ko2) / 0.15))})`); }
      const gk = glowK(t, T.ko2);
      show(flash, gk > 0); if (gk > 0) flash.setAttribute('opacity', f2(gk));
    },
  };
}
