// F-main · the film's clock. 120 BPM: a beat is 0.5 s, a bar 2 s, a phrase 4 bars. Every beat of the script is a row
// of PLAN: its name and its length in bars. A beat's events are offsets from its start, so a beat that gets one more
// bar moves everything after it, the music map included (TIMING below, which the score is arranged from). Nothing
// here knows a language.

// [name, bars]
const PLAN = [
  ['hook', 2], ['fuss', 2], ['arrive', 2], ['link', 1.5], ['seat', 1.5], ['share', 1], ['delay', 3],
  ['anyone', 2], ['phone', 1], ['voice', 1], ['chat', 1], ['sync', 2], ['help', 1.5], ['party', 1.5],
  ['danmaku', 1], ['tomato', 1], ['popout', 2], ['stop', 1], ['poster', 4], ['last', 2], ['end', 3],
];
/**
 * Bars added to beats that needed more time: phone, voice and chat each had a said or small line standing less than
 * 0.3 s past the reading rule; help's request could not be told apart. The fuss's half bar holds Piik's icon big,
 * then Piika out of it in a pose.
 */
export const EXTRA = { fuss: 0.5, phone: 1, voice: 1, chat: 1, help: 1 };

const BAR = 2;
/** B[name]: the beat's start in film seconds; LEN[name]: its length in seconds. */
export const B = {}, LEN = {};
{
  let t = 0;
  for (const [name, bars] of PLAN) {
    B[name] = t;
    LEN[name] = (bars + (EXTRA[name] || 0)) * BAR;
    t += LEN[name];
  }
  B.done = t;
}
/** The end of a beat. */
export const END = name => B[name] + LEN[name];
export const DURATION = B.done;
/** The length (s) of the mascot's one-shot gesture (site/assets/brand-motion.css, `is-once`), which ends on the wink. */
export const BRAND_ONCE = 1.6;

