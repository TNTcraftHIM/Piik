import { en, enPlayful } from "./en";
import { ja, jaPlayful } from "./ja";
import { ko, koPlayful } from "./ko";
import { localeMeta } from "./meta";
import { zh, zhPlayful } from "./zh";
import { zhHant, zhHantPlayful } from "./zh-Hant";

export {
  chineseOrEnglish,
  extraLanguages,
  isLang,
  localeMeta,
  primaryLanguages,
  resolveLang,
  type CopyKey,
  type Lang,
  type LocaleData,
  type LocaleMeta,
  type PlayfulCatalog,
  type WelcomeEntry,
} from "./meta";

// Full static registry for Node build scripts and catalog-completeness tests.
// Browser bundles import metadata from ./meta and load active chunks via ./loader.
export const locales = {
  zh: { ...localeMeta.zh, copy: zh, playful: zhPlayful },
  en: { ...localeMeta.en, copy: en, playful: enPlayful },
  "zh-Hant": { ...localeMeta["zh-Hant"], copy: zhHant, playful: zhHantPlayful },
  ja: { ...localeMeta.ja, copy: ja, playful: jaPlayful },
  ko: { ...localeMeta.ko, copy: ko, playful: koPlayful },
};
