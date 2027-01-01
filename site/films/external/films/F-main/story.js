// F-main · the clock, on our own band (41.2 s).
// 128 BPM: a beat is BAR / 4 (0.46871 s), an eighth 0.23435 s, film 0 on a downbeat. Every stretch of the story is a
// row of PLAN with its length in bars; its events are offsets from its start in beats, eighths and sixteenths, so a
// row that gets longer moves everything after it, the music map included (TIMING below). Nothing here knows a language.
//
// The story: three friends, three famous moments, three cuts, each peak on a beat at the centre of the frame and each
// bigger than the one before: 阿点's last stroke is the Mona Lisa's smile, and the painting winks; at the pier 小圆
// films the sea and a seagull snatches her fries; 阿团's view whips round a full 360 onto the fifth robot and the
// no-scope headshot lands (the kill emblem's fifth, the hit stop). The camera pulls back from his screen onto him, he
// springs up, 快看！, points at his game; his hand drops to the mouse, the camera follows it to his laptop, where
// Piik's window opens, and in on 开始分享 as he clicks it; on the downbeat the share bursts: his game, still running,
// flies out of his screen onto the wall as the window grows into the room page round it, Piika out, 交给 Piik！ and
// 免费 stamped beside it. He copies the invitation and throws its paper plane himself; his three friends drop onto the
// couch with their devices; in the four homes the same headshot lands on the same frame (低延迟); back on the couch
// 再来一个！ and the fifth headshot lands live (the emblem's ring gold, the climax, the cheer row's first downbeat).
// 小圆 at the pier again: she shares her phone's camera, and the pier lands on the wall beside his game. Four feature
// cards; everything listed round the room page alone (一个 Piik，全都有。, ¥0); the full couch; the last page on the
// song's ending.

// [name, bars] (the last row runs to the end of the film, DURATION)
const PLAN = [
  ['hook', 2], ['arrive', 1], ['link', 1], ['devices', 1], ['watch', 1], ['cheer', 1], ['phone', 1],
  ['multi', 1.5], ['remote', 3], ['together', 1.5], ['voice', 2], ['list', 2], ['last', 1], ['end', null],
];
/** The film's length (s): the song's ending, its last ring and the held last page, on a whole frame at 60. */
export const DURATION = 2474 / 60;

export const BAR = 1.87483;
/** A beat, an eighth and a sixteenth of the music (s). */
export const BEAT = BAR / 4, EIGHTH = BEAT / 2, SIXTEENTH = BEAT / 4;
/** B[name]: the row's start in film seconds; LEN[name]: its length in seconds. */
export const B = {}, LEN = {};
{
  let t = 0;
  for (const [name, bars] of PLAN) {
    B[name] = t;
    LEN[name] = bars == null ? DURATION - t : bars * BAR;
    t += LEN[name];
  }
  B.done = t;
}
/** The end of a row. */
export const END = name => B[name] + LEN[name];
/** The length (s) of the mascot's one-shot gesture (site/assets/brand-motion.css, `is-once`), which ends on the wink. */
export const BRAND_ONCE = 1.6;

