# Selected public film: 快看！

`films/F-main/` is **快看！ / Look!**, Piik 3.0's main film: 83 seconds,
1920 × 1080, words in Chinese and English. It is authored in code for this project. Its
modules draw every frame from the film's clock (`story.js`), its words live in
`strings.js`, and the drawing kit it shares with earlier style samples lives in
`films/S-kit/`. The soundtrack is this project's own composition. It is played
with sampled instruments and built from effects recordings that are all CC0 1.0
or public domain (listed below). No recording of a person is used.

The website builder copies the film's modules, its subset fonts, its Opus/AAC
tracks and the font notices into one content-hashed directory. It generates the
player's button, toolbar and icon styles from current product owners without
shipping React in the player. [The public-film guide](../../film/README.md)
describes the website page.

Import the built `engine/player.js` and mount `<piik-promo film="F-main" lang="zh">`.
The film declares its words' languages in `meta.langs` (`zh` and `en`), and
each language has its own font subsets. Each element owns its native audio clock and `play()`, `pause()`,
`seek(seconds)`, `currentTime`, `duration` and `muted`. Audio loads on play.
Leaving the viewport, hiding the page or detaching pauses playback; resuming is
explicit. Detaching retires pending loads and audio. The end card stays visible
at the end.

Piik code retains [MIT](./licenses/Piik-MIT.txt). Font subsets retain their SIL
OFL notices under `assets/fonts/`. When the film's words change, rebuild each
language's subsets from the full fonts its projects release (Smiley Sans
Oblique, Noto Sans SC and Archivo) with fontTools. The text is that language's
`allText(lang)` from `strings.js` plus the Latin letters and digits:
`pyftsubset <font> --text-file=<text> --flavor=woff2 --layout-features=*`.

## Sound sources

Instruments:

- [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) by Versilian Studios, CC0 1.0.
- [Versilian Community Sample Library](https://github.com/sgossner/VCSL) by Versilian Studios (Sam Gossner), CC0 1.0.

Effects (all CC0 1.0 unless noted):

- the Versilian Community Sample Library above;
- [Dull thud](https://commons.wikimedia.org/wiki/File:Dull_thud.ogg) by gregoryweir (public domain);
- on OpenGameArt:
  - [Swishes Sound Pack](https://opengameart.org/content/swishes-sound-pack) by artisticdude;
  - [54 casino sound effects](https://opengameart.org/content/54-casino-sound-effects-cards-dice-chips), [50 RPG sound effects](https://opengameart.org/content/50-rpg-sound-effects) and [51 UI sound effects](https://opengameart.org/content/51-ui-sound-effects-buttons-switches-and-clicks) by Kenney;
  - [Various Sound Effects](https://opengameart.org/content/various-sound-effects) by laleksic;
  - [202 More Sound Effects](https://opengameart.org/content/202-more-sound-effects) and [Sound Effects Pack](https://opengameart.org/content/sound-effects-pack) by OwlishMedia;
  - [100 CC0 SFX](https://opengameart.org/content/100-cc0-sfx), [100 CC0 SFX #2](https://opengameart.org/content/100-cc0-sfx-2), [100 CC0 metal and wood SFX](https://opengameart.org/content/100-cc0-metal-and-wood-sfx), [40 CC0 water / splash / slime SFX](https://opengameart.org/content/40-cc0-water-splash-slime-sfx) and [75 CC0 breaking / falling / hit sfx](https://opengameart.org/content/75-cc0-breaking-falling-hit-sfx) by rubberduck;
  - [Purchasing Sound Effect](https://opengameart.org/content/purchasing-sound-effect) by spring-spring;
  - [Camera](https://opengameart.org/content/camera) by themightyglider;
  - [Keyboard Soundpack #1](https://opengameart.org/content/keyboard-soundpack-1-typing-and-single-keystrokes) by unicaegames.
