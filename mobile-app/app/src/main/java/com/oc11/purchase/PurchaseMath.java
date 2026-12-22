package com.oc11.purchase;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.regex.Pattern;

final class PurchaseMath {
    private static final Pattern PRICE = Pattern.compile("[0-9]+|[0-9]{1,3}([., ])[0-9]{3}(?:\\1[0-9]{3})*");

    private PurchaseMath() {}

    static long lineTotal(double quantity, long price) {
        return BigDecimal.valueOf(quantity).multiply(BigDecimal.valueOf(price))
                .setScale(0, RoundingMode.HALF_UP).longValueExact();
    }

    static long parsePrice(String input) {
        String value = input == null ? "" : input.trim();
        if (!PRICE.matcher(value).matches())
            throw new IllegalArgumentException("Đơn giá phải là số nguyên không âm, ví dụ 15000 hoặc 15.000.");
        try {
            return Long.parseLong(value.replace(".", "").replace(",", "").replace(" ", ""));
        } catch (NumberFormatException ex) {
            throw new IllegalArgumentException("Đơn giá quá lớn.");
        }
    }
}
