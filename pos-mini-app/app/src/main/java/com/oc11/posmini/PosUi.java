package com.oc11.posmini;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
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
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** Exact POS PC color palette and reusable programmatic UI builders. */
final class PosUi {
    // Exact tokens from manager-web/src/PosApp.css
    static final int TOPBAR = Color.parseColor("#064F73");
    static final int ON_TOPBAR = Color.WHITE;
    static final int SURFACE = Color.parseColor("#F1F5F9");
    static final int PANEL = Color.WHITE;
    static final int LINE = Color.parseColor("#CBD9E4");
    static final int PRIMARY = Color.parseColor("#0369A1");
    static final int PRIMARY_PRESSED = Color.parseColor("#075985");
    static final int SELECTED = Color.parseColor("#E7F5FF");
    static final int TILE = Color.parseColor("#EFF8FF");
    static final int TILE_LINE = Color.parseColor("#B7DCF4");
    static final int WARNING_BG = Color.parseColor("#FEF3C7");
    static final int WARNING = Color.parseColor("#92400E");
    static final int WARNING_DOT = Color.parseColor("#D97706");
    static final int SUCCESS_BG = Color.parseColor("#DCFCE7");
    static final int SUCCESS = Color.parseColor("#166534");
    static final int SUCCESS_LINE = Color.parseColor("#86EFAC");
    static final int DANGER_BG = Color.parseColor("#FEE2E2");
    static final int DANGER = Color.parseColor("#B91C1C");
    static final int DANGER_LINE = Color.parseColor("#DC2626");
    static final int INK = Color.parseColor("#0F172A");
    static final int SECONDARY = Color.parseColor("#334155");
    static final int MUTED = Color.parseColor("#475569");
    static final int PLACEHOLDER = Color.parseColor("#64748B");
    static final int DISABLED_BG = Color.parseColor("#E2E8F0");

    static final int BTN_PRIMARY = 1;
    static final int BTN_OUTLINE = 2;
    static final int BTN_QUIET = 3;
    static final int BTN_DANGER = 4;
    static final int BTN_DANGER_QUIET = 5;

    private final Activity activity;

    PosUi(Activity activity) {
        this.activity = activity;
    }

    int dp(float value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }

    TextView text(String value, float sizeSp, boolean bold) {
        return text(value, sizeSp, bold, INK);
    }