// ---------------------------------------------------------------- events (film seconds)
const h = B.hook, a = B.arrive, l = B.link, d = B.devices, w = B.watch, c = B.cheer, ph = B.phone;
const mu = B.multi, r = B.remote, tg = B.together, v = B.voice, li = B.list, la = B.last, en = B.end;
const bt = k => k * BEAT, e8 = k => k * EIGHTH, s16 = k => k * SIXTEENTH;
export const T = {
  // 1 the hook, three cuts: 阿点's last stroke, the Mona Lisa's smile, and its wink (drawn); the cut to 小圆 at the pier
  // (cuts[0]); the seagull snatches her fries at the frame's centre (bang); the cut into 阿团's game, first person, his
  // view still whipping round (cuts[1]); the 360 stops with the fifth robot in his crosshair (brink); the no-scope
  // headshot, the kill emblem's fifth (payoff, the band's first brass hit); the hit stop's end, the camera back on him
  // (hold); he springs up (leap); 快看！ to his friends, an eighth early (shout), his mitt at his screen (turn); his
  // hand drops to the mouse and the camera follows it to his laptop, where Piik's window opens (mouse); his click on
  // 开始分享, close (shareClick)
  drawn: h + bt(1), cuts: [h + e8(3), h + e8(5)], bang: h + bt(2), brink: h + bt(3), payoff: h + bt(4), hold: h + bt(4) + e8(1),
  leap: h + bt(5), shout: h + bt(6) - e8(1), turn: h + bt(6), mouse: h + bt(7), shareClick: h + bt(7) + e8(1),
  // 2 the arrival (the downbeat): the share bursts, his running game flies out of his screen as Piik's window grows into
  // the room page round it, Piika out, 交给 Piik！ (blast = piikaOut); Piika lands on the desk (room); the page lands on
  // the wall over the empty couch and 免费 is stamped beside the title (onWall); Piika hops onto the couch's arm
  // (piikaArm)
  blast: a, piikaOut: a, room: a + e8(1), onWall: a + bt(1), piikaArm: a + bt(3),
  // 3 the link: the link button and the invitation, 复制邀请; the friends' three homes pinned up over the empty seats a
  // sixteenth apart (cards); the paper plane folds out of the button into his hand and he throws it (plane); each card
  // hit and tapped, the room opening on each friend's device
  linkClick: l, copyClick: l + s16(3), copied: l + bt(1), cards: [l + bt(1), l + s16(5), l + e8(3)],
  plane: l + e8(3), planeHit: [l + s16(9), l + s16(10), l + s16(11)], pageLit: [l + s16(10), l + s16(11), l + bt(3)],
  // 4 the devices: the friends drop onto the couch with their devices (seat), the cards go to the corners, a wave
  seat: [d, d + e8(1), d + bt(1)], cardsAway: d + bt(1), wave: d + bt(2),
  // 5 watch: the four homes slide in and stand, each device on his shooter (homesIn); the fourth headshot on the four
  // screens on the same frame, the four cheer on that frame, 超低延迟 lands on it (same); the homes stand under it, then
  // fold back into the couch (homesOut) and the room is back (back2, the jeer); the couch eggs him on (jeer): 再来一个！
  // from two friends on the eighths before the fifth (bullets)
  homesIn: w, same: w + bt(1), homesOut: w + bt(2) + e8(1), back2: w + bt(3),
  jeer: c - e8(2), bullets: [c - e8(2), c - e8(1)],
  // 6 the cheer: the fifth headshot lands live, the kill emblem's ring gold in his share, the couch up (fifth: the
  // climax);
  // 牛！ and 爆头！ fly over the eruption after it (cheers), with 边看边起哄！
  fifth: c, cheers: [c + e8(1), c + e8(2)],
  // 7 掏出手机，也能秀一把！: 小圆 at the pier, the gulls about, her phone on the room page (phoneIn); her tap on 开始分享
  // (phoneTap); her tap on 摄像头 (camPick); the cut back to the room (phoneCut); her camera's picture of the pier lands
  // on the wall beside his game, a gull landing in front of her lens, the couch laughing (phoneUp)
  phoneIn: ph, phoneTap: ph + bt(1), camPick: ph + bt(1) + e8(1), phoneCut: ph + bt(2) - s16(1), phoneUp: ph + bt(2),
  // 8 全员同屏！: in the window his tile and hers go to the grid, then 阿点's Mona Lisa and 大聪明's fight slide in beside
  // them (tilesIn); 阿点's tap on 大聪明's fight, where he is losing, opens it big (focusClick)
  multi: mu, tilesIn: [mu + e8(1), mu + bt(1), mu + e8(3)], focusClick: mu + bt(3),
  // 9 打不过？我来！: the same fight zoomed in, his fighter at a sliver (remote); her pointer onto his fight, asking
  // (hand); he holds his controller out to her and it turns her purple, control given (letGo); she catches it (take);
  // their flurry comes and she parries it, three blows on the thirty-seconds before her combo (parries); her combo
  // (combo) and the K.O. (ko2); the window opens to the full frame on him, ……刚才不算！ (sulk); the couch laughs
  // (laugh); the tomato flies (tomato) and lands on him (splat)
  remote: r, hand: r + bt(1), letGo: r + bt(2), take: r + bt(2) + e8(1), parries: [r + s16(10.5), r + s16(11), r + s16(11.5)],
  combo: [r + bt(3), r + bt(3.5)], ko2: r + bt(4),
  sulk: r + bt(7), laugh: r + bt(9), tomato: r + bt(10), splat: r + bt(11),
  // 10 一起追剧！: 小圆's tap starts her cartoon on the stage and on every device (film); her pause (pause); her play (play)
  film: tg, pause: tg + bt(2), play: tg + bt(4),
  // 11 开黑随时聊！: each puts a headset on in turn and joins the voice (joins: 阿团, 阿点, 小圆, 大聪明); a late friend
  // joins and pops onto the couch (join)
  voice: v, joins: [v, v + e8(1), v + e8(2), v + e8(3)], join: v + bt(3),
  // 12 一个 Piik，全都有。: the room page alone on the frame, big and veiled a little (list); ten chips pop round it,
  // one a sixteenth, and the bar's last beat is a breath (chips); the line lands on the second bar's downbeat (allSay);
  // the ¥0 tag slaps onto the page's corner a beat later (price); the wall holds to the row's end
  list: li, chips: Array.from({ length: 10 }, (_, k) => li + s16(2 + k)), allSay: li + bt(4), price: li + bt(5),
  // 13 the full couch: the last line (lastSay)
  lastSay: la,
  // 14 the last page: it rises over the couch (endCard); Piika jumps onto it from the couch's arm, landing with the
  // slogan, and hops on the next beat (endHops); the two usage rows pop an eighth apart (uses); Piika turns into the
  // mark (toMark); piik.tv lands on the song's first ending hit (site); the fine print an eighth later (fine: every
  // word in place); the mark's standard gesture follows once, placed so its wink (38 % in) lands on the second ending
  // hit (wink); then the page stands still to the end
  endCard: en, endHops: [en + bt(1), en + bt(2)], uses: [en + bt(2), en + bt(2) + e8(1)], toMark: en + bt(3),
  site: en + bt(4), fine: en + bt(4) + e8(1), wink: en + bt(6),
};
T.brandOnce = T.wink - 0.38 * BRAND_ONCE;
/**
 * His headshots, in film time, two streaks of five: the opening's (four already in the kill feed when the shooter
 * pops in, the fifth on the payoff) and the scene's (his game running on through the share, the link and the homes:
 * one in each row, the fourth on the four homes' same frame, the fifth
 * live on the couch at T.fifth). A streak's lines leave the feed as the next streak begins (KILL_STREAKS: each
 * streak's first moment): the reset falls while the page flies to the wall and its stage is small.
 */
