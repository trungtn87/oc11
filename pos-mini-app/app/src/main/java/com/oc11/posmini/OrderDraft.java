package com.oc11.posmini;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;

/** Ảnh chụp đơn đã lưu, để biết trên máy còn gì chưa gửi lên Cloud. Kèm vài phép tính thuần Java. */
final class OrderDraft {
    private final Map<String, Integer> savedQty;
    private final String savedNote;

    OrderDraft(List<PosMiniModels.OrderLine> saved, String note) {
        this.savedQty = quantities(saved);
        this.savedNote = clean(note);
    }

    private static String clean(String note) {
        return note == null ? "" : note.trim();
    }

    private static Map<String, Integer> quantities(List<PosMiniModels.OrderLine> lines) {
        Map<String, Integer> out = new HashMap<>();
        for (PosMiniModels.OrderLine line : lines) {
            Integer prev = out.get(line.cartKey());
            out.put(line.cartKey(), (prev == null ? 0 : prev) + line.quantity);
        }
        return out;
    }

    boolean isDirty(List<PosMiniModels.OrderLine> cart, String note) {
        return !savedNote.equals(clean(note)) || !savedQty.equals(quantities(cart));
    }

    /** Số phần mới thêm của dòng này so với bản đã lưu. */
    int addedQty(PosMiniModels.OrderLine line) {
        Integer saved = savedQty.get(line.cartKey());
        return Math.max(0, line.quantity - (saved == null ? 0 : saved));
    }

    int unsavedQty(List<PosMiniModels.OrderLine> cart) {
        int total = 0;
        for (Map.Entry<String, Integer> entry : quantities(cart).entrySet()) {
            Integer saved = savedQty.get(entry.getKey());
            total += Math.max(0, entry.getValue() - (saved == null ? 0 : saved));
        }
        return total;
    }

    /** Quỹ chỉ nhận tiền của đơn; tiền thừa đã trả lại khách. Khách đưa thiếu thì ghi đúng số đã đưa. */
    static long amountToRecord(long netTotal, long handedOver) {
        return Math.max(0L, Math.min(netTotal, handedOver));
    }

    /** Tối đa 3 mệnh giá khách hay đưa, lớn hơn số cần trả. */
    static long[] cashSuggestions(long net) {
        if (net <= 0) return new long[0];
        long[] units = {50_000L, 100_000L, 200_000L, 500_000L};
        long[] found = new long[units.length];
        int count = 0;
        for (long unit : units) {
            long value = (net + unit - 1) / unit * unit;
            if (value > net && (count == 0 || value > found[count - 1])) found[count++] = value;
        }
        long[] out = new long[Math.min(3, count)];
        System.arraycopy(found, 0, out, 0, out.length);
        return out;
    }

    /** "48 phút", "1 giờ 20 phút". Giờ không kèm "Z" là giờ Việt Nam. */
    static String elapsedLabel(String timestamp, long nowMillis) {
        if (timestamp == null || timestamp.length() < 16) return "";
        String value = timestamp.trim().replace('T', ' ');
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US);
        format.setTimeZone(TimeZone.getTimeZone(value.endsWith("Z") ? "UTC" : "Asia/Ho_Chi_Minh"));
        Date start;
        try {
            start = format.parse(value);
        } catch (java.text.ParseException e) {
            return "";
        }
        long minutes = Math.max(0L, (nowMillis - start.getTime()) / 60_000L);
        if (minutes < 60) return minutes + " phút";
        return (minutes / 60) + " giờ " + (minutes % 60) + " phút";
    }
}