    TextView text(String value, float sizeSp, boolean bold, int color) {
        TextView view = new TextView(activity);
        view.setText(value);
        view.setTextSize(sizeSp);
        view.setTextColor(color);
        view.setTypeface(Typeface.create(bold ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
        // Keep font padding so Vietnamese diacritics never clip.
        view.setIncludeFontPadding(true);
        view.setLineSpacing(dp(2), 1f);
        return view;
    }

    TextView muted(String value, float sizeSp) {
        return text(value, sizeSp, false, MUTED);
    }

    LinearLayout column() {
        LinearLayout view = new LinearLayout(activity);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }

    LinearLayout row() {
        LinearLayout view = new LinearLayout(activity);
        view.setOrientation(LinearLayout.HORIZONTAL);
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }

    LinearLayout card(int bgColor, int radiusDp, int borderColor, int borderDp) {
        LinearLayout view = column();
        view.setBackground(shape(bgColor, radiusDp, borderColor, borderDp));
        return view;
    }

    View spaceH(int widthDp) {
        View view = new View(activity);
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        view.setLayoutParams(new LinearLayout.LayoutParams(dp(widthDp), 1));
        return view;
    }

    View spaceV(int heightDp) {
        View view = new View(activity);
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        view.setLayoutParams(new LinearLayout.LayoutParams(1, dp(heightDp)));
        return view;
    }

    View divider() {
        View view = new View(activity);
        view.setBackgroundColor(LINE);
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        view.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1))));
        return view;
    }

    ScrollView scroll(View child) {
        ScrollView view = new ScrollView(activity);
        view.setFillViewport(true);
        view.setClipToPadding(false);
        view.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
        view.addView(child, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return view;
    }

    GradientDrawable shape(int fillColor, float radiusDp, int borderColor, float borderDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fillColor);
        d.setCornerRadius(dp(radiusDp));
        if (borderDp > 0f) {
            d.setStroke(Math.max(1, dp(borderDp)), borderColor);
        }
        return d;
    }

    RippleDrawable rippleCard(int fillColor, int pressedColor, float radiusDp, int borderColor, float borderDp) {
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_pressed}, shape(pressedColor, radiusDp, borderColor, borderDp));
        states.addState(new int[]{}, shape(fillColor, radiusDp, borderColor, borderDp));
        return new RippleDrawable(
                ColorStateList.valueOf(0x180369A1),
                states,
                shape(Color.WHITE, radiusDp, Color.TRANSPARENT, 0));
    }

    TextView pill(String label, int textColor, int bgColor, int borderColor) {
        TextView tv = text(label, 12, true, textColor);
        tv.setBackground(shape(bgColor, 999, borderColor, borderColor == Color.TRANSPARENT ? 0 : 1));
        tv.setPadding(dp(10), dp(4), dp(10), dp(4));
        tv.setGravity(Gravity.CENTER);
        tv.setSingleLine(true);
        return tv;
    }

    Button button(String label, int style) {
        Button b = new Button(activity);
        b.setText(label);
        styleButton(b, style);
        return b;
    }

    void styleButton(Button view, int style) {
        int fill;
        int pressed;
        int fg;
        int border = Color.TRANSPARENT;
        float borderDp = 0f;
        int rippleColor;

        switch (style) {
            case BTN_PRIMARY:
                fill = PRIMARY;
                pressed = PRIMARY_PRESSED;
                fg = Color.WHITE;
                rippleColor = 0x33FFFFFF;
                break;
            case BTN_OUTLINE:
                fill = PANEL;
                pressed = SELECTED;
                fg = PRIMARY;
                border = PRIMARY;
                borderDp = 1.5f;
                rippleColor = 0x1F0369A1;
                break;
            case BTN_DANGER:
                fill = DANGER_BG;
                pressed = Color.parseColor("#FECACA");
                fg = DANGER;
                border = DANGER_LINE;
                borderDp = 1f;
                rippleColor = 0x1FDC2626;
                break;
            case BTN_DANGER_QUIET:
                fill = Color.TRANSPARENT;
                pressed = DANGER_BG;
                fg = DANGER;
                rippleColor = 0x1FDC2626;
                break;
            case BTN_QUIET:
            default:
                fill = Color.TRANSPARENT;
                pressed = SELECTED;
                fg = PRIMARY;
                rippleColor = 0x1A0369A1;
                break;
        }

        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{-android.R.attr.state_enabled}, shape(DISABLED_BG, 10, Color.TRANSPARENT, 0));
        states.addState(new int[]{android.R.attr.state_pressed}, shape(pressed, 10, border, borderDp));
        states.addState(new int[]{}, shape(fill, 10, border, borderDp));

        view.setBackgroundTintList(null);
        view.setBackground(new RippleDrawable(
                ColorStateList.valueOf(rippleColor),
                states,
                shape(Color.WHITE, 10, Color.TRANSPARENT, 0)));
        view.setTextColor(new ColorStateList(
                new int[][]{{-android.R.attr.state_enabled}, {}},
                new int[]{MUTED, fg}));
        view.setAllCaps(false);
        view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        view.setTextSize(15);
        view.setIncludeFontPadding(true);
        view.setGravity(Gravity.CENTER);
        view.setPadding(dp(14), dp(10), dp(14), dp(10));
        view.setMinHeight(dp(46));
        view.setMinimumHeight(dp(46));
        view.setMinWidth(0);
        view.setMinimumWidth(0);
        view.setStateListAnimator(null);
        view.setElevation(0);
    }

    EditText input(String hint) {
        EditText edit = new EditText(activity);
        edit.setHint(hint);
        styleInput(edit);
        return edit;
    }

    void styleInput(EditText edit) {
        edit.setTextSize(15);
        edit.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
        edit.setTextColor(INK);
        edit.setHintTextColor(PLACEHOLDER);
        edit.setHighlightColor(SELECTED);
        edit.setIncludeFontPadding(true);
        edit.setBackgroundTintList(null);
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{-android.R.attr.state_enabled}, shape(DISABLED_BG, 10, LINE, 1));
        states.addState(new int[]{android.R.attr.state_focused}, shape(PANEL, 10, PRIMARY, 2));
        states.addState(new int[]{}, shape(PANEL, 10, LINE, 1));
        edit.setBackground(states);
        edit.setPadding(dp(12), dp(10), dp(12), dp(10));
        edit.setMinHeight(dp(46));
        edit.setMinimumHeight(dp(46));
    }

    TextView chip(String label, boolean selected) {
        TextView tv = text(label, 13, selected, selected ? PRIMARY : SECONDARY);
        tv.setBackground(rippleCard(
                selected ? SELECTED : PANEL,
                SELECTED,
                999,
                selected ? PRIMARY : LINE,
                selected ? 1.5f : 1f));
        tv.setPadding(dp(14), dp(8), dp(14), dp(8));
        tv.setMinHeight(dp(38));
        tv.setGravity(Gravity.CENTER);
        tv.setSingleLine(true);
        return tv;
    }

    TextView iconButton(String symbol, String contentDesc, int textColor, int pressedBg) {
        TextView tv = text(symbol, 20, true, textColor);
        tv.setGravity(Gravity.CENTER);
        tv.setContentDescription(contentDesc);
        tv.setMinWidth(dp(44));
        tv.setMinHeight(dp(44));
        tv.setBackground(rippleCard(Color.TRANSPARENT, pressedBg, 10, Color.TRANSPARENT, 0));
        return tv;
    }

    /** Nút biểu tượng 44dp, dùng vector trong res/drawable. */
    ImageView icon(int drawable, String contentDesc, int color, int pressedBg) {
        ImageView view = new ImageView(activity);
        view.setImageResource(drawable);
        view.setImageTintList(ColorStateList.valueOf(color));
        view.setContentDescription(contentDesc);
        view.setScaleType(ImageView.ScaleType.CENTER);
        view.setBackground(rippleCard(Color.TRANSPARENT, pressedBg, 10, Color.TRANSPARENT, 0));
        return view;
    }

    /** Thẻ lọc kiểu gạch chân; badge > 0 hiện số nhỏ bên cạnh tên. */
    LinearLayout tab(String label, int badge, boolean selected) {
        LinearLayout view = column();
        view.setContentDescription(badge > 0 ? label + " " + badge : label);
        view.setBackground(rippleCard(Color.TRANSPARENT, SELECTED, 0, Color.TRANSPARENT, 0));
        LinearLayout line = row();
        line.setGravity(Gravity.CENTER);
        line.setPadding(dp(11), dp(12), dp(11), dp(9));
        TextView name = text(label, 14, selected, selected ? PRIMARY : SECONDARY);
        name.setSingleLine(true);
        line.addView(name);
        if (badge > 0) {
            TextView count = text(Integer.toString(badge), 11, true, Color.WHITE);
            count.setGravity(Gravity.CENTER);
            count.setMinWidth(dp(18));
            count.setPadding(dp(5), 0, dp(5), 0);
            count.setBackground(shape(PRIMARY, 999, Color.TRANSPARENT, 0));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.leftMargin = dp(5);
            line.addView(count, lp);
        }
        view.addView(line);
        View underline = new View(activity);
        underline.setBackgroundColor(selected ? PRIMARY : Color.TRANSPARENT);
        view.addView(underline, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3)));
        return view;
    }

    /** Edge-to-edge safe area with #064F73 top inset so topbar blends seamlessly under the status bar. */
    @SuppressWarnings("deprecation")
    void setContentView(View content) {
        Window window = activity.getWindow();
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
                | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);

        FrameLayout outer = new FrameLayout(activity);
        outer.setBackgroundColor(TOPBAR);

        LinearLayout inner = column();
        inner.setBackgroundColor(SURFACE);
        outer.addView(inner, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        View topSpacer = new View(activity);
        topSpacer.setBackgroundColor(TOPBAR);
        inner.addView(topSpacer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0));

        inner.addView(content, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        View bottomSpacer = new View(activity);
        bottomSpacer.setBackgroundColor(PANEL);
        inner.addView(bottomSpacer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0));

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            WindowManager.LayoutParams attrs = window.getAttributes();
            attrs.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(attrs);
            outer.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets sys = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets ime = insets.getInsets(WindowInsets.Type.ime());
                ViewGroup.LayoutParams topLp = topSpacer.getLayoutParams();
                topLp.height = sys.top;
                topSpacer.setLayoutParams(topLp);
                ViewGroup.LayoutParams botLp = bottomSpacer.getLayoutParams();
                botLp.height = Math.max(sys.bottom, ime.bottom);
                bottomSpacer.setLayoutParams(botLp);
                inner.setPadding(sys.left, 0, sys.right, 0);
                return WindowInsets.CONSUMED;
            });
        } else {
            window.setStatusBarColor(TOPBAR);
            window.setNavigationBarColor(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? PANEL : INK);
            int flags = 0;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            }
            window.getDecorView().setSystemUiVisibility(flags);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }

        activity.setContentView(outer);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            outer.post(() -> {
                WindowInsetsController controller = window.getInsetsController();
                if (controller != null) {
                    // Light (white) status bar icons on dark #064F73 topbar; dark nav bar icons on white nav bar.
                    controller.setSystemBarsAppearance(
                            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
                            WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
                }
            });
            outer.requestApplyInsets();
        }
    }

    Dialog createRoundedDialog(View body, boolean bottomSheet) {
        Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setContentView(body);
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(shape(PANEL, 18, LINE, 1));
            int availW = activity.getResources().getDisplayMetrics().widthPixels;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                availW = activity.getWindowManager().getCurrentWindowMetrics().getBounds().width();
            }
            int dialogWidth = bottomSheet
                    ? Math.min(dp(640), availW)
                    : Math.min(dp(560), Math.max(1, availW - dp(28)));
            window.setLayout(dialogWidth, ViewGroup.LayoutParams.WRAP_CONTENT);
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.gravity = bottomSheet ? Gravity.BOTTOM : Gravity.CENTER;
            lp.dimAmount = 0.36f;
            lp.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE;
            window.setAttributes(lp);
            if (bottomSheet) {
                GradientDrawable sheetBg = new GradientDrawable();
                sheetBg.setColor(PANEL);
                float r = dp(20);
                sheetBg.setCornerRadii(new float[]{r, r, r, r, 0, 0, 0, 0});
                window.setBackgroundDrawable(sheetBg);
            }
        }
        return dialog;
    }

    AlertDialog showConfirm(
            String title,
            String message,
            String positiveLabel,
            boolean dangerous,
            Runnable onConfirm) {
        AlertDialog dialog = new AlertDialog.Builder(activity, R.style.Theme_Oc11PosMini_Dialog)
                .setTitle(title)
                .setMessage(message)
                .setNegativeButton("Đóng", null)
                .setPositiveButton(positiveLabel, (d, which) -> {
                    if (onConfirm != null) onConfirm.run();
                })
                .show();
        styleAlertDialog(dialog, dangerous);
        return dialog;
    }

    void styleAlertDialog(AlertDialog dialog, boolean dangerPositive) {
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(shape(PANEL, 16, LINE, 1));
            int availW = activity.getResources().getDisplayMetrics().widthPixels;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                availW = activity.getWindowManager().getCurrentWindowMetrics().getBounds().width();
            }
            window.setLayout(Math.min(dp(520), Math.max(1, availW - dp(32))),
                    ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        TextView msg = dialog.findViewById(android.R.id.message);
        if (msg != null) {
            msg.setTextColor(SECONDARY);
            msg.setTextSize(15);
            msg.setLineSpacing(dp(2), 1f);
        }
        Button pos = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (pos != null) {
            styleButton(pos, dangerPositive ? BTN_DANGER : BTN_PRIMARY);
            pos.setTextSize(14);
        }
        Button neg = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        if (neg != null) {
            styleButton(neg, BTN_QUIET);
            neg.setTextSize(14);
        }
    }
}
