package com.oc11.purchase;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Insets;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.StateListDrawable;
import android.os.Build;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.widget.AbsListView;
import android.widget.ArrayAdapter;
import android.widget.AutoCompleteTextView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;

import java.util.List;

/** Shared presentation only. Business rules, values and listeners stay in each screen. */
public final class AppUi {
    public static final int BACKGROUND = Color.rgb(245, 247, 246);
    public static final int SURFACE = Color.WHITE;
    public static final int TEXT = Color.rgb(24, 53, 43);
    public static final int MUTED = Color.rgb(92, 113, 104);
    public static final int GREEN = Color.rgb(18, 107, 80);
    public static final int GREEN_SOFT = Color.rgb(231, 243, 236);
    public static final int BORDER = Color.rgb(221, 231, 225);
    public static final int WARNING = Color.rgb(154, 91, 16);
    public static final int WARNING_SOFT = Color.rgb(255, 243, 222);
    public static final int ERROR = Color.rgb(180, 35, 24);
    public static final int ERROR_SOFT = Color.rgb(255, 240, 238);

    public static final int BUTTON_PRIMARY = 1;
    public static final int BUTTON_SECONDARY = 2;
    public static final int BUTTON_QUIET = 3;
    public static final int BUTTON_DANGER = 4;

    private static final int DISABLED_TEXT = Color.rgb(116, 136, 125);
    private static final int DISABLED_FILL = Color.rgb(234, 239, 236);
    private final Activity activity;

    public AppUi(Activity activity) {
        this.activity = activity;
    }

    public int dp(float value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }

    public TextView text(String value, float sizeSp, boolean bold) {
        TextView view = new TextView(activity);
        view.setText(value);
        view.setTextSize(sizeSp);
        view.setTextColor(TEXT);
        view.setTypeface(Typeface.create(bold ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
        // Keep font padding: Vietnamese accents and larger system fonts must not be clipped.
        view.setIncludeFontPadding(true);
        view.setLineSpacing(dp(2), 1f);
        return view;
    }

    public TextView muted(String value) {
        TextView view = text(value, 13, false);
        view.setTextColor(MUTED);
        return view;
    }

    public TextView label(String value) {
        return text(value, 14, true);
    }

    public LinearLayout column() {
        LinearLayout view = new LinearLayout(activity);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }

    public LinearLayout row() {
        LinearLayout view = new LinearLayout(activity);
        view.setOrientation(LinearLayout.HORIZONTAL);
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }

    public LinearLayout page() {
        LinearLayout view = column();
        view.setPadding(dp(20), dp(20), dp(20), dp(20));
        view.setBackgroundColor(BACKGROUND);
        return view;
    }

    public LinearLayout card() {
        LinearLayout view = column();
        view.setPadding(dp(16), dp(16), dp(16), dp(16));
        view.setBackground(shape(SURFACE, 16, BORDER, 1));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.bottomMargin = dp(12);
        view.setLayoutParams(params);
        return view;
    }

    public View space(int heightDp) {
        View view = new View(activity);
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        view.setLayoutParams(new LinearLayout.LayoutParams(1, dp(heightDp)));
        return view;
    }

    public Button button(String value) {
        return button(value, BUTTON_SECONDARY);
    }

    public Button button(String value, int style) {
        Button view = new Button(activity);
        view.setText(value);
        styleButton(view, style);
        view.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return view;
    }

    /** Also styles existing dialog buttons without changing their click listeners. */
    public void styleButton(Button view, int style) {
        int fill = style == BUTTON_PRIMARY ? GREEN
                : style == BUTTON_DANGER ? ERROR_SOFT
                : style == BUTTON_QUIET ? Color.TRANSPARENT : SURFACE;
        int foreground = style == BUTTON_PRIMARY ? SURFACE
                : style == BUTTON_DANGER ? ERROR : GREEN;
        int stroke = style == BUTTON_SECONDARY ? BORDER : Color.TRANSPARENT;
        StateListDrawable states = new StateListDrawable();
        if (style == BUTTON_SECONDARY) {
            // Payment selectors retain their existing disabled-when-selected behavior.
            states.addState(new int[]{android.R.attr.state_selected}, shape(GREEN_SOFT, 12, GREEN, 1));
        }
        states.addState(new int[]{-android.R.attr.state_enabled},
                shape(DISABLED_FILL, 12, Color.TRANSPARENT, 0));
        states.addState(new int[]{android.R.attr.state_focused},
                shape(fill, 12, style == BUTTON_DANGER ? ERROR : GREEN, 2));
        states.addState(new int[]{}, shape(fill, 12, stroke, style == BUTTON_SECONDARY ? 1 : 0));
        int ripple = style == BUTTON_PRIMARY ? 0x30FFFFFF : 0x18126B50;
        view.setBackgroundTintList(null);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(ripple), states,
                shape(Color.WHITE, 12, Color.TRANSPARENT, 0)));
        if (style == BUTTON_SECONDARY) {
            view.setTextColor(new ColorStateList(
                    new int[][]{{android.R.attr.state_selected}, {-android.R.attr.state_enabled}, {}},
                    new int[]{GREEN, DISABLED_TEXT, foreground}));
        } else {
            view.setTextColor(new ColorStateList(
                    new int[][]{{-android.R.attr.state_enabled}, {}},
                    new int[]{DISABLED_TEXT, foreground}));
        }
        view.setAllCaps(false);
        view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        view.setTextSize(15);
        view.setIncludeFontPadding(true);
        view.setSingleLine(false);
        view.setMaxLines(Integer.MAX_VALUE);
        view.setEllipsize(null);
        view.setGravity(Gravity.CENTER);
        view.setPadding(dp(16), dp(12), dp(16), dp(12));
        view.setMinHeight(dp(48));
        view.setMinimumHeight(dp(48));
        view.setMinWidth(0);
        view.setMinimumWidth(0);
        view.setStateListAnimator(null);
        view.setElevation(0);
    }

