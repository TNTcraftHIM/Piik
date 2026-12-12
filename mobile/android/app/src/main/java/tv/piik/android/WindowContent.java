package tv.piik.android;

import android.graphics.Insets;
import android.os.Build;
import android.view.View;
import android.view.WindowInsets;
import android.widget.FrameLayout;

// Native consent and runtime status content stays within system space.
final class WindowContent {
  static View wrap(View content) {
    FrameLayout frame = new FrameLayout(content.getContext());
    frame.addView(content, new FrameLayout.LayoutParams(-1, -1));
    frame.setOnApplyWindowInsetsListener(
        (view, insets) -> {
          if (Build.VERSION.SDK_INT >= 30) {
            Insets safe =
                insets.getInsets(
                    WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsets.CONSUMED;
          }
          view.setPadding(
              insets.getSystemWindowInsetLeft(),
              insets.getSystemWindowInsetTop(),
              insets.getSystemWindowInsetRight(),
              insets.getSystemWindowInsetBottom());
          return insets.consumeSystemWindowInsets();
        });
    frame.addOnAttachStateChangeListener(
        new View.OnAttachStateChangeListener() {
          public void onViewAttachedToWindow(View view) {
            view.requestApplyInsets();
          }

          public void onViewDetachedFromWindow(View view) {}
        });
    return frame;
  }
}
