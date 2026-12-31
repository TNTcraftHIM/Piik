package tv.piik.android;

import android.content.Context;
import android.content.res.Configuration;
import android.content.res.Resources;

/** WebView adds its translations to the host assets. Match only Piik's native translations. */
final class NativeStrings {
  private static final String[] SUPPORTED = {"en", "zh-Hans", "zh-Hant", "ja", "ko"};

  static Resources of(Context context) {
    Resources resources = context.getResources();
    var locales = resources.getConfiguration().getLocales();
    var selected = locales.getFirstMatch(SUPPORTED);
    if (selected == null || selected.equals(locales.get(0))) return resources;
    Configuration override = new Configuration();
    override.setLocale(selected);
    return context.createConfigurationContext(override).getResources();
  }

  private NativeStrings() {}
}
