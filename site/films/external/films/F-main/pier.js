// F-main · 小圆 at the pier at golden hour, drawn big for two moments, each a scene that covers the frame while it plays
// (the room runs on under it). The opening's second shot: she films the sea with her phone held up, a paper cone of
// fries in her other hand; out of the sun's glint (where 阿点's sparkle flew) a seagull dives along the diagonal and
// snatches the fries from her hand at the frame's centre on T.bang, then flies off to the left with them while she
// gapes, still filming (the seagull everyone has seen steal a chip, and the first film's 去码头整点薯条). The phone bar:
// her phone in her mitts shows Piik's room page in its Minimal phone layout (minimal.js); her tap on the empty TV's
// 开始分享 brings up the source sheet,
// her tap on 摄像头 shares her camera, and its picture of the pier stands on her phone under the sharing badge. One
// pier for both (pierBg): the sky gold in the opening and at sunset by the phone bar, the sun in its glow, the sea and
// the sun's light on it, a sailboat, the railing's plank, posts and rope, the deck's boards, the gulls about; her
// camera's picture is pierPic (pics.js), its colours PIER. As everywhere in the film, a screen faces the viewer. Her
// phone is plain, with no brand. Every frame a pure function of film time (engine/ENGINE.md).
import { h, s } from '../../engine/core.js';
import { clamp, lerp, E, rng, ring, pressK, spring, spray } from '../S-kit/kit.js';
import { painter, pawn } from '../S-kit/cast.js';
import { PAWN, UI, ic, box } from '../S-kit/ui.js';
import { minimalPhone } from './minimal.js';
import { pierPic, gullFly, PIER } from './pics.js';
import { liner } from './eggs.js';
import { T, B } from './story.js';
import { PAPER, BLUE, PINK, YEL, F, PAINTER, frameSvg } from './look.js';

const f2 = v => (+v).toFixed(2);
const FW = 1920, FH = 1080;
const show = (el, on) => { el.style.display = on ? '' : 'none'; };
const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
const fourStar = k => `M0 ${f2(-k)}L${f2(0.26 * k)} ${f2(-0.26 * k)}L${f2(k)} 0L${f2(0.26 * k)} ${f2(0.26 * k)}L0 ${f2(k)}L${f2(-0.26 * k)} ${f2(0.26 * k)}L${f2(-k)} 0L${f2(-0.26 * k)} ${f2(-0.26 * k)}Z`;
/** A point [x, y] turned by deg and scaled by k. */
const turn = ([x, y], deg, k) => { const a = (deg * Math.PI) / 180; return [(x * Math.cos(a) - y * Math.sin(a)) * k, (x * Math.sin(a) + y * Math.cos(a)) * k]; };
/** The frame's own camera for a shot drawn in screen px: set(k) pushes in about the centre. */
function shotCam(root) {
  const el = h('div', { class: 'abs' }, root);
  Object.assign(el.style, { left: '0px', top: '0px', width: FW + 'px', height: FH + 'px', transformOrigin: '960px 540px' });
  return { el, set(k) { el.style.transform = `scale(${k.toFixed(4)})`; } };
}

// ---------------------------------------------------------------- the pier
/**
 * The pier (screen px), the real evening her camera photographs (pierPic, in the same colours): the sky (sky: its
 * colours, gold while the sun is up in the opening, the sunset's by the phone bar), long clouds lit from under, the sun
 * in its glow (sun: its centre; set low, the sea takes its foot), a headland low on the horizon away from it, the sea
 * from the sky's warmth at the horizon to deep blue, its swell and the sun's path of light on it, a sailboat, the gulls
 * about (GULLS_BIG: each one's height, start across, drift a second, size); the railing (RAIL: the plank's top, the
 * rope's height and sag, the posts' foot and step): a top plank with its grain, its sunlit edge and its shadow, posts
 * lit on the sun's side, a rope slung between them; the deck's boards (DECK: their seams, closer with distance, the
 * joints' step along them).
 */
