package com.oc11.posmini;

import java.net.URL;
import java.text.Normalizer;
import java.util.Locale;
import java.util.regex.Pattern;

/** Pure Java calculation, formatting, validation, and Vietnamese search helpers. */
public final class OrderMath {
    private static final Pattern COMBINING_MARKS = Pattern.compile("\\p{InCombiningDiacriticalMarks}+");
    private static final Pattern MULTI_SPACE = Pattern.compile("\\s+");
    private static final Pattern STORE_ID_PATTERN = Pattern.compile("[a-zA-Z0-9]{8,64}");
    private static final long MAX_MONEY = 999_999_999_999L;

    private OrderMath() {}

    /** Formats a VND amount using dots as thousands separators and trailing "đ", e.g. 634.000đ. */
    public static String formatVnd(long amount) {
        return formatNumberOnly(amount) + "đ";
    }

    /** Formats an integer amount with Vietnamese dot thousands separators, e.g. 634.000. */
    public static String formatNumberOnly(long amount) {
        boolean negative = amount < 0;
        long abs = negative ? (amount == Long.MIN_VALUE ? Long.MAX_VALUE : -amount) : amount;
        String digits = Long.toString(abs);
        StringBuilder out = new StringBuilder(digits.length() + digits.length() / 3 + 1);
        if (negative) out.append('-');
        int len = digits.length();
        for (int i = 0; i < len; i++) {
            if (i > 0 && (len - i) % 3 == 0) out.append('.');
            out.append(digits.charAt(i));
        }
        return out.toString();
    }

    /** Formats a positive option surcharge concisely, e.g. "+100k" or "+15.500đ". */
    public static String formatShortPlus(long extraPrice) {
        if (extraPrice <= 0) return "";
        if (extraPrice % 1000 == 0) {
            return "+" + formatNumberOnly(extraPrice / 1000) + "k";
        }
        return "+" + formatVnd(extraPrice);
    }

    /** Vietnamese accent-insensitive fold: NFD + strip combining marks + đ/Đ -> d + lowercase. */
    public static String normalizeSearch(String input) {
        if (input == null) return "";
        String trimmed = input.trim();
        if (trimmed.isEmpty()) return "";
        String replaced = trimmed.replace('đ', 'd').replace('Đ', 'D');
        String decomposed = Normalizer.normalize(replaced, Normalizer.Form.NFD);
        String stripped = COMBINING_MARKS.matcher(decomposed).replaceAll("");
        String folded = stripped.toLowerCase(Locale.ROOT);
        return MULTI_SPACE.matcher(folded).replaceAll(" ").trim();
    }

    /** Returns true if normalized query is empty or contained in any normalized candidate field. */
    public static boolean matchesSearch(String normalizedQuery, String... fields) {
        if (normalizedQuery == null || normalizedQuery.isEmpty()) return true;
        if (fields == null) return false;
        for (String field : fields) {
            if (field != null && field.contains(normalizedQuery)) return true;
        }
        return false;
    }

    /** Safe line total calculation: max(0, base + extra) * max(0, qty). */
    public static long lineTotal(long basePrice, long extraPrice, int qty) {
        if (qty <= 0) return 0L;
        long unit = unitPrice(basePrice, extraPrice);
        if (unit == 0L) return 0L;
        if (unit > MAX_MONEY / qty) return MAX_MONEY;
        return unit * qty;
    }

    /** Computes effective unit price clamped at >= 0. */
    public static long unitPrice(long basePrice, long extraPrice) {
        long sum = basePrice + extraPrice;
        return sum < 0 ? 0L : Math.min(sum, MAX_MONEY);
    }

    /** Clamps discount amount strictly within [0, max(0, subtotal)]. */
    public static long clampDiscount(long subtotal, long rawDiscount) {
        long safeSubtotal = Math.max(0L, subtotal);
        if (rawDiscount <= 0L) return 0L;
        return Math.min(rawDiscount, safeSubtotal);
    }

    /** Net payable total after applying clamped discount. */
    public static long netTotal(long subtotal, long rawDiscount) {
        long safeSubtotal = Math.max(0L, subtotal);
        return safeSubtotal - clampDiscount(safeSubtotal, rawDiscount);
    }

    /** Returns received - netTotal (> 0 means change to return, < 0 means short). */
    public static long receivedDifference(long netTotal, long actualReceived) {
        return actualReceived - Math.max(0L, netTotal);
    }

    /** Parses digits from a VND text input string. Empty or invalid text yields 0. */
    public static long parseMoneyInput(String raw) {
        if (raw == null) return 0L;
        StringBuilder digits = new StringBuilder();
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (ch >= '0' && ch <= '9') {
                digits.append(ch);
            }
        }
        if (digits.length() == 0) return 0L;
        try {
            long value = Long.parseLong(digits.toString());
            return Math.min(value, MAX_MONEY);
        } catch (NumberFormatException e) {
            return MAX_MONEY;
        }
    }

    /** Validates that a Cloud endpoint URL uses HTTPS with a non-empty host and no query/fragment. */
    public static boolean isValidCloudUrl(String url) {
        if (url == null) return false;
        String trimmed = url.trim();
        if (!trimmed.startsWith("https://")) return false;
        try {
            URL parsed = new URL(trimmed);
            String host = parsed.getHost();
            return "https".equalsIgnoreCase(parsed.getProtocol())
                    && host != null && !host.isEmpty()
                    && parsed.getQuery() == null && parsed.getRef() == null;
        } catch (Exception e) {
            return false;
        }
    }

    /** Trims whitespace and trailing slashes from a Cloud URL. */
    public static String normalizeCloudUrl(String url) {
        if (url == null) return "";
        String normalized = url.trim();
        while (normalized.endsWith("/")) {
            normalized = normalized.substring(0, normalized.length() - 1);
        }
        return normalized;
    }

    /** Validates a store/node identifier matching OC11 pairing conventions. */
    public static boolean isValidStoreId(String storeId) {
        return storeId != null && STORE_ID_PATTERN.matcher(storeId.trim()).matches();
    }

    /** Extracts HH:mm from ISO or "YYYY-MM-DD HH:MM:SS" timestamps. */
    public static String formatTimeShort(String timestamp) {
        if (timestamp == null) return "";
        String trimmed = timestamp.trim();
        if (trimmed.isEmpty()) return "";
        int sep = trimmed.indexOf('T');
        if (sep < 0) sep = trimmed.indexOf(' ');
        if (sep >= 0 && sep + 6 <= trimmed.length()) {
            return trimmed.substring(sep + 1, sep + 6);
        }
        if (trimmed.length() >= 5 && trimmed.charAt(2) == ':') {
            return trimmed.substring(0, 5);
        }
        return trimmed;
    }
}
