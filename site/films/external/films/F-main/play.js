// F-main · 13 a friend takes over and 14 one computer, everyone plays (B.help to B.danmaku). Nobody grants anything
// on screen; the freed time shows the thing itself. 阿团's screen is large in the upper right
// (the one game, game.js); the people sit in print cards below it. The hero falls into the pit's mouth twice; 阿点's
// pointer, purple with her name, comes from her card onto his screen; he lets go of his mouse and her three clicks hop
// the hero over the pit onto the flag; he cheers. Then one after another the three friends' hands arrive in the one
// game (each figure drops in, in its player's colour, as that friend's card comes up), and each press, shown as a key
// over its presser's head, hops that player's own figure: four people playing on one computer.
// Every frame is a pure function of film time (engine/ENGINE.md).
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, TAU, spring, ring, pressK, blinkAt } from '../S-kit/kit.js';
import { painter } from '../S-kit/cast.js';
import { box, avatar, textW, UI, PAWN } from '../S-kit/ui.js';
import { home, HOME_K } from './homes.js';
import { gamePic, HOPS, JOIN, PLAYER, HELP_HOPS } from './game.js';
import { T, B } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, PAINTER, frameSvg, blobPath, popK } from './look.js';
import { paperBg, dots, printCard, tape } from './scenes.js';

const f2 = v => (+v).toFixed(2);
const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
const HEADK = 85.8; // a pawn's head centre above its feet, in rig units

/** 阿团's screen: the game's picture (16:9) inside his monitor's blue bezel, upper right, clear of the said lines. */
const SCR = { x: 868, y: 44, w: 1000, h: 563 };
const BEZEL = 16;
const FW = 1920;
/** Her pointer's name tag: its words' size, its sides' padding, and how far inside the frame's edge it stays. */
const PTR_TAG = { size: 28, pad: 16, inset: 16 };
/** The print cards: one size, the part of each home they show [x, y, w, h] (design px), where they stand. */
const CARD = { w: 440, h: 410 };
const VIEW = { tuan: [70, -322, 300, 280], dian: [70, -330, 300, 280], yuan: [70, -228, 300, 280], cong: [70, -238, 300, 280] };
const SLOT = { tuan: [40, 650], yuan: [507, 650], cong: [974, 650], dian: [1440, 650] };
/** 阿团 is large while he is helped (under the said lines), and takes his place in the row when the friends come. */
const TUAN_HELP = [40, 482, 1.37];
/** The doodled mice on the desks (design px): his, which he lets go of, and hers, which moves her pointer. */
const MOUSE = { tuan: [348, -84], dian: [352, -92] };
const keyColour = who => PLAYER[who];

