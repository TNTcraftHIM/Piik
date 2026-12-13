# Public film

`/film/` plays **快看！ / Look!**, Piik 3.0's main film, in the page's
language: Chinese or English. The player's language button switches the
film's words, and the page follows it. The homepage loads this single player
only when its film entry is opened; closing the entry unloads playback. There
is no version switch.

`npm run build:website` builds the page and copies only the film's required
runtime, fonts, compressed audio and license notices from [`../films/external/`](../films/external/README.md).
The output runtime directory is content-hashed together with its relative
dependencies. Open `/film/?lang=en` or `/film/?lang=zh-CN` after building.
The [selected film source](../films/external/README.md) owns provenance and
source editing. The film is authored artwork; product changes do not
automatically redraw its interface scenes.