export const KILLS = [-1.6, -1.2, -0.8, -0.4, T.payoff, a + bt(2), l + bt(3.5), d + bt(3), T.same, T.fifth];
export const KILL_STREAKS = [-10, a + 0.4];
/** When the 360 stops with the opening's fifth robot in the crosshair: on the brink. */
export const READY = T.brink;
export const ARRIVE = ['dian', 'yuan', 'cong'];
export const WHO = ['tuan', 'dian', 'yuan', 'cong'];
export const DEVICE = { tuan: 'laptop', dian: 'laptop', yuan: 'phone', cong: 'tablet' };

/**
 * The music map the sound is cut to: one track at 128 BPM with no stop; the band in on the payoff, the share's burst on
 * the next downbeat; the climax (the live fifth); the phone bar's downbeat and its two accents (her tap on 开始分享, her
 * camera's picture on the wall); the list row's downbeat, its chips, its line and its price tag; the two ending hits
 * (piik.tv, the wink); his shots.
 */
export const TIMING = {
  bpm: 60 / BEAT, bar: BAR, duration: DURATION, band_in: T.payoff, share: T.blast, climax: T.fifth,
  phone: B.phone, phoneTap: T.phoneTap, phoneUp: T.phoneUp,
  list: B.list, chips: T.chips, allSay: T.allSay, price: T.price, site: T.site, wink: T.wink,
  ending: [T.site, T.wink], shots: KILLS.filter(k => k >= 0),
};
