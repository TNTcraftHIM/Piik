# Film module contract

Each films/<ID>/film.js exports meta and build(stage, {lang, signal}). Metadata
owns title, dimensions, duration, CSS, subset fonts and Opus/AAC paths.
Optional `meta.langs` lists the languages a film's words exist in: the player
plays the page's language when it is listed, the first listed otherwise, and
shows no language switch for a film in one language. Builders
return a Film with render(seconds). Frames reconstruct from the requested film
time; a scene does not own a second playback clock.

The player owns one native audio element, loading, playback and selection.
Optional `meta.holdEnd` retains the ending without a center playback cover.
At that endpoint, the player marks the visible stage with `data-ending-idle`;
film-local CSS may animate its mascot outside the completed film/audio clock,
respecting reduced motion. Leaving the viewport or page pauses that decoration.
Keep film-local strings in strings.js and use module-relative URLs. Drawing
helpers a film shares live in its kit (`films/S-kit/` for the main film).
Runtime fonts are per-film, per-language subsets; changing copy requires
rebuilding them from the full production fonts. Keep their license notices
with them.
