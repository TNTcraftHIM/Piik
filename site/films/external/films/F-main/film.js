// F-main · 快看！ / Look!, on one 128 BPM track.
// His laptop splits into three of his games, all three won on one frame; he springs up, points at his screen (快看！)
// and clicks 开始分享 in the Piik window docked in its corner; the share bursts out onto the wall over the couch; one
// link and his friends drop onto the couch, the fifth headshot lands live with everyone there; four feature cards; the
// full couch, three chips and the end card on the song's ending. Style C (印刷涂鸦, Riso Doodles). The clock is
// story.js, the words strings.js.
import { makeFilm } from './main.js';
import { DURATION, T } from './story.js';

const u = p => new URL(p, import.meta.url).href;
const font = (family, file, weight) => ({ family, file, weight });

export const meta = {
  id: 'F-main',
  title: { zh: '快看！', en: 'Look!' },
  langs: ['zh', 'en'],
  // (the player's still: the last line said in full over the full couch, clear of the play button)
  size: [1920, 1080], duration: DURATION, poster: T.lastSay + 1,
  holdEnd: true,  // the end card is the film's last still
  css: [u('../../engine/film.css')],
  fonts: [font('SC Say', 'SmileySans-Oblique.ttf', '400'), font('SC Sans', 'NotoSansSC-VF.ttf', '100 900'), font('SC Brand', 'Archivo[wdth,wght].ttf', '100 900')],
  audio: { webm: u('../../out/F-main/audio/web.webm'), m4a: u('../../out/F-main/audio/web.m4a') },
};

export async function build(stage, { lang = 'zh' } = {}) {
  return makeFilm(stage, lang);
}
