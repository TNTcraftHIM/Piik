// F-main · 快看！ / Look! The Piik 3.0 main film in style C (印刷涂鸦, Riso Doodles): 阿团 plays a great move, wants
// to show his friends, opens Piik, sends a link, and the room fills; then every function at once, and the stop.
// The clock is story.js, the words strings.js.
import { makeFilm } from './main.js';
import { DURATION, T } from './story.js';

const u = p => new URL(p, import.meta.url).href;
const font = (family, file, weight) => ({ family, file, weight });

export const meta = {
  id: 'F-main',
  title: { zh: '快看！', en: 'Look!' },
  langs: ['zh', 'en'],
  // (the player's still: the room as a small window beside the game)
  size: [1920, 1080], duration: DURATION, poster: T.playOn + 0.1,
  holdEnd: true,  // the end card is the film's last still
  css: [u('../../engine/film.css')],
  fonts: [font('SC Say', 'SmileySans-Oblique.ttf', '400'), font('SC Sans', 'NotoSansSC-VF.ttf', '100 900'), font('SC Brand', 'Archivo[wdth,wght].ttf', '100 900')],
  audio: { webm: u('../../out/F-main/audio/web.webm'), m4a: u('../../out/F-main/audio/web.m4a') },
};

export async function build(stage, { lang = 'zh' } = {}) {
  return makeFilm(stage, lang);
}