    /** Does not alter input type, value, filters, selection, adapters or listeners. */
    public void styleInput(EditText view) {
        view.setTextSize(16);
        view.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
        view.setTextColor(new ColorStateList(
                new int[][]{{-android.R.attr.state_enabled}, {}}, new int[]{MUTED, TEXT}));
        view.setHintTextColor(MUTED);
        view.setHighlightColor(GREEN_SOFT);
        view.setIncludeFontPadding(true);
        view.setBackgroundTintList(null);
        view.setBackground(inputBackground());
        view.setPadding(dp(14), dp(12), dp(14), dp(12));
        view.setMinHeight(dp(52));
        view.setMinimumHeight(dp(52));
        if (view instanceof AutoCompleteTextView) {
            ((AutoCompleteTextView) view).setDropDownBackgroundDrawable(shape(SURFACE, 12, BORDER, 1));
        }
    }

    /** Keeps the spinner adapter, selected position and selection listener intact. */
    public void styleSpinner(Spinner view) {
        Drawable background = new LayerDrawable(new Drawable[]{inputBackground(), new SpinnerChevron(view)});
        view.setBackgroundTintList(null);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(0x18126B50), background,
                shape(Color.WHITE, 12, Color.TRANSPARENT, 0)));
        view.setPaddingRelative(dp(14), dp(8), dp(40), dp(8));
        view.setMinimumHeight(dp(52));
        view.setPopupBackgroundDrawable(shape(SURFACE, 12, BORDER, 1));
    }

    /** Keeps ArrayAdapter's data, filtering and positions; only its row presentation changes. */
    public ArrayAdapter<String> choices(List<String> items) {
        return new ArrayAdapter<String>(activity, android.R.layout.simple_spinner_dropdown_item, items) {
            @Override
            public View getView(int position, View convertView, ViewGroup parent) {
                return choiceView(position, convertView, parent, !(parent instanceof Spinner));
            }

            @Override
            public View getDropDownView(int position, View convertView, ViewGroup parent) {
                return choiceView(position, convertView, parent, true);
            }

            private View choiceView(int position, View convertView, ViewGroup parent, boolean dropdown) {
                TextView view = convertView instanceof TextView
                        ? (TextView) convertView : text("", 16, false);
                // A row can be rebound between the selected view and a popup. Restore
                // its accessibility node and let the current ListView install its own
                // item delegate instead of retaining one from an earlier popup.
                view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
                view.setAccessibilityDelegate(null);
                view.setText(getItem(position));
                view.setTextSize(16);
                view.setTextColor(TEXT);
                view.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
                view.setIncludeFontPadding(true);
                view.setLineSpacing(dp(2), 1f);
                view.setSingleLine(false);
                view.setMaxLines(Integer.MAX_VALUE);
                view.setEllipsize(null);
                view.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
                int horizontalPadding = dropdown ? dp(14) : 0;
                view.setPaddingRelative(horizontalPadding, dp(8), horizontalPadding, dp(8));
                view.setMinHeight(dp(48));
                view.setMinimumHeight(dp(48));
                // Spinner and popup ListView require different LayoutParams classes.
                // Always create the destination parent's type, even for a recycled view.
                view.setLayoutParams(parent instanceof AbsListView
                        ? new AbsListView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                        : new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
                return view;
            }
        };
    }

    public void field(LinearLayout parent, String title, View input) {
        if (input.getId() == View.NO_ID) input.setId(View.generateViewId());
        TextView label = label(title);
        label.setLabelFor(input.getId());
        parent.addView(label);
        parent.addView(space(6));
        if (input instanceof EditText) styleInput((EditText) input);
        else if (input instanceof Spinner) styleSpinner((Spinner) input);
        parent.addView(input, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        parent.addView(space(16));
    }

    public TextView badge(String value, int textColor, int backgroundColor) {
        TextView view = text(value, 12, true);
        view.setTextColor(textColor);
        view.setBackground(shape(backgroundColor, 20, Color.TRANSPARENT, 0));
        view.setPadding(dp(10), dp(5), dp(10), dp(5));
        view.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return view;
    }

    public LinearLayout emptyState(String title, String detail) {
        LinearLayout view = card();
        view.setPadding(dp(20), dp(24), dp(20), dp(24));
        TextView heading = text(title, 16, true);
        view.addView(heading);
        view.addView(space(6));
        view.addView(muted(detail));
        return view;
    }

    public View divider() {
        View view = new View(activity);
        view.setBackgroundColor(BORDER);
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        view.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));
        return view;
    }

    public ScrollView scroll(View content) {
        ScrollView view = new ScrollView(activity);
        view.setFillViewport(true);
        view.setClipToPadding(false);
        view.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
        view.setScrollBarStyle(View.SCROLLBARS_INSIDE_OVERLAY);
        view.addView(content, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return view;
    }

    /** Fits both the scroll area and fixed action bars above system UI and the keyboard. */
    @SuppressWarnings("deprecation")
    public void setContentView(View content) {
        Window window = activity.getWindow();
        resizeForKeyboard(window);
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
                | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        FrameLayout safeArea = new FrameLayout(activity);
        safeArea.setBackgroundColor(BACKGROUND);
        safeArea.addView(content, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            WindowManager.LayoutParams attributes = window.getAttributes();
            attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(attributes);
            safeArea.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets system = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets keyboard = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(system.left, system.top, system.right, Math.max(system.bottom, keyboard.bottom));
                return WindowInsets.CONSUMED;
            });
        } else {
            // On Android 7–10 the decor handles system bars, cutouts and adjustResize.
            window.setStatusBarColor(BACKGROUND);
            window.setNavigationBarColor(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? BACKGROUND : TEXT);
            int flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            window.getDecorView().setSystemUiVisibility(flags);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        activity.setContentView(safeArea);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // During onCreate the decor may not be attached yet, so its controller is null.
            safeArea.post(() -> {
                WindowInsetsController controller = window.getInsetsController();
                if (controller != null) {
                    int appearance = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    controller.setSystemBarsAppearance(appearance, appearance);
                }
            });
            safeArea.requestApplyInsets();
        }
    }

    public AlertDialog.Builder dialog(String title) {
        return new AlertDialog.Builder(activity, R.style.Theme_Oc11_Dialog).setTitle(title);
    }

    public AlertDialog show(AlertDialog.Builder builder) {
        AlertDialog dialog = builder.show();
        styleDialog(dialog);
        return dialog;
    }

    /** Call after show(), including dialogs whose positive listener is replaced by the screen. */
    public void styleDialog(AlertDialog dialog) {
        Window window = dialog.getWindow();
        if (window != null) {
            resizeForKeyboard(window);
            window.setBackgroundDrawable(shape(SURFACE, 20, BORDER, 1));
            int availableWidth = activity.getResources().getDisplayMetrics().widthPixels;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                availableWidth = activity.getWindowManager().getCurrentWindowMetrics().getBounds().width();
            }
            window.setLayout(Math.min(dp(600), Math.max(1, availableWidth - dp(32))),
                    ViewGroup.LayoutParams.WRAP_CONTENT);
            WindowManager.LayoutParams attributes = window.getAttributes();
            attributes.dimAmount = 0.28f;
            window.setAttributes(attributes);
        }
        TextView message = dialog.findViewById(android.R.id.message);
        if (message != null) {
            message.setTextColor(TEXT);
            message.setTextSize(16);
            message.setLineSpacing(dp(2), 1f);
        }
        int titleId = activity.getResources().getIdentifier("alertTitle", "id", "android");
        TextView title = titleId == 0 ? null : dialog.findViewById(titleId);
        if (title != null) {
            title.setTextColor(TEXT);
            title.setTextSize(20);
            title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            title.setSingleLine(false);
            title.setEllipsize(null);
        }
        for (int which : new int[]{AlertDialog.BUTTON_NEGATIVE, AlertDialog.BUTTON_NEUTRAL, AlertDialog.BUTTON_POSITIVE}) {
            Button button = dialog.getButton(which);
            if (button == null) continue;
            styleButton(button, which == AlertDialog.BUTTON_POSITIVE ? BUTTON_PRIMARY : BUTTON_QUIET);
            button.setTextSize(14);
            ViewGroup.LayoutParams params = button.getLayoutParams();
            if (params != null) {
                params.height = ViewGroup.LayoutParams.WRAP_CONTENT;
                button.setLayoutParams(params);
            }
        }
    }

    private void resizeForKeyboard(Window window) {
        int inputMode = window.getAttributes().softInputMode;
        window.setSoftInputMode((inputMode & ~WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST)
                | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    }

    private StateListDrawable inputBackground() {
        StateListDrawable drawable = new StateListDrawable();
        drawable.addState(new int[]{-android.R.attr.state_enabled}, shape(BACKGROUND, 12, BORDER, 1));
        drawable.addState(new int[]{android.R.attr.state_focused}, shape(SURFACE, 12, GREEN, 2));
        drawable.addState(new int[]{}, shape(SURFACE, 12, BORDER, 1));
        return drawable;
    }

    private GradientDrawable shape(int color, int radiusDp, int borderColor, int borderDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radiusDp));
        if (borderDp > 0) drawable.setStroke(dp(borderDp), borderColor);
        return drawable;
    }

    /** A local vector chevron keeps spinner choices visible without an external icon font. */
    private final class SpinnerChevron extends Drawable {
        private final Spinner spinner;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        SpinnerChevron(Spinner spinner) {
            this.spinner = spinner;
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(dp(2));
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeJoin(Paint.Join.ROUND);
        }

        @Override
        public void draw(Canvas canvas) {
            Rect bounds = getBounds();
            float x = spinner.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL
                    ? bounds.left + dp(20) : bounds.right - dp(20);
            float y = bounds.exactCenterY();
            paint.setColor(spinner.isEnabled() ? GREEN : MUTED);
            Path path = new Path();
            path.moveTo(x - dp(4), y - dp(2));
            path.lineTo(x, y + dp(2));
            path.lineTo(x + dp(4), y - dp(2));
            canvas.drawPath(path, paint);
        }

        @Override
        public void setAlpha(int alpha) { paint.setAlpha(alpha); }

        @Override
        public void setColorFilter(ColorFilter colorFilter) { paint.setColorFilter(colorFilter); }

        @Override
        public int getOpacity() { return PixelFormat.TRANSLUCENT; }

        @Override
        public boolean isStateful() { return true; }

        @Override
        protected boolean onStateChange(int[] state) {
            invalidateSelf();
            return true;
        }
    }
}