// ---------------------------------------------------------------- events (film seconds)
const h = B.hook, f = B.fuss, a = B.arrive, l = B.link, se = B.seat, sh = B.share, d = B.delay;
export const T = {
  // 1 hook: the game's highlight, close on his screen, an explosive opening: the hero launched mid-air at 0, a
  // chain of six gems on the sixteenths, the dive onto the giant gem and its smash (land); 阿团 jumps up, 快看！ once
  // the camera is back on him (look); the empty couch; three far homes
  coins: [h + 0.125, h + 0.25, h + 0.375, h + 0.5, h + 0.625, h + 0.75], land: h + 1.0, look: h + 1.25, turn: h + 2.0,
  cards: [h + 2.5, h + 3.0, h + 3.5],
  // 2 the fuss: a wall of five stamps between 阿团 and the friends, one a half beat, the slump with the last; Piik's
  // icon pops up in place on his screen (iconPop) and its name is stamped under it a sixteenth later (iconName); the
  // line 隆重介绍 lands (introSay); the icon is held big and clean until the first click; on the second (clickB, an
  // eighth later) it bursts and Piika springs out of it (piikaOut) with the line's Piik！ and lands in its hero's pose:
  // the savior of the day, announced
  stamps: [f + 0, f + 0.5, f + 1.0, f + 1.5, f + 2.0], tangle: f + 2.0, slump: f + 2.0, iconPop: f + 2.75, iconName: f + 2.875,
  introSay: f + 3.0, clickA: f + 3.75, clickB: f + 4.0, piikaOut: f + 4.0,
  // 3 the arrival (music in on the blast): Piika's wave blows the wall away (blast), the launcher, 启动, 创建第一间房间,
  // the room. The launcher's own headline stands a full reading time before the camera pushes in on 启动; the room
  // stands alone from its slap to the end of the beat, Piika hops to the couch arm as the camera opens
  blast: a, launcher: a + 0.2, startClick: a + 1.5, createShow: a + 1.7, createClick: a + 2.25, room: a + 2.5,
  piikaArm: a + 3.9,
  // 4 the link: the link button and the invitation (邀请朋友), 复制免密邀请, the planes, each card hit and tapped, the room
  // opening on each friend's device
  linkClick: l, copyClick: l + 0.5, copied: l + 0.75, plane: l + 1.0, planeHit: [l + 1.5, l + 1.75, l + 2.0], pageLit: [l + 1.75, l + 2.0, l + 2.25],
  // 5 the friends come in with their devices; the cards go to the corners
  seat: [se, se + 0.5, se + 1.0], cardsAway: se + 1.0, wave: se + 1.5,
  // 6 开始分享, the picker, the sound, the picture lands for everyone
  shareClick: sh, picker: sh + 0.08, cardClick: sh + 0.5, soundClick: sh + 1.0, pickerOut: sh + 1.2, shareLand: sh + 1.5,
  // 7 the delay: four homes close on the faces, one instant: 阿团's key on the shot, the four answer on the same frame,
  // cheer, and the homes give way to the one room (each panel folds into its person's place, the couch cheers)
  homesIn: d, jump: d + 0.5, duck: d + 1.5, dbl: [d + 2.5, d + 2.75], charge: d + 3.0, still: d + 3.5, shot: d + 4.0,
  cheer: d + 4.5, homesOut: d + 4.75, back: d + 5.0,
};
{
  const an = B.anyone, ph = B.phone, vo = B.voice, ch = B.chat, sy = B.sync, he = B.help, pa = B.party;
  const dm = B.danmaku, to = B.tomato, po = B.popout, st = B.stop, ps = B.poster, la = B.last, en = B.end;
  Object.assign(T, {
    // 8 anyone shares, watch whom you like
    drawShare: an, camShare: an + 0.5, reflow3: an + 0.5, yuanWatch: an + 1.5, dianWatch: an + 2.0, congFocus: an + 2.5,
    threeLit: an + 3.0,
    // 9 a phone shares too
    phoneShare: ph + 0.5, phoneLand: ph + 2.0, phoneWow: ph + 2.5,
    // 10 voice: three join, one a beat; then a small exchange told by the rings, one turn a beat:
    // 阿点 says something, 小圆 answers, 大聪明 laughs, all three laugh
    voiceJoin: [vo + 0.5, vo + 1.0, vo + 1.5], voiceTalk: vo + 2.0, voiceTurns: [vo + 2.0, vo + 2.5, vo + 3.0, vo + 3.5],
    // 11 chat: a message, a picture, a file, one every two beats
    msgSend: ch + 0.5, imgDrop: ch + 1.5, fileDrop: ch + 2.5, glance: ch + 3.0,
    // 12 watch together; pause for everyone
    syncUrl: sy, syncStart: sy + 0.5, video: sy + 1.0, pause: sy + 2.0, seek: sy + 2.5, play: sy + 3.0,
    // 13 a friend takes over (nobody grants anything on screen): the hero falls into
    // the pit's mouth twice; 阿点's pointer, purple with her name, comes onto 阿团's screen; he lets go of his mouse;
    // her three clicks hop the hero over the pit, one a beat, and it runs onto the flag (cleared)
    fall: [he, he + 0.5], hand: he + 1.0, letGo: he + 1.5, helpHops: [he + 2.0, he + 2.5, he + 3.0], cleared: he + 3.5,
    // 14 one computer, everyone plays: one after another the three friends' hands arrive in the one game (their
    // figures drop into it), then each press hops its player's own figure (game.js HOPS), into the danmaku beat
    join: [pa + 0.25, pa + 0.75, pa + 1.25],
    // 15 danmaku, 16 tomato
    overlay: dm, bullets: [dm + 0.25, dm + 0.5, dm + 0.75, dm + 1.0, dm + 1.25], summit: dm + 1.5,
    tomatoPick: to, splat: to + 0.5, reacts: to + 1.0,
    // 17 the room as a small window beside the game
    popClick: po, popSmall: po + 0.5, piikaSit: po + 1.0, playOn: po + 2.0, glanceMini: po + 3.0,
    // 18 the stop: the same move again (two gems, the smash on stopLand), the couch is full
    stopCoins: [st, st + 0.25, st + 0.5], stopLand: st + 0.5, stopTurn: st + 1.0, watching: st + 1.5,
    // 19 the biggest picture: six labels on their parts, one a beat (chat, voice, screen sharing, files, watching
    // together, playing together), the line that names the sum with the last of them;
    // the climax line an eighth before the splat, its second row on it (the heaviest hit, wow), so the sum stands its
    // reading time; Piika's wink once the climax has settled; the hop and the flop. The climax stands while the poster
    // goes (sayOut).
    poster: ps, labels: [ps + 0.5, ps + 1.0, ps + 1.5, ps + 2.0, ps + 2.5, ps + 3.0], allSay: ps + 3.0, climaxSay: ps + 4.75,
    climaxWink: ps + 5.75, sayOut: ps + 7.6,
    throw2: ps + 4.0, wow: ps + 5.0, hop: ps + 6.0, flop: ps + 6.5, away: ps + 7.0,
    // 20 the invitation: the double-click opens the room with its couch full (as the launcher opened after the blast),
    // the camera goes in until the couch fills the frame, the four wave along it, Piika hops onto its arm. 21 the end
    // card
    lastClickA: la - 0.5, lastClickB: la, roomOpen: la + 0.2, lastPush: la + 0.75, lastWave: la + 1.25, lastSit: la + 2.5,
    // the end card on the music's hits: Piika on it as itself, three hops landing on
    // three beats (endHops); the address; the license; on the strongest hit Piika turns into the mark (toMark), whose
    // standard gesture follows once, placed so its wink (38 % in) lands on the music's last hit; the card ends on the wink
    endCard: en, endHops: [en + 0.5, en + 1.0, en + 1.5], site: en + 2.0, license: en + 2.5, toMark: en + 3.0, wink: en + 4.0,
  });
  T.brandOnce = T.wink - 0.38 * BRAND_ONCE;
}
export const ARRIVE = ['dian', 'yuan', 'cong'];
export const WHO = ['tuan', 'dian', 'yuan', 'cong'];
export const DEVICE = { tuan: 'laptop', dian: 'laptop', yuan: 'phone', cong: 'tablet' };

/**
 * The music map, which the score is arranged from: where the track's sections and hits fall on the film's clock.
 * Track bars of love-train: intro 0-6, A 7-14, B 15-30, the hook 39-46 (its loudest bars), phrases of four from 7.
 * runs: where the track starts playing a bar, on a film bar line. Between runs and across a breath it plays on.
 * The A section comes in with Piika's blast; B from the shot of the delay beat; the four bars EXTRA adds to phone,
 * voice, chat and help put the film one phrase past the track, so B's second phrase plays twice (a splice on a
 * phrase line); bar 30's downbeat is the stop; the hook comes back on the poster.
 * mutes: the music is silent there and runs on underneath (the pause for everyone).
 */
export const TIMING = {
  bpm: 120, duration: DURATION, music_in: B.arrive, climax: B.poster, end: B.end + 4,
  breaths: [{ t: T.still, len: 0.5 }, { t: B.stop, len: LEN.stop }],
  mutes: [{ t: T.pause, len: T.play - T.pause }],
  track: 'love-train',
  runs: [{ at: B.arrive, bar: 7 }, { at: T.shot, bar: 15 }, { at: B.stop - (30 - 19) * BAR, bar: 19 }, { at: B.poster, bar: 39 }],
};
