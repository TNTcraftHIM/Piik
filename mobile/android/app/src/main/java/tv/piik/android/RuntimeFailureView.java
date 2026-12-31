package tv.piik.android;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Set;
import java.util.concurrent.CompletionException;

final class RuntimeFailureView {
  static View create(Context context, AppRuntimeService.Failure failure, Runnable restart) {
    var strings = NativeStrings.of(context);
    ScrollView scroll = new ScrollView(context);
    LinearLayout panel = new LinearLayout(context);
    panel.setOrientation(LinearLayout.VERTICAL);
    int padding = Math.round(24 * context.getResources().getDisplayMetrics().density);
    panel.setPadding(padding, 2 * padding, padding, padding);
    scroll.addView(panel);

    TextView title = new TextView(context);
    title.setTextAppearance(android.R.style.TextAppearance_Material_Headline);
    title.setText(strings.getText(failure.title()));
    title.setAccessibilityHeading(true);
    panel.addView(title);
    Button restartButton = new Button(context);
    restartButton.setText(strings.getText(R.string.restart_piik));
    restartButton.setOnClickListener(view -> restart.run());
    panel.addView(restartButton);

    String details = details(context, failure.cause());
    TextView detailsHeading = new TextView(context);
    detailsHeading.setTextAppearance(android.R.style.TextAppearance_Material_Subhead);
    detailsHeading.setText(strings.getText(R.string.runtime_technical_details));
    detailsHeading.setAccessibilityHeading(true);
    detailsHeading.setPadding(0, padding, 0, 0);
    panel.addView(detailsHeading);
    TextView report = new TextView(context);
    report.setText(details);
    report.setTextIsSelectable(true);
    panel.addView(report);

    Button copy = new Button(context);
    copy.setText(strings.getText(R.string.runtime_copy_details));
    copy.setOnClickListener(view -> {
      context.getSystemService(ClipboardManager.class).setPrimaryClip(
          ClipData.newPlainText(strings.getText(R.string.runtime_technical_details), details));
      if (Build.VERSION.SDK_INT < 33) {
        Toast.makeText(context, strings.getText(R.string.runtime_details_copied), Toast.LENGTH_SHORT).show();
      }
    });
    panel.addView(copy);
    return scroll;
  }

  private static String details(Context context, Throwable cause) {
    StringBuilder report = new StringBuilder("Piik App");
    try {
      PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
      report.append(' ').append(info.versionName).append(" (").append(info.getLongVersionCode()).append(')');
    } catch (PackageManager.NameNotFoundException ignored) {
      // The platform and cause still describe the failure.
    }
    report.append("\nAndroid ").append(Build.VERSION.RELEASE).append(" (API ")
        .append(Build.VERSION.SDK_INT).append(") · ").append(System.getProperty("os.arch"))
        .append("\n").append(Build.MANUFACTURER).append(' ').append(Build.MODEL);

    if (cause instanceof CompletionException && cause.getCause() != null) cause = cause.getCause();
    Set<Throwable> seen = Collections.newSetFromMap(new IdentityHashMap<>());
    for (Throwable next = cause; next != null && seen.add(next); next = next.getCause()) {
      report.append('\n').append(next);
    }
    return report.toString();
  }
}