const HORIZON = 600, RAIL = { top: 716, rope: 790, sag: 30, foot: 892, step: 190 };
const DECK = { board: '#E7B07A', seam: '#C98E58', seams: [930, 974, 1026], joint: 380 };
const GULLS_BIG = [[150, 0.1, 0.05, 1.3], [250, 0.62, -0.04, 1], [110, 0.4, 0.03, 0.8]];
function pierBg(root, { sun, sky = PIER.sky }) {
  const svg = frameSvg(root);
  const defs = s('defs', {}, svg);
  let nGrad = 0;
  const grad = (stops, radial) => {
    const id = `fmPier${sun[0]}g${++nGrad}`, gr = s(radial ? 'radialGradient' : 'linearGradient', radial ? { id } : { id, x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    stops.forEach(([o, c, a = 1]) => s('stop', { offset: o, 'stop-color': c, 'stop-opacity': a }, gr));
    return `url(#${id})`;
  };
  s('rect', { width: FW, height: HORIZON + 4, fill: grad(sky.map((c, i, a) => [i / (a.length - 1), c])) }, svg);
  s('circle', { cx: sun[0], cy: sun[1], r: 520, fill: grad([[0, '#FFF7CF', 0.9], [0.2, PIER.halo, 0.5], [1, '#FF9C6E', 0]], true) }, svg);
  for (const [x, y, w] of [[120, 150, 520], [880, 250, 600], [260, 360, 420], [1240, 420, 380]]) {
    s('rect', { x, y, width: w, height: 22, rx: 11, fill: PIER.cloud, opacity: 0.85 }, svg);
    s('rect', { x: x + 26, y: y + 14, width: w - 52, height: 9, rx: 4.5, fill: PIER.cloudLit }, svg);
  }
  s('circle', { cx: sun[0], cy: sun[1], r: 96, fill: PIER.sun }, svg);
  const hx = sun[0] > FW / 2 ? 0 : FW - 720;
  s('path', { d: `M${hx - 20} ${HORIZON + 4}V${HORIZON - 26}Q${hx + 160} ${HORIZON - 64} ${hx + 360} ${HORIZON - 24}Q${hx + 520} ${HORIZON - 12} ${hx + 740} ${HORIZON - 4}V${HORIZON + 4}Z`, fill: PIER.land, opacity: 0.8 }, svg);
  s('rect', { y: HORIZON, width: FW, height: FH - HORIZON, fill: grad(PIER.sea.map((c, i, a) => [(i / (a.length - 1)) * 0.7, c])) }, svg);
  const R = rng(61);
  let swell = '';
  for (let y = HORIZON + 14, i = 0; y < RAIL.foot; y += 12 + i * 5, i++) for (let x = -40 + R() * 80; x < FW; x += 90 + R() * 160) swell += `M${f2(x)} ${f2(y)}h${f2(30 + R() * (30 + i * 12))}`;
  s('path', { d: swell, stroke: PIER.seaD, 'stroke-width': 4, opacity: 0.4, 'stroke-linecap': 'round', fill: 'none' }, svg);
  s('ellipse', { cx: sun[0], cy: HORIZON + 90, rx: 190, ry: 120, fill: grad([[0, PIER.glit, 0.45], [1, PIER.glit, 0]], true) }, svg);
  const glit = s('g', {}, svg);
  for (let i = 0; i < 18; i++) {
    const y = HORIZON + 6 + i * (9 + i * 0.9), wv = 30 + i * 6;
    s('rect', { x: f2(sun[0] - wv / 2 + (R() - 0.5) * (60 + i * 14)), y: f2(y), width: f2(wv), height: f2(5 + i * 0.2), rx: 3, fill: PIER.glit }, glit);
  }
  s('rect', { y: HORIZON - 3, width: FW, height: 6, fill: PIER.glit, opacity: 0.55 }, svg);
  const boat = s('g', { transform: `translate(${sun[0] > FW / 2 ? 420 : 1500} ${HORIZON - 4})` }, svg);
  s('path', { d: 'M-40 0H40L28 18H-28Z', fill: BLUE }, boat);
  s('path', { d: 'M0 -4V-92L48 -4Z', fill: PIER.boat }, boat);
  // (at sunset a liner far out, between the sun and her phone)
  const ship = sun[0] > FW / 2 ? null : liner(svg, 988, HORIZON - 4);
  const flyers = GULLS_BIG.map(([, , , k]) => gullFly(svg, 1.8 * k));
  // the railing: the posts, lit on the sun's side; the rope slung between them, wrapped round each; the plank on top
  const Pt = painter(svg, 'riso', { ...PAINTER, paper: PAPER });
  const rail = s('g', {}, svg);
  const posts = [];
  for (let x = 40; x < FW + 60; x += RAIL.step) posts.push(x);
  for (const x of posts) {
    Pt.shape(rail, 'rect', { x, y: RAIL.top + 10, width: 34, height: RAIL.foot - RAIL.top }, PIER.railD, { lineW: 5 });
    s('rect', { x: sun[0] > x + 17 ? x + 25 : x + 2, y: RAIL.top + 30, width: 7, height: RAIL.foot - RAIL.top - 22, fill: PIER.lit, opacity: 0.5 }, rail);
    s('path', { d: `M${x + 12} ${RAIL.top + 60}V${RAIL.top + 120}M${x + 20} ${RAIL.top + 96}V${RAIL.foot - 10}`, stroke: PIER.grain, 'stroke-width': 2.4, opacity: 0.55 }, rail);
  }
  let rope = '', wraps = '';
  for (let i = 0; i + 1 < posts.length; i++) { const a = posts[i] + 34, b = posts[i + 1]; rope += `M${a} ${RAIL.rope}Q${(a + b) / 2} ${RAIL.rope + 2 * RAIL.sag} ${b} ${RAIL.rope}`; }
  for (const x of posts) wraps += `M${x - 3} ${RAIL.rope - 12}l40 10M${x - 3} ${RAIL.rope + 2}l40 10`;
  Pt.stroke(rail, rope, 17, BLUE);
  s('path', { d: rope, fill: 'none', stroke: PIER.rope, 'stroke-width': 11, 'stroke-linecap': 'round' }, rail);
  s('path', { d: rope, fill: 'none', stroke: PIER.ropeD, 'stroke-width': 11, 'stroke-dasharray': '5 9', opacity: 0.6 }, rail);
  Pt.stroke(rail, wraps, 13, BLUE);
  s('path', { d: wraps, stroke: PIER.rope, 'stroke-width': 8, 'stroke-linecap': 'round' }, rail);
  Pt.shape(rail, 'rect', { x: -20, y: RAIL.top, width: FW + 40, height: 30, rx: 8 }, PIER.rail, { lineW: 5 });
  s('rect', { x: -20, y: RAIL.top + 3, width: FW + 40, height: 7, fill: PIER.lit, opacity: 0.8 }, rail);
  s('rect', { x: -20, y: RAIL.top + 22, width: FW + 40, height: 6, fill: PIER.railD, opacity: 0.55 }, rail);
  let grain = '';
  for (let x = -20, i = 0; x < FW; x += 230 + ((i * 97) % 120), i++) { const y = RAIL.top + 13 + (i % 3) * 3, l = 160 + ((i * 53) % 90); grain += `M${x} ${y}q${l / 4} -5 ${l / 2} 0t${l / 2} 0`; }
  s('path', { d: grain, stroke: PIER.grain, 'stroke-width': 2.4, fill: 'none', opacity: 0.55 }, rail);
  // the deck: its boards along the railing, their seams closer with distance, the joints staggered, a nail at each
  Pt.shape(svg, 'rect', { x: -20, y: RAIL.foot, width: FW + 40, height: FH - RAIL.foot + 20 }, DECK.board, { lineW: 5 });
  const rows = [RAIL.foot, ...DECK.seams, FH + 20];
  let seams = '', nails = '', boardGrain = '';
  for (let r = 0; r + 1 < rows.length; r++) {
    const y0 = rows[r], y1 = rows[r + 1];
    if (r) seams += `M-20 ${y0}H${FW + 20}`;
    for (let x = ((r * 211) % DECK.joint) - 20; x < FW + 20; x += DECK.joint) {
      seams += `M${x} ${y0}V${Math.min(y1, FH + 20)}`;
      nails += `M${x - 9} ${y0 + 10}h0.1M${x + 9} ${y0 + 10}h0.1`;
      boardGrain += `M${x + 40} ${f2(y0 + (y1 - y0) * 0.45)}q70 -4 140 0t140 0`;
    }
  }
  s('path', { d: seams, stroke: DECK.seam, 'stroke-width': 4, fill: 'none' }, svg);
  s('path', { d: boardGrain, stroke: DECK.seam, 'stroke-width': 2, fill: 'none', opacity: 0.5 }, svg);
  s('path', { d: nails, stroke: '#8C5428', 'stroke-width': 5, 'stroke-linecap': 'round', opacity: 0.6 }, svg);
  return {
    set(t) {
      Pt.setBoil(t);
      glit.setAttribute('opacity', f2(0.75 + 0.25 * Math.sin(t * 7)));
      ship?.(t - B.phone);
      flyers.forEach((gl, i) => {
        const [y, x0, vx, k] = GULLS_BIG[i], x = ((((x0 + vx * t) % 1.3) + 1.3) % 1.3 - 0.15) * FW;
        gl.g.setAttribute('transform', `translate(${f2(x)} ${f2(y + 14 * Math.sin(t * 1.4 + i))}) scale(${f2((vx < 0 ? -10 : 10) * k)} ${f2(10 * k)})`);
        gl.set(Math.sin(t * (2.4 + i * 0.4) * Math.PI * 2));
      });
    },
  };
}

// ---------------------------------------------------------------- the opening's second shot
/**
 * 小圆 at the pier (screen px), big and a little right of the centre, face on: her phone up at the right showing her
 * camera's picture and its recording dot (PHONE_B: its centre, size, tilt), the cone of fries in her other hand at the
 * frame's centre (CONE: its mouth's middle, its size, how far under its mouth her mitt holds it, the fries' middle over
 * it, both in its units). The sun high at the top right, its glint
 * where the sparkle flew (SUN_B). The seagull (GULL: its size; out of the glint at its start, the dive along the
 * diagonal ending with its beak on the fries on T.bang, its turn as it dives and as it leaves, its way out to the left
 * with the cone in its beak and its rise, its wings' beats a second): she jolts, eyes and mouth wide after it, still
 * filming. The shot pushes in a little and punches on the snatch (PUSH).
 */
const YUAN = { at: [1250, 1100], k: 5.5 };
const PHONE_B = { at: [1532, 566], w: 190, h: 380, rot: 6 };
const CONE = { at: [960, 560], k: 2.3, grip: 8, fries: 45 };
const SUN_B = [1660, 172];
const GULL = { k: 3.2, start: T.cuts[0] + 0.02, rot: [-28, -16, 8], out: [-420, 600], rise: 70, beats: 7, beak: [-64, -6] };
const PUSH = { k: 0.05, punch: 0.06 };
/** Where the gull's body is as its beak reaches the fries' tops. */
const SNATCH = (() => { const [bx, by] = turn(GULL.beak, GULL.rot[1], GULL.k); return [CONE.at[0] - bx, CONE.at[1] - CONE.fries * CONE.k - by]; })();
/** The big gull, side on and facing left (its units, about 130 across its wings): wings up, down or swept back. */
function gullBig(Pt, parent) {
  const g = s('g', {}, parent);
  const far = s('g', { transform: 'translate(10 -4) scale(0.9)' }, g), body = s('g', {}, g), near = s('g', {}, g);
  const WINGS = {
    up: ['M-10 -6C-16 -44 0 -84 30 -104C22 -68 24 -32 20 -4Z', 'M30 -104C26 -92 24 -82 23 -72L12 -78C14 -88 20 -98 30 -104Z'],
    down: ['M-10 2C-14 38 0 70 28 88C20 56 22 26 20 4Z', 'M28 88C24 80 22 72 21 62L10 68C14 76 20 84 28 88Z'],
    swept: ['M-12 -8Q20 -28 84 -22Q52 -6 14 6Z', 'M84 -22Q72 -16 62 -12L58 -22Q70 -24 84 -22Z'],
  };
  const wing = (host, tone) => Object.fromEntries(Object.entries(WINGS).map(([k, [d, tip]]) => {
    const w = s('g', {}, host);
    Pt.shape(w, 'path', { d }, tone, { lineW: 4 });
    s('path', { d: tip, fill: PIER.tip }, w);
    return [k, w];
  }));
  const farW = wing(far, PIER.wingFar);
  Pt.shape(body, 'path', { d: 'M24 -8L50 -14L52 2L28 8Z' }, PIER.wing, { lineW: 4 });
  s('path', { d: 'M44 -12L52 -14L52 2L46 4Z', fill: PIER.tip }, body);
  Pt.shape(body, 'path', { d: 'M-30 -14C-10 -22 26 -14 40 -4C26 12 -8 16 -30 8Z' }, PIER.gull, { lineW: 4 });
  Pt.shape(body, 'circle', { cx: -32, cy: -8, r: 14 }, PIER.gull, { lineW: 4 });
  Pt.shape(body, 'path', { d: 'M-42 -11L-64 -6L-42 -1Z' }, PIER.beak, { lineW: 3.4 });
  s('circle', { cx: -56, cy: -5.4, r: 2, fill: PIER.spot }, body);
  s('circle', { cx: -35, cy: -12, r: 3.4, fill: PIER.tip }, body);
  s('circle', { cx: -36, cy: -13.2, r: 1.2, fill: PAPER }, body);
  s('path', { d: 'M-42 -19L-29 -16', stroke: PIER.tip, 'stroke-width': 3, 'stroke-linecap': 'round' }, body);
  const nearW = wing(near, PIER.wing);
  return {
    set({ x, y, k, rot, pose }) {
      g.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(rot)}) scale(${f2(k)})`);
      for (const W of [farW, nearW]) for (const key in W) show(W[key], key === pose);
    },
  };
}
/** The paper carton of fries (its units: fries' tops about y -68, mouth around y -28, base at 42): no brand. */
function cone(Pt, parent) {
  const g = s('g', {}, parent);
  const fryStick = (host, x, y, w, h, r, base, shade) => {
    const fg = s('g', { transform: `translate(${x} ${y}) rotate(${r})` }, host);
    s('rect', { x: -w / 2, y: -h, width: w, height: h, rx: 2, fill: base }, fg);
    s('rect', { x: w * 0.08, y: -h + 1, width: w * 0.42, height: h - 2, rx: 1, fill: shade }, fg);
    s('rect', { x: -w * 0.34, y: -h + 3, width: w * 0.22, height: h * 0.65, rx: 1, fill: '#FFF4B8', opacity: 0.72 }, fg);
    s('rect', { x: -w / 2, y: -h, width: w, height: h, rx: 2, fill: 'none', stroke: BLUE, 'stroke-width': 2.8, 'stroke-linejoin': 'round' }, fg);
  };
  // Back interior lip + dark pocket shadow behind the fries
  const BACK = 'M-30 -36 Q0 -44 30 -36 L26 -16 H-26 Z';
  s('path', { d: BACK, fill: '#FFF3E0', stroke: BLUE, 'stroke-width': 3.6, 'stroke-linejoin': 'round' }, g);
  s('path', { d: 'M-27 -33 Q0 -39 27 -33 L24 -18 H-24 Z', fill: '#B65645' }, g);
  // Back staggered row (warmer toasted gold)
  for (const [x, y, h, r] of [[-19, -20, 44, -14], [-8, -22, 50, -6], [3, -22, 52, 3], [14, -21, 46, 10], [22, -18, 40, 17]]) {
    fryStick(g, x, y, 8.6, h, r, '#F2AE2E', '#D9821E');
  }
  // Front staggered row (bright crispy golden with bevel + salt specks)
  for (const [x, y, h, r] of [[-14, -16, 44, -10], [-3, -18, 48, -2], [8, -17, 46, 6], [18, -15, 38, 13]]) {
    fryStick(g, x, y, 9.2, h, r, '#FFD34D', '#E39323');
    s('circle', { cx: x - 1, cy: y - h * 0.62, r: 1.1, fill: '#FFF9DE' }, g);
  }
  // Scalloped cream-and-pink striped carton front
  const CARTON = 'M-31 -30 Q0 -19 31 -30 L13 42 Q0 46 -13 42 Z';
  s('path', { d: CARTON, fill: '#FFF7E8' }, g);
  const clipId = `fmFryCarton${Math.round(Math.random() * 1e6)}`;
  const defs = g.ownerSVGElement?.querySelector(':scope > defs') || s('defs', {}, g.ownerSVGElement || g);
  const cp = s('clipPath', { id: clipId }, defs);
  s('path', { d: CARTON }, cp);
  const inC = s('g', { 'clip-path': `url(#${clipId})` }, g);
  for (const x of [-24, -7, 10]) s('path', { d: `M${x} -34h9l${f2(-x * 0.25 - 1)} 82h-7Z`, fill: '#FF5A9D', opacity: 0.9 }, inC);
  s('path', { d: 'M6 -34 L34 -34 L18 48 L4 48 Z', fill: '#2D4FB0', opacity: 0.1 }, inC);
  s('path', { d: 'M-31 -30 Q0 -19 31 -30', fill: 'none', stroke: '#FFFFFF', 'stroke-width': 4, opacity: 0.7 }, inC);
  s('path', { d: CARTON, fill: 'none', stroke: BLUE, 'stroke-width': 4.2, 'stroke-linejoin': 'round' }, g);
  // Cute wave/star seal (no brand mark)
  s('circle', { cx: 0, cy: 11, r: 9.5, fill: '#FFE14D', stroke: BLUE, 'stroke-width': 3 }, g);
  s('path', { d: 'M-4.5 11.5 Q-2.2 8.2 0 11.5 Q2.2 14.8 4.5 11.5', fill: 'none', stroke: BLUE, 'stroke-width': 2.2, 'stroke-linecap': 'round' }, g);
  return g;
}
/** A plain phone (no brand, screen px, centred) with its camera's picture of the pier and the recording dot. */
function filmingPhone(Pt, parent, w, hh) {
  const g = s('g', {}, parent);
  Pt.shape(g, 'rect', { x: -w / 2, y: -hh / 2, width: w, height: hh, rx: 24 }, BLUE, { lineW: 5 });
  const sw = w - 16, sh = hh - 36;
  const scr = s('svg', { x: -sw / 2, y: -sh / 2, width: sw, height: sh, viewBox: `0 0 ${sw} ${sh}`, style: 'overflow:hidden' }, g);
  const pic = pierPic(scr, sw, sh);
  const rec = s('circle', { cx: sw / 2, cy: 20, r: 8, fill: PIER.rec, stroke: PAPER, 'stroke-width': 3 }, scr);
  return { g, pic, rec };
}
function pierShot(root) {
  const cam = shotCam(root);
  const bg = pierBg(cam.el, { sun: SUN_B, sky: PIER.gold });
  const svg = frameSvg(cam.el);
  const Pt = painter(svg, 'riso', { ...PAINTER, paper: PAPER });
  const glint = s('path', { d: fourStar(1), fill: PAPER, stroke: YEL, 'stroke-width': 0.06 }, svg);
  // her phone (under her mitt), the cone while she holds it (under her other mitt), her; the cone once it is taken,
  // the fries it drops, the gull's speed lines and the gull over everything
  const phone = filmingPhone(Pt, svg, PHONE_B.w, PHONE_B.h);
  const heldL = s('g', {}, svg);
  const yuan = pawn(Pt, s('g', {}, svg), 'yuan', { k: YUAN.k, phones: false });
  const takenL = s('g', {}, svg);
  const coneG = cone(Pt, heldL);
  const DROPS = 4, drops = spray(66, DROPS, { x: CONE.at[0], y: CONE.at[1] - 40 * CONE.k, dir: -90, cone: 110, speed: [260, 560], g: 2400, drag: 0.8, life: 0.4 });
  const fries = Array.from({ length: DROPS }, () => {
    const f = s('g', {}, svg);
    s('rect', { x: -4.4, y: -19, width: 8.8, height: 38, rx: 2, fill: '#FFD34D' }, f);
    s('rect', { x: 0.6, y: -18, width: 3.4, height: 36, rx: 1, fill: '#E39323' }, f);
    s('rect', { x: -3, y: -16, width: 2, height: 24, rx: 1, fill: '#FFF4B8', opacity: 0.72 }, f);
    s('rect', { x: -4.4, y: -19, width: 8.8, height: 38, rx: 2, fill: 'none', stroke: BLUE, 'stroke-width': 2.8 }, f);
    return f;
  });
  const lines = Array.from({ length: 5 }, () => s('path', { d: '', stroke: PAPER, 'stroke-width': 7, 'stroke-linecap': 'round', fill: 'none', opacity: 0.8 }, svg));
  const gull = gullBig(Pt, svg);
  const handL = [(CONE.at[0] - YUAN.at[0]) / YUAN.k, (CONE.at[1] + CONE.grip * CONE.k - YUAN.at[1]) / YUAN.k];
  const handR = [(PHONE_B.at[0] - PHONE_B.w * 0.3 - YUAN.at[0]) / YUAN.k, (PHONE_B.at[1] + PHONE_B.h * 0.3 - YUAN.at[1]) / YUAN.k];
  return (lt, t) => {
    bg.set(t);
    Pt.setBoil(t);
    // the glint flares as the shot opens and gives way to the gull coming out of it
    const gq = t - T.cuts[0], gone = clamp((t - GULL.start - 0.1) / 0.2);
    glint.setAttribute('transform', `translate(${SUN_B[0]} ${SUN_B[1]}) rotate(${f2(40 * gq)}) scale(${f2(130 * (0.6 + 0.4 * spring(gq, 0.4, 5)) * (1 - 0.6 * gone))})`);
    // the gull: the dive along the diagonal, growing as it comes, its beak onto the fries on the beat; then off to the
    // left with the cone, flapping hard
    const taken = t >= T.bang;
    let x, y, k, rot, pose;
    if (!taken) {
      const q = clamp((t - GULL.start) / (T.bang - GULL.start)), e = E.in2(q);
      x = lerp(SUN_B[0], SNATCH[0], e); y = lerp(SUN_B[1], SNATCH[1], e);
      k = GULL.k * lerp(0.12, 1, E.out2(q)); rot = lerp(GULL.rot[0], GULL.rot[1], E.in3(q)); pose = 'swept';
    } else {
      const q = clamp((t - T.bang) / (T.cuts[1] - T.bang)), e = E.in2(q);
      x = lerp(SNATCH[0], GULL.out[0], e); y = lerp(SNATCH[1], GULL.out[1], q) - GULL.rise * Math.sin(Math.PI * q);
      k = GULL.k * (1 + 0.15 * q); rot = lerp(GULL.rot[1], GULL.rot[2], q);
      pose = Math.sin((t - T.bang) * GULL.beats * Math.PI * 2) > 0 ? 'up' : 'down';
    }
    gull.set({ x, y, k, rot, pose });
    // its speed lines, trailing it along its way
    const along = taken ? [1, -0.12] : [0.88, -0.48];
    lines.forEach((el, i) => {
      if (t < GULL.start + 0.06) { el.setAttribute('d', ''); return; }
      const len = (taken ? 260 : 220) * (0.6 + 0.12 * i), off = (i - 2) * 26 * k / GULL.k, back = 60 * k / GULL.k;
      el.setAttribute('d', `M${f2(x + back * along[0] - along[1] * off)} ${f2(y + back * along[1] + along[0] * off)}l${f2(along[0] * len)} ${f2(along[1] * len)}`);
    });
    // the cone: in her hand, then hanging from the gull's beak; a few fries tumbling out
    (taken ? takenL : heldL).appendChild(coneG);
    if (taken) {
      const [bx, by] = turn(GULL.beak, rot, k);
      coneG.setAttribute('transform', `translate(${f2(x + bx)} ${f2(y + by + CONE.fries * CONE.k * 0.9)}) rotate(${f2(rot - 14)}) scale(${f2(CONE.k * 0.9)})`);
    } else coneG.setAttribute('transform', `translate(${CONE.at[0]} ${CONE.at[1]}) rotate(${f2(-6 + 2 * Math.sin(t * 5))}) scale(${CONE.k})`);
    fries.forEach((f, i) => {
      const p = taken ? drops.at(i, t - T.bang) : null;
      show(f, !!p && p.o > 0);
      if (p && p.o > 0) f.setAttribute('transform', `translate(${f2(p.x)} ${f2(p.y)}) rotate(${f2(-24 + 16 * i + (i % 2 ? 300 : -300) * (t - T.bang))}) scale(${f2(CONE.k)})`);
    });
    // her: filming, pleased with her fries; on the snatch a jolt, eyes and mouth wide after the gull, still filming
    const jolt = bump(t, T.bang, 0.2);
    yuan.set({
      x: YUAN.at[0] + 10 * jolt, y: YUAN.at[1] - 40 * jolt, sy: 1 + 0.012 * Math.sin(t * 5) - 0.06 * jolt, lean: -3 * jolt,
      eyes: taken ? 'wide' : 'happy', look: taken ? [-4, -1] : [2, -2], mouth: taken ? 'o' : 'smile', mo: taken ? 1 : 0.5, blush: 0.8,
      hands: { L: [handL[0] - 6 * jolt, handL[1] + (taken ? 10 : 0)], R: handR },
    });
    phone.g.setAttribute('transform', `translate(${f2(PHONE_B.at[0] + 2 * Math.sin(t * 4))} ${f2(PHONE_B.at[1] - 30 * jolt)}) rotate(${PHONE_B.rot})`);
    phone.pic.set(t, t);
    phone.rec.setAttribute('opacity', f2(0.75 + 0.25 * Math.cos(t * 9)));
    cam.set(1 + PUSH.k * (t - T.cuts[0]) / (T.cuts[1] - T.cuts[0]) + PUSH.punch * Math.max(0, ring(t, T.bang, 1, 0.35, 3)));
  };
}

// ---------------------------------------------------------------- her phone in her mitts
/**
 * Her phone (phone px): the room page's own 390 × 780 screen in a plain bezel with a speaker slot and no brand; its
 * corner radii. Her round mitts hold its sides, no thumb and no finger (MITT, phone px: a mitt's body; where the right
 * one rests, where the left one holds and how far it turns; how much the right one squashes as it presses); her right
 * one taps with its round end, the point of its outline nearest the screen (TIP) on the point it taps.
 */
const PHONE = { w: 422, h: 840, r: 58, screen: [16, 30, 390, 780], screenR: 34 };
const MITT = {
  body: 'M-58 -18Q-62 -64 -16 -70Q36 -74 54 -40Q68 -8 60 30Q52 70 6 70Q-46 70 -56 30Z',
  rest: [432, 660], left: [-10, 650], rot: 12, squash: [0.07, 0.12],
};
/** The right mitt's round end in its own units: the middle of its upper left curve, where it meets the screen. */
const TIP = [-49.5, -54];
/** A point of her phone's screen (UI px) in phone px. */
const onScreen = ([x, y]) => [PHONE.screen[0] + x, PHONE.screen[1] + y];

function mittShape(P, parent, sd) {
  const g = s('g', {}, parent);
  const flip = s('g', { transform: `scale(${sd} 1)` }, g);
  P.shape(flip, 'path', { d: MITT.body }, PAWN.yuan, { lineW: 5 });
  return g;
}
/** Her phone held in her mitts, in a host div: place() sets it on the frame; hands() sets where her right mitt is. */
function phoneHeld(root) {
  const el = h('div', { class: 'abs' }, root);
  Object.assign(el.style, { left: '0px', top: '0px', width: PHONE.w + 'px', height: PHONE.h + 'px', transformOrigin: '0 0' });
  const body = s('svg', { width: PHONE.w, height: PHONE.h, viewBox: `0 0 ${PHONE.w} ${PHONE.h}`, style: 'position:absolute;left:0;top:0;overflow:visible' }, el);
  const Pb = painter(body, 'riso', { ...PAINTER, paper: PAPER });
  Pb.shape(body, 'rect', { x: 0, y: 0, width: PHONE.w, height: PHONE.h, rx: PHONE.r }, BLUE, { lineW: 5 });
  s('rect', { x: PHONE.w / 2 - 34, y: 11, width: 68, height: 8, rx: 4, fill: '#1B1D22', opacity: 0.55 }, body);
  const [sx, sy, sw, sh] = PHONE.screen;
  const host = box(el, sx, sy, sw, sh, { borderRadius: PHONE.screenR + 'px', overflow: 'hidden', background: '#1B1D22' });
  const hands = s('svg', { width: PHONE.w, height: PHONE.h, viewBox: `0 0 ${PHONE.w} ${PHONE.h}`, style: 'position:absolute;left:0;top:0;overflow:visible' }, el);
  const Ph = painter(hands, 'riso', { ...PAINTER, paper: PAPER });
  const left = mittShape(Ph, hands, -1);
  left.setAttribute('transform', `translate(${MITT.left[0]} ${MITT.left[1]}) rotate(${-MITT.rot})`);
  const right = mittShape(Ph, hands, 1);
  const tapRing = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 9 }, hands);
  return {
    el, host,
    place(x, y, rot, k) { el.style.transform = `translate(${f2(x)}px,${f2(y)}px) rotate(${f2(rot)}deg) scale(${k.toFixed(4)}) translate(${-PHONE.w / 2}px,${-PHONE.h / 2}px)`; },
    /**
     * Her right mitt's round end at `tip` (phone px; null: at rest), pressed `press` (0..1): it squashes against the
     * screen about that point; a tap's ring at `rq` [x, y, q].
     */
    hands(tip, press = 0, rq = null) {
      const [mx, my] = tip ? [tip[0] - TIP[0], tip[1] - TIP[1]] : MITT.rest, [wx, wy] = MITT.squash;
      right.setAttribute('transform', `translate(${f2(mx + TIP[0])} ${f2(my + TIP[1])}) scale(${f2(1 + wx * press)} ${f2(1 - wy * press)}) translate(${-TIP[0]} ${-TIP[1]})`);
      show(tapRing, !!rq);
      if (rq) { tapRing.setAttribute('cx', f2(rq[0])); tapRing.setAttribute('cy', f2(rq[1])); tapRing.setAttribute('r', f2(14 + 90 * E.out3(rq[2]))); tapRing.setAttribute('opacity', f2(1 - rq[2])); }
    },
    boil(t) { Pb.setBoil(t); Ph.setBoil(t); },
  };
}

// ---------------------------------------------------------------- the phone bar
/**
 * 小圆 at the pier, the sun low now (SUN_P), her phone big on the room page (B.phone to T.phoneCut): her mitt taps the
 * empty TV's 开始分享 on T.phoneTap, at its end so that its words stay clear; the source picker slides up as the
 * product's phone sheet for a task, the whole screen (ShareSourcePicker: phoneSheet "full"), titled as the share
 * control titles it (开始分享), its tabs with 摄像头 open and her camera's card with its live picture (SHEET: its slide,
 * its rows; the card's tap point on its picture, so that her mitt leaves its words clear); her mitt taps it on
 * T.camPick; her camera's picture of the pier circles in from there under the sharing badge (PIC: its reveal, the
 * badge's pop). The phone settles in on the cut (PHONE_P).
 */
const SUN_P = [700, 540];
const PHONE_P = { at: [1424, 552], rot: -3, k: 1.12, settle: [0.6, 3.6] };
const SHEET = { in: [T.phoneTap + 0.03, T.phoneTap + 0.13], title: 40, tabs: { y: 104, h: 64 }, card: { x: 24, y: 196, w: 342, h: 150 } };
const CARD_AT = [SHEET.card.x + SHEET.card.w - 64, SHEET.card.y + SHEET.card.h / 2];
const PIC = { reveal: [T.camPick + 0.02, T.camPick + 0.1], badge: T.camPick + 0.05 };
/** Her right mitt's round end (UI px of her screen, or null at rest): [t, point, ease], her tap on 开始分享 at castAt. */
const tapsTo = castAt => [
  [B.phone, null], [T.phoneTap - 0.26, null], [T.phoneTap - 0.04, castAt, E.io3], [T.phoneTap + 0.08, castAt],
  [T.camPick - 0.04, CARD_AT, E.io3], [T.camPick + 0.08, CARD_AT], [T.camPick + 0.26, null, E.io3],
];
const REST_TIP = [MITT.rest[0] + TIP[0] - PHONE.screen[0], MITT.rest[1] + TIP[1] - PHONE.screen[1]];
function tipAt(TAPS, t) {
  let i = 1;
  while (i < TAPS.length - 1 && TAPS[i][0] <= t) i++;
  const a = TAPS[i - 1], b = TAPS[i];
  if (!a[1] && !b[1]) return null;
  const q = t <= a[0] ? 0 : t >= b[0] ? 1 : (b[2] || E.lin)((t - a[0]) / (b[0] - a[0]));
  const pa = a[1] || REST_TIP, pb = b[1] || REST_TIP;
  return [lerp(pa[0], pb[0], q), lerp(pa[1], pb[1], q)];
}
function phoneBar(root, L) {
  const cam = shotCam(root);
  const bg = pierBg(cam.el, { sun: SUN_P });
  const ph = phoneHeld(cam.el);
  const pg = minimalPhone(ph.host, F, L, { w: 390, hh: 780 });
  const CAST_AT = [pg.castAt[0] + pg.castW / 2 - 4, pg.castAt[1] + 6], TAPS = tapsTo(CAST_AT);
  // the source picker over the page: a scrim as it slides up, the sheet (the whole screen) with its handle, its title
  // and close, its tabs (摄像头 open) and the camera's card (icon, name, its live picture)
  const scrim = box(ph.host, 0, 0, 390, 780, { background: 'rgba(20,24,40,.32)' });
  const sheet = box(ph.host, 0, 0, 390, 780, { background: '#FFFFFF', borderRadius: '30px 30px 0 0', boxShadow: '0 -10px 30px rgba(20,24,40,.22)' });
  box(sheet, 175, 12, 40, 6, { background: UI.line, borderRadius: '3px' });
  box(sheet, 24, SHEET.title - 18, 280, 44, { font: `800 30px ${F.ui}`, color: UI.ink, whiteSpace: 'nowrap' }, L.ui.startShare);
  box(sheet, 330, SHEET.title - 14, 36, 36, {}).appendChild(ic('x', { size: 30, color: UI.ink, sw: 2.2 }));
  const tabs = box(sheet, 24, SHEET.tabs.y, 342, SHEET.tabs.h, { display: 'flex', alignItems: 'center', gap: '6px', padding: '0 6px', border: `2px solid ${UI.line}`, borderRadius: '20px', boxSizing: 'border-box' });
  [[L.ui.tabBrowser, false], [L.ui.tabCamera, true]].forEach(([lb, on]) => {
    const tb = h('div', { style: { flex: '1', height: '50px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', borderRadius: '14px', font: `700 24px ${F.ui}`, color: UI.ink, border: `3px solid ${on ? UI.primary : 'transparent'}`, background: on ? UI.selected : 'transparent', boxSizing: 'border-box' } }, tabs);
    h('span', { text: lb }, tb);
  });
  const { x: cx, y: cy, w: cw, h: ch } = SHEET.card;
  const card = box(sheet, cx, cy, cw, ch, { display: 'flex', alignItems: 'center', gap: '14px', padding: '0 16px 0 22px', border: `3px solid ${UI.line}`, borderRadius: '22px', background: '#FFFFFF', transformOrigin: '50% 50%', boxSizing: 'border-box' });
  card.appendChild(ic('camera', { size: 46, color: UI.ink, sw: 2.2 }));
  h('span', { text: L.ui.tabCamera, style: { font: `800 32px ${F.ui}`, color: UI.ink, whiteSpace: 'nowrap' } }, card);
  const thumbW = 96, thumbH = 118;
  const prev = s('svg', { width: thumbW, height: thumbH, viewBox: `0 0 ${thumbW} ${thumbH}`, style: 'margin-left:auto;border-radius:14px;display:block;flex:none' }, card);
  const prevPic = pierPic(prev, thumbW, thumbH);
  // her camera's picture, shared: circling in from the card, the sharing badge over it
  const camLayer = box(ph.host, 0, 0, 390, 780, {});
  const camSvg = s('svg', { width: 390, height: 780, viewBox: '0 0 390 780', style: 'position:absolute;left:0;top:0;display:block' }, camLayer);
  const camPic = pierPic(camSvg, 390, 780);
  const badge = box(camLayer, 14, 14, null, 48, { display: 'flex', alignItems: 'center', padding: '0 16px', background: UI.primary, borderRadius: '999px', transformOrigin: '20% 50%' });
  badge.appendChild(ic('cast', { size: 26, color: '#fff', sw: 2.4 }));
  return (lt, t) => {
    bg.set(t);
    const settle = 0.97 + 0.03 * spring(t - B.phone, ...PHONE_P.settle);
    ph.place(PHONE_P.at[0], PHONE_P.at[1], PHONE_P.rot, PHONE_P.k * settle);
    pg.set({ present: 4, castPress: pressK(t, T.phoneTap) });
    const sq = E.out3(clamp((t - SHEET.in[0]) / (SHEET.in[1] - SHEET.in[0])));
    show(scrim, sq > 0); show(sheet, sq > 0);
    if (sq > 0) {
      scrim.style.opacity = f2(sq);
      sheet.style.transform = `translateY(${f2((1 - sq) * 780)}px)`;
      const picked = t >= T.camPick;
      card.style.borderColor = picked ? UI.primary : UI.line;
      card.style.background = picked ? UI.selected : '#FFFFFF';
      card.style.transform = `scale(${f2(1 - 0.05 * pressK(t, T.camPick))})`;
      prevPic.set(t, t);
    }
    const rq = clamp((t - PIC.reveal[0]) / (PIC.reveal[1] - PIC.reveal[0]));
    show(camLayer, rq > 0);
    if (rq > 0) {
      camLayer.style.clipPath = `circle(${f2(900 * E.out3(rq))}px at ${CARD_AT[0]}px ${CARD_AT[1]}px)`;
      camPic.set(t, t);
      const bq = t - PIC.badge;
      show(badge, bq >= 0);
      if (bq >= 0) badge.style.transform = `scale(${f2(spring(bq, 0.45, 4))})`;
    }
    // her mitt: onto 开始分享, onto 摄像头; each tap's ring
    const tip = tipAt(TAPS, t), press = Math.max(pressK(t, T.phoneTap), pressK(t, T.camPick));
    const tap = [[T.phoneTap, CAST_AT], [T.camPick, CARD_AT]].filter(([t0]) => t >= t0 && t < t0 + 0.3).pop();
    ph.hands(tip && onScreen(tip), press, tap ? [...onScreen(tap[1]), (t - tap[0]) / 0.3] : null);
    ph.boil(t);
    cam.set(1 + 0.03 * (t - B.phone) / (T.phoneCut - B.phone));
  };
}

/** Registers 小圆's two moments at the pier: the opening's second shot and the phone bar. */
export function pierScenes(film, L) {
  film.scene('pier', T.cuts[0], T.cuts[1], root => pierShot(root), 14);
  film.scene('phone', B.phone, T.phoneCut, root => phoneBar(root, L), 14);
}
