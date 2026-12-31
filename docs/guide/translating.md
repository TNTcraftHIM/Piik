# Help translate Piik

English · [简体中文](./translating.zh-CN.md) · [Contributing](../../CONTRIBUTING.md)

[Interface languages](../standards/naming.md#interface-languages) lists the
App/Server UI languages and how one is chosen. New and changed copy is written
in English and Simplified Chinese, whose catalogs the copy test requires to be
complete. Traditional Chinese, Japanese and Korean may lack messages, which then
show in English. No catalog keeps an obsolete key. Suggest wording, correct a
translation or add a language through GitHub issues and pull requests.

For a wording suggestion, [open an issue](https://github.com/TNTcraftHIM/Piik/issues/new/choose)
with the language, page/control, current text, proposed text and reason. Include
a screenshot or steps to reach it; remove private invitations, passwords and
personal content. You can send a suggestion without setting up development tools.

## Make your first correction

1. Try the affected screen and read the nearby controls. Check existing
   languages when helpful. Follow the [naming guide](../standards/naming.md#voice-and-terminology)
   for names and the [copy guide](../standards/copy.md) for writing style.
2. Fork Piik and follow [Contributing](../../CONTRIBUTING.md#lean-workflow).
   Small text edits can also be proposed through GitHub's file editor.
3. Find the text in the files below. In a locale file, change the string value
   after the colon. Keep the key and its placeholders. Search the key in the
   source to see where it appears; for example:

   ```sh
   rg -n -F 'channel.user.avatar' src/client
   ```

4. Preview the affected screen and run the [relevant checks](#preview-and-check).
   For a typo in one language, edit that language. If the underlying meaning
   changes, update English and Simplified Chinese; remove an outdated optional
   translation when it would misrepresent the changed behavior.
5. Open a PR to the branch that [Contributing](../../CONTRIBUTING.md#lean-workflow)
   names. Name the wording problem, the languages and surfaces changed and the
   preview results ([PR scope](../../CONTRIBUTING.md#pull-request-scope)).

## Find the right text

| Surface | Editable source |
| --- | --- |
| App launcher, shared Browser/App UI and 3.0 channel and room UI, including tooltips and accessible labels | [Startup copy](../../src/client/locales/startup.ts) (15 entry/loading messages bundled for offline and load-failure views) plus per-language chunks listed in [locale metadata](../../src/client/locales/meta.ts) and [the full registry](../../src/client/locales/index.ts): [English](../../src/client/locales/en.ts), [Simplified Chinese](../../src/client/locales/zh.ts), [Traditional Chinese](../../src/client/locales/zh-Hant.ts), [Japanese](../../src/client/locales/ja.ts), [Korean](../../src/client/locales/ko.ts) |
| Welcome lines and waiting captions | Playful pools in each locale file; website welcome lines reuse the English and Simplified Chinese pools |
| Website | [Page markup](../../site/index.html) and [interactive labels](../../site/main.js); text is paired by `en` and `zh-CN` |
| Introduction film | [Film sources](../../site/film/README.md); captions, artwork and playback labels have their own bilingual text |
| README and entry guides | [README pair](../../README.md), [documentation home](./README.md), [getting started](./getting-started.md) and [troubleshooting](./troubleshooting.md), each with a `.zh-CN.md` counterpart |

Edit the source, then rebuild the surface that serves it:

- **App/Server UI:** catalogs are bundled with the web assets. Publish the updated
  App or Server; a remote channel's UI comes from that Server.
- **Website/film:** use the [website workflow](../operations/website.md).
- **Guides:** the documentation website renders repository Markdown at its next
  publication. Navigation and search labels live in `site/docs/`.

Guides name controls by their labels, so update them when a control's name
changes. Technical references keep
one shared version under [documentation ownership](../standards/documentation.md).

## Preserve meaning and syntax

Write naturally for the target audience; the
[glossary](../standards/naming.md#voice-and-terminology) and the [copy guide](../standards/copy.md)
cover terminology and writing style. Proofread machine-assisted drafts in the running
screen, as the OBS guide under [Further reading](#further-reading) advises, and
raise unclear source text in the PR instead of guessing.

Locale files are TypeScript objects. These are existing examples:

```ts
// en.ts
"channel.user.avatar": "{name}’s avatar",
// zh.ts
"channel.user.avatar": "{name} 的头像",
```

Keep the lookup key `channel.user.avatar`. Move `{name}` to fit the sentence, preserving
its spelling, braces and occurrence count. The formatter replaces each variable
once and accepts plain strings. For plural forms, HTML or different sentence
composition, describe the needed change in the PR so the caller and formatter
can be updated together.

Keep quotes, escapes and commas valid. Preserve commands, config keys, URLs,
download filenames and formatting placeholders. Translate
link labels and image descriptions; repair internal anchors when translating
Markdown headings. Keep legal license text and third-party notices intact.

## Add a language

Search existing issues and PRs for the language first. For a larger translation,
start an issue with its language tag, intended coverage and any terminology or
layout questions, so contributors can coordinate work and review.

1. Register the language metadata in [locales/meta.ts](../../src/client/locales/meta.ts)
   under `localeMeta`, and add its 15 entry/loading messages in
   [locales/startup.ts](../../src/client/locales/startup.ts) so startup errors
   and load failures render before a language chunk finishes loading:

   ```ts
   // meta.ts
   fr: { name: "Français", short: "FR", tag: "fr" },
   ```

   Use an ASCII filename/key, the language's native name in `name`, a short
   recognizable button label in `short`, and a matching language tag in `tag`.
   Distinguish coexisting regional/script variants.
2. Copy `src/client/locales/en.ts` to a file such as `fr.ts`. Replace
   `...startupCopy.en` with `...startupCopy.fr`, translate the remaining
   messages, write natural [playful entries](#playful-copy), and rename the
   two exports. Use `satisfies Partial<Record<CopyKey, string>>` for the
   message object, and retain the `CopyKey` and `PlayfulCatalog` type imports
   from `zh.ts`. See the [contribution criteria](../../CONTRIBUTING.md#ways-to-help).
   Chinese defines the key set; English fallback covers keys added in later updates.
3. Add a dynamic chunk importer in [locales/loader.ts](../../src/client/locales/loader.ts),
   and import the exports in [locales/index.ts](../../src/client/locales/index.ts)
   for build scripts and catalog tests (only **after translating** the catalogs):

   ```ts
   // loader.ts
   fr: () => import("./fr").then((m) => ({ copy: m.fr, playful: m.frPlayful })),
   // index.ts
   fr: { ...localeMeta.fr, copy: fr, playful: frPlayful },
   ```

   Extra languages appear in the third, shared dropdown after the Chinese and
   English shortcuts. Check language
   selection, saved preferences and App handoff against the
   [system-language policy](../standards/naming.md#interface-languages).
4. Check complete screens and the launch flow, including launcher, room and error
   states; the [module map](../standards/engineering.md#module-map) shows where
   each surface lives.
5. State coverage in the PR. The UI sets no right-to-left text direction today,
   so a right-to-left script includes that layout work.

Windows window controls and permission prompts take their labels from
[window-controls.json](../../src/client/ui/window-controls.json).

## Playful copy

Each language owns its welcome and waiting arrays. Add or remove entries
independently in each language. An empty array omits the decoration and one
entry stays static. Operational copy stays literal and complete: it tells the
user what is happening.

Welcome entries carry `text`. For example:

```ts
{ text: "Your seat is right here." },
```

Waiting entries are plain strings such as `"Pull up a comfy chair."`. Keep them
brief and natural in context. Avoid temporary trends and literal borrowed dialogue.

Timing follows the [playful-copy lifecycle](../standards/visual-language.md#playful-copy-lifecycle).
Preview welcome text at
`/__tooltip-preview`; use `/__status-preview` for waiting captions.
Check both narrow windows and language changes. The website's build picks up
welcome edits automatically; its other copy remains separate.

## Preview and check

Use the Node/npm versions and local setup in [Run from source](../README.md#run-from-source).
For UI catalog edits, run from the repository root:

```sh
npm ci
npm run typecheck
npm test -- tests/copy.test.ts
```

The tests compare the full key sets of Chinese and English. For a new language,
temporarily use `satisfies Record<CopyKey, string>` on the message object
and run `npm run typecheck` to find missing messages. After filling them in,
restore `Partial` so future additions can fall back to English. Tests also check
for obsolete keys, empty translations, placeholders, language selection and
handoff. Proofread the translation in the running UI too.

Run the local UI and server as described in the source guide. Choose the language
from **Personal settings → Interface** at the bottom-left (or **App settings**
in the App launcher). On a narrow launcher, expand **Channels** to find **App settings**.
Open the affected screen and inspect long names or counts
in context, including narrow windows, tooltips and accessible labels.
For new languages, also check a reload, App launch, switching back to English,
and the additional-language menu. Keep meaningful phrases together instead of adding
spaces or hard line breaks to force one desktop layout.

Website and film changes use the [website preview](../operations/website.md#preview).
For Markdown changes, review GitHub's rendered Markdown and translated links.
Checks follow [Contributing](../../CONTRIBUTING.md#verification-entrypoints).

## Further reading

- [OBS translation guide](https://github.com/obsproject/obs-studio/wiki/How-To-Contribute-Translations-For-OBS): proofread in the running application and understand technical terms.
- [Godot translation guide](https://contributing.godotengine.org/en/latest/other/translations.html): locate source context and coordinate terminology.
- [Weblate translation guidance](https://docs.weblate.org/en/latest/user/translating.html#translating-special-text-safely): handle placeholders and markup carefully.
- [W3C language-tag guidance](https://www.w3.org/International/questions/qa-choosing-language-tags): use BCP 47 tags to identify languages and their variants.
- [Unicode CLDR language names](https://cldr.unicode.org/translation/displaynames/languagelocale-names): menu-name reference. Browser `Intl.DisplayNames` can help find native names; choose Piik's short button label in the registry.