export function playScene(film, L) {
  film.scene('play', B.help - 0.02, B.danmaku, root => {
    const bg = paperBg(root);
    const bsv = frameSvg(bg);
    s('path', { d: blobPath(1430, 360, 470, 51), fill: YEL, opacity: 0.8 }, bsv);
    s('path', { d: blobPath(360, 930, 360, 52), fill: dots(bsv, 'fmDotsPlay'), opacity: 0.55 }, bsv);
    // ------------------------------------------------------------ 阿团's screen
    const msv = frameSvg(root);
    const Pm = painter(msv, 'riso', { ...PAINTER, paper: PAPER });
    Pm.shape(msv, 'rect', { x: SCR.x - BEZEL, y: SCR.y - BEZEL, width: SCR.w + 2 * BEZEL, height: SCR.h + 2 * BEZEL + 14, rx: 26 }, BLUE, { lineW: 4 });
    Pm.shape(msv, 'path', { d: `M${SCR.x + SCR.w / 2 - 70} ${SCR.y + SCR.h + BEZEL + 14}h140l22 34h-184Z` }, '#C5CEEA', { lineW: 4 });
    const gsv = s('svg', { x: SCR.x, y: SCR.y, width: SCR.w, height: SCR.h, viewBox: `0 0 ${SCR.w} ${SCR.h}`, style: 'overflow:hidden' }, msv);
    const game = gamePic(gsv, SCR.w, SCR.h);
    // whose screen it is: his crowned avatar on a paper tag taped to the bezel
    const tag = box(root, SCR.x - 34, SCR.y - 40, 86, 96, { background: PAPER, borderRadius: '10px', boxShadow: `6px 6px 0 ${MIS}`, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', transform: 'rotate(-6deg)' });
    tag.appendChild(avatar('tuan', 80, { crown: true }));
    tape(tag, 10, -18, 66, 4);
    // ------------------------------------------------------------ the cards
    const cards = {};
    for (const who of ['tuan', 'yuan', 'cong', 'dian']) {
      const el = printCard(root, CARD.w, CARD.h);
      el.style.transformOrigin = '0 0';
      const [vx, vy, vw, vh] = VIEW[who];
      const iw = CARD.w - 16, ih = CARD.h - 16;
      const sv = s('svg', { width: iw, height: ih, viewBox: `${vx} ${vy} ${vw} ${vh}`, preserveAspectRatio: 'xMidYMid slice', style: 'display:block;border-radius:3px;overflow:hidden' }, el);
      const Pt = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
      const hm = home(Pt, s('g', {}, sv), who);
      const pic = gamePic(hm.dev.screen, hm.dev.sw, hm.dev.sh);
      let mouse = null;
      if (MOUSE[who]) {
        const [mx, my] = MOUSE[who];
        mouse = s('g', { transform: `translate(${mx} ${my}) rotate(-14)` }, sv);
        Pt.shape(mouse, 'rect', { x: -19, y: -28, width: 38, height: 56, rx: 19 }, PINK, { lineW: 3 });
        Pt.stroke(mouse, 'M-19 -6H19M0 -28V-6', 3);
        Pt.stroke(mouse, 'M0 -28c0-16 10-20 4-34', 3);
      }
      tape(el, CARD.w / 2 - 60, -18, 120, { tuan: -3, yuan: 2, cong: -2, dian: 3 }[who]);
      const k = Math.max(iw / vw, ih / vh), ox = (iw - vw * k) / 2, oy = (ih - vh * k) / 2;
      /** A design point of this card, in card px. */
      const local = (dx, dy) => [8 + ox + (dx - vx) * k, 8 + oy + (dy - vy) * k];
      cards[who] = { el, sv, Pt, hm, pic, mouse, local, who };
    }
    // her state, on her card while her pointer is on his screen (a state: nobody presses it)
    const ctrl = box(cards.dian.el, 18, CARD.h - 74, null, 54, { display: 'flex', alignItems: 'center', gap: '8px', padding: '0 20px', background: UI.live, color: '#fff', borderRadius: '999px', font: `800 28px ${F.ui}`, boxShadow: `4px 4px 0 ${MIS}`, whiteSpace: 'nowrap', transformOrigin: '0% 50%' });
    h('span', { text: L.ui.controlling }, ctrl);
    /** Where each card stands at t: [x, y, scale, shown 0..1]. */
    const place = (who, t) => {
      if (who === 'tuan') { const q = E.io2(prog(B.party - 0.1, B.party + 0.25, t)); const [x0, y0, s0] = TUAN_HELP, [x1, y1] = SLOT.tuan; return [lerp(x0, x1, q), lerp(y0, y1, q), lerp(s0, 1, q), 1]; }
      const [x, y] = SLOT[who];
      if (who === 'dian') return [x, y, 1, 1];
      const t0 = JOIN[who] - 0.15, k = t < t0 ? 0 : spring(t - t0, 0.5, 3.4);
      return [x, y, k, t >= t0 ? 1 : 0];
    };
    /** A design point of a card on the screen at t. */
    const onScreen = (who, dx, dy, t) => { const [x, y, sc] = place(who, t), [lx, ly] = cards[who].local(dx, dy); return [x + CARD.w / 2 + (lx - CARD.w / 2) * sc, y + CARD.h / 2 + (ly - CARD.h / 2) * sc]; };
    const headOf = who => { const [bx, by] = cards[who].hm.base; return [bx, by - HEADK * HOME_K]; };
    // ------------------------------------------------------------ over everything: her pointer, the keys, the cheers
    const fx = frameSvg(root, 'pointer-events:none');
    const ptr = s('g', {}, fx);
    s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: MIS, transform: 'translate(5 5) scale(2.6)' }, ptr);
    s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: PAWN.dian, stroke: '#FFFFFF', 'stroke-width': 1.6, 'stroke-linejoin': 'round', transform: 'scale(2.6)' }, ptr);
    const ptrTag = box(root, 0, 0, null, 50, { display: 'flex', alignItems: 'center', padding: `0 ${PTR_TAG.pad}px`, background: PAWN.dian, color: '#fff', borderRadius: '14px', font: `800 ${PTR_TAG.size}px ${F.ui}`, boxShadow: `4px 4px 0 ${MIS}`, whiteSpace: 'nowrap', pointerEvents: 'none' }, L.names.dian);
    const ptrTagW = textW(L.names.dian, `800 ${PTR_TAG.size}px ${F.ui}`) + 2 * PTR_TAG.pad;
    const clickRing = s('circle', { r: 10, fill: 'none', stroke: PAWN.dian, 'stroke-width': 7 }, fx);
    const keyCap = who => {
      const g = s('g', {}, fx);
      s('rect', { x: -30, y: -30, width: 60, height: 60, rx: 12, fill: MIS }, g);
      s('rect', { x: -34, y: -34, width: 60, height: 60, rx: 12, fill: PAPER, stroke: keyColour(who), 'stroke-width': 6 }, g);
      s('path', { d: 'M-4 -16v20M-14 -6l10-10 10 10', fill: 'none', stroke: keyColour(who), 'stroke-width': 6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g);
      return g;
    };
    const caps = Object.fromEntries(['tuan', 'dian', 'yuan', 'cong'].map(who => [who, keyCap(who)]));
    const joinRings = Object.fromEntries(['dian', 'yuan', 'cong'].map(who => [who, s('circle', { r: 10, fill: 'none', stroke: keyColour(who), 'stroke-width': 8 }, fx)]));
    const cheer = Array.from({ length: 12 }, (_, k) => s('path', { d: 'M0-12 3-3 12 0 3 3 0 12-3 3-12 0-3-3Z', fill: [PINK, YEL, BLUE][k % 3] }, fx));

    /** Her pointer's path on his screen (screen px): from her card, onto the hero, beside each hop, to the flag. */
    const G = (fx2, fy2) => [SCR.x + fx2 * SCR.w, SCR.y + fy2 * SCR.h];
    const PTR = [
      [T.hand - 0.35, null], [T.hand, G(0.245, 0.62)], [HELP_HOPS[0] - 0.14, G(0.245, 0.62)], [HELP_HOPS[0], G(0.24, 0.63)],
      [HELP_HOPS[1] - 0.14, G(0.43, 0.6)], [HELP_HOPS[1], G(0.43, 0.61)], [HELP_HOPS[2] - 0.14, G(0.585, 0.53)], [HELP_HOPS[2], G(0.585, 0.54)],
      [T.cleared - 0.05, G(0.86, 0.6)], [B.party - 0.3, G(0.86, 0.6)],
    ];
    const ptrAt = t => {
      const from = onScreen('dian', 300, -170, t);
      let i = 1;
      while (i < PTR.length - 1 && PTR[i][0] <= t) i++;
      const a = PTR[i - 1], b = PTR[i], pa = a[1] || from, pb = b[1] || from;
      const q = t <= a[0] ? 0 : t >= b[0] ? 1 : E.io3((t - a[0]) / (b[0] - a[0]));
      const dx = pb[0] - pa[0], dy = pb[1] - pa[1], d = Math.hypot(dx, dy) || 1, bow = Math.sin(Math.PI * q) * Math.min(140, d * 0.2);
      return [lerp(pa[0], pb[0], q) + (dy / d) * bow, lerp(pa[1], pb[1], q) - (dx / d) * bow];
    };
    const CLICKS = [...HELP_HOPS];

    // ------------------------------------------------------------ acting
    function actTuan(t, base) {
      const p = { x: base[0], y: base[1], sy: 1 + 0.012 * Math.sin(TAU * t / 2.1), eyes: 'dot', look: [2.6, -1.6], mouth: 'smile', mo: 0.5, hands: null, crown: true };
      const hand = [(MOUSE.tuan[0] - base[0]) / HOME_K, (MOUSE.tuan[1] - 14 - base[1]) / HOME_K];
      if (t < T.hand) {
        // his own tries: a wince at each fall, then stuck, gripping his mouse
        const f = bump(t, T.fall[0], 0.3) + bump(t, T.fall[1], 0.3);
        p.eyes = f > 0.05 ? 'x' : 'dot'; p.mouth = 'wavy'; p.sy *= 1 - 0.07 * f; p.lean = -6 * f;
        p.hands = { R: [hand[0] + 1.2 * Math.sin(t * 50) * (t > T.fall[1] + 0.2 ? 1 : 0), hand[1]] };
      } else if (t < T.letGo) {
        // a purple pointer arrives on his screen: he looks up at it
        p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.7; p.look = [3, -2.6];
        p.hands = { R: hand };
      } else if (t < T.cleared) {
        // he lets go: both hands up, "all yours", then he watches her play, bobbing with each hop
        const up = E.out3(prog(T.letGo, T.letGo + 0.25, t));
        p.hands = { R: [lerp(hand[0], 44, up), lerp(hand[1], -118, up)], L: [-44, lerp(-60, -118, up), up] };
        p.eyes = t < T.letGo + 0.4 ? 'happy' : 'wide'; p.mouth = t < T.letGo + 0.4 ? 'grin' : 'o'; p.mo = 0.8; p.look = [3, -2.6];
        p.y -= 14 * CLICKS.reduce((m, c) => m + bump(t, c + 0.05, 0.28), 0);
      } else if (t < B.party) {
        // cleared: the cheer
        const c = bump(t, T.cleared, 0.5);
        p.y -= 70 * c; p.eyes = c > 0.05 ? 'spark' : 'happy'; p.mouth = 'grin'; p.mo = 1; p.crownY = -60 * c; p.crownR = 30 * c;
        p.hands = { L: [-48, -150 - 20 * c], R: [48, -150 - 20 * c] };
      } else {
        p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 0.8; p.look = [3, -2.6];
      }
      p.blink = blinkAt(t, [B.help + 1.35, B.help + 4.3, B.help + 6.9]);
      return p;
    }
    function actDian(t, base) {
      const p = { x: base[0], y: base[1], sy: 1 + 0.012 * Math.sin(TAU * t / 2.1 + 1), eyes: 'dot', look: [-2.4, -2.2], mouth: 'smile', mo: 0.5, hands: null };
      const hand = [(MOUSE.dian[0] - base[0]) / HOME_K, (MOUSE.dian[1] - 14 - base[1]) / HOME_K];
      if (t < T.hand - 0.4) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.4; if (bump(t, T.fall[1], 0.3) > 0) p.eyes = 'squeeze'; }
      else if (t < B.party) {
        // her hand on her mouse: a press on each click; her eyes on his screen
        p.eyes = 'dot'; p.mouth = 'smile'; p.mo = 0.6;
        const press = CLICKS.reduce((m, c) => Math.max(m, pressK(t, c)), 0);
        p.hands = { R: [hand[0], hand[1] + 4 * press] };
        p.y -= 8 * CLICKS.reduce((m, c) => m + bump(t, c, 0.22), 0);
        if (t >= T.cleared) { const c = bump(t, T.cleared + 0.04, 0.45); p.y -= 40 * c; p.eyes = c > 0.05 ? 'spark' : 'happy'; p.mouth = 'grin'; p.mo = 1; }
      } else { p.eyes = 'happy'; p.mouth = 'grin'; }
      return p;
    }
    /** In the party everyone presses: a hop of the pawn on each press, eyes on the screen. */
    function presser(who, t, p) {
      if (t < B.party) return p;
      const list = HOPS[who].map(([tp]) => tp);
      p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.45; p.look = who === 'dian' || who === 'cong' ? [-1.6, -3] : [2, -3];
      for (const tp of list) { const b2 = bump(t, tp, 0.24); if (b2 > 0) { p.y -= 18 * b2; p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1; } }
      if (who === 'cong' && t >= B.danmaku + 0.25 + 0.4 && t < B.danmaku + 1.2) { p.eyes = 'x'; p.mouth = 'wavy'; }
      if (t >= T.summit) { p.eyes = 'happy'; p.mouth = 'grin'; p.mo = 1; }
      p.hands = null;
      return p;
    }

    return (lt, t) => {
      game.set(t);
      // the cards
      for (const who of ['tuan', 'yuan', 'cong', 'dian']) {
        const cd = cards[who], [x, y, sc, on] = place(who, t);
        cd.el.style.display = on > 0 && sc > 0.01 ? '' : 'none';
        if (!(on > 0 && sc > 0.01)) continue;
        cd.el.style.left = f2(x) + 'px'; cd.el.style.top = f2(y) + 'px';
        cd.el.style.transformOrigin = '50% 50%';
        cd.el.style.transform = `scale(${f2(sc)}) rotate(${{ tuan: -1.5, yuan: 1.2, cong: -1, dian: 1.5 }[who]}deg)`;
        cd.pic.set(t);
        const base = cd.hm.base;
        let p = { x: base[0], y: base[1], sy: 1 + 0.012 * Math.sin(TAU * t / 2.1 + who.length), eyes: 'happy', look: [0, -2.6], mouth: 'grin', mo: 0.6, hands: who === 'yuan' ? { L: [-26, -34], R: [26, -34] } : null };
        if (who === 'tuan') p = actTuan(t, base);
        if (who === 'dian') p = actDian(t, base);
        p = presser(who, t, p);
        if (who === 'tuan' && t >= B.party) p.hands = null;
        cd.hm.pawn.set(p);
        if (cd.mouse) cd.mouse.style.display = t < B.party ? '' : 'none';
        cd.Pt.setBoil(t);
      }
      const ck = t < T.hand + 0.05 ? 0 : t < B.party - 0.1 ? spring(t - T.hand - 0.05, 0.5, 3.6) : 1 - E.in3(prog(B.party - 0.1, B.party + 0.05, t));
      ctrl.style.display = ck > 0.01 ? 'flex' : 'none';
      if (ck > 0.01) ctrl.style.transform = `scale(${f2(ck)})`;
      // her pointer
      const pOn = t >= T.hand - 0.35 && t < B.party - 0.1;
      ptr.style.display = pOn ? '' : 'none'; ptrTag.style.display = pOn ? 'flex' : 'none';
      if (pOn) {
        const [px, py] = ptrAt(t);
        const arrive = t >= T.hand ? 1 + 0.35 * popK(t, T.hand) : 0.8;
        const press = CLICKS.reduce((m, c) => Math.max(m, pressK(t, c)), 0);
        const wig = t >= T.cleared ? 12 * Math.sin((t - T.cleared) * 18) * Math.exp(-(t - T.cleared) * 3) : 0;
        const fade = 1 - prog(B.party - 0.3, B.party - 0.1, t);
        ptr.setAttribute('transform', `translate(${f2(px)} ${f2(py)}) rotate(${f2(wig)}) scale(${f2(arrive * (1 - 0.14 * press))})`);
        ptr.setAttribute('opacity', f2(fade));
        // her name stays inside the frame: where a longer name would run past its edge, the tag moves left just
        // enough (scaled about its centre, as it pops), still clear of the hero it points at on the flag
        const tagX = Math.min(px + 44, FW - PTR_TAG.inset - (ptrTagW * (1 + arrive)) / 2);
        ptrTag.style.left = f2(tagX) + 'px'; ptrTag.style.top = f2(py + 58) + 'px';
        ptrTag.style.opacity = f2(fade);
        ptrTag.style.transform = `scale(${f2(arrive)})`;
      }
      const lastClick = [T.hand, ...CLICKS].filter(c => t >= c).pop(), rq = lastClick != null ? (t - lastClick) / 0.3 : 2;
      clickRing.style.display = pOn && rq >= 0 && rq < 1 ? '' : 'none';
      if (pOn && rq >= 0 && rq < 1) { const [px, py] = ptrAt(lastClick); clickRing.setAttribute('cx', f2(px + 6)); clickRing.setAttribute('cy', f2(py + 4)); clickRing.setAttribute('r', f2(10 + 50 * E.out3(rq))); clickRing.setAttribute('opacity', f2(1 - rq)); }
      // the keys over the heads, one on each press; a ring when a friend's hand arrives
      for (const who of ['tuan', 'dian', 'yuan', 'cong']) {
        const g = caps[who], list = t >= B.party ? HOPS[who].map(([tp]) => tp) : [];
        const last = list.filter(k => t >= k).pop(), q = last != null ? (t - last) / 0.45 : 2;
        const on = q >= 0 && q < 1 && place(who, t)[3] > 0;
        g.style.display = on ? '' : 'none';
        if (on) {
          const [hx, hy] = onScreen(who, ...headOf(who), t);
          g.setAttribute('transform', `translate(${f2(hx + 64)} ${f2(hy - 96 - 30 * E.out3(q))}) scale(${f2(q < 0.12 ? 1.25 : 1)})`);
          g.setAttribute('opacity', f2(1 - clamp((q - 0.7) / 0.3)));
        }
      }
      for (const who of ['dian', 'yuan', 'cong']) {
        const c = joinRings[who], q = (t - JOIN[who]) / 0.45;
        c.style.display = q >= 0 && q < 1 ? '' : 'none';
        if (q >= 0 && q < 1) { const [hx, hy] = onScreen(who, ...headOf(who), t); c.setAttribute('cx', f2(hx)); c.setAttribute('cy', f2(hy)); c.setAttribute('r', f2(60 + 70 * E.out3(q))); c.setAttribute('opacity', f2(1 - q)); }
      }
      // 阿团's cheer over his card
      const [cx0, cy0] = onScreen('tuan', ...headOf('tuan'), t);
      cheer.forEach((e, k) => {
        const q = (t - T.cleared) / 0.8;
        if (q < 0 || q >= 1) { e.style.display = 'none'; return; }
        const a = -Math.PI / 2 + (k / 12 - 0.5) * 2.6, v = 380 + (k % 4) * 90;
        e.style.display = '';
        e.setAttribute('transform', `translate(${f2(cx0 + Math.cos(a) * v * E.out2(q))} ${f2(cy0 - 40 + Math.sin(a) * v * E.out2(q) + 300 * q * q)}) rotate(${f2(q * 300)}) scale(${f2(1.4 * (1 - q * 0.5))})`);
        e.setAttribute('opacity', f2(1 - clamp((q - 0.7) / 0.3)));
      });
      Pm.setBoil(t);
    };
  }, 20);
}
