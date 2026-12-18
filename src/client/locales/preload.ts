import type { Lang, LocaleData } from "./meta";

// Browser builds load translation catalogs on demand. Vitest aliases this module
// to ./preload-all so unit tests keep synchronous access across module resets.
export const preloadedLocales: Partial<Record<Lang, LocaleData>> | undefined = undefined;
