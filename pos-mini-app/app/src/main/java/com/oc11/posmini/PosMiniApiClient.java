package com.oc11.posmini;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;

import javax.net.ssl.HttpsURLConnection;

/** HTTPS-only client for the OC11 Cloudflare Worker D1 API. */
final class PosMiniApiClient {
    static final String DEFAULT_CLOUD_URL = "https://oc11-sync-api.trungtn87.workers.dev";
    private static final int MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
    private static final SecureRandom RANDOM = new SecureRandom();

    static final class ApiProblem extends Exception {
        final int status;
        final String code;

        ApiProblem(int status, String code, String message) {
            super(message);
            this.status = status;
            this.code = code == null ? "" : code;
        }
    }

    final String cloudUrl;
    final String token;

    PosMiniApiClient(String cloudUrl, String token) throws Exception {
        String normalized = OrderMath.normalizeCloudUrl(cloudUrl);
        if (!OrderMath.isValidCloudUrl(normalized)) {
            throw new Exception("Địa chỉ Cloud phải dùng HTTPS.");
        }
        this.cloudUrl = normalized;
        this.token = token == null ? "" : token.trim();
    }

    static String randomHex(int byteCount) {
        byte[] bytes = new byte[byteCount];
        RANDOM.nextBytes(bytes);
        return PosMiniModels.toHex(bytes);
    }

    JSONObject pair(String ticket, String deviceToken, String model) throws Exception {
        JSONObject body = new JSONObject()
                .put("ticket", ticket)
                .put("token", deviceToken)
                .put("model", model == null || model.trim().isEmpty() ? "Android POS Mini" : model.trim());
        return request("POST", "/api/sync/pair", body, false, 8000, 12000);
    }

    JSONObject bootstrap() throws Exception {
        return request("GET", "/api/pos-mini/bootstrap", null, true, 10000, 20000);
    }

    JSONObject saveOrder(JSONObject payload) throws Exception {
        return request("POST", "/api/pos-mini/orders/save", payload, true, 10000, 20000);
    }

    JSONObject payOrder(JSONObject payload) throws Exception {
        return request("POST", "/api/pos-mini/orders/pay", payload, true, 10000, 25000);
    }

    JSONObject voidOrder(JSONObject payload) throws Exception {
        return request("POST", "/api/pos-mini/orders/void", payload, true, 10000, 20000);
    }

    private JSONObject request(
            String method,
            String path,
            JSONObject body,
            boolean withAuth,
            int connectTimeoutMs,
            int readTimeoutMs) throws Exception {
        if (withAuth && token.length() < 32) {
            throw new ApiProblem(401, "NO_TOKEN", "Chưa có token thiết bị. Hãy quét mã QR để ghép nối.");
        }
        String runId = randomHex(8);
        URL url = new URL(cloudUrl + path);
        HttpsURLConnection conn = (HttpsURLConnection) url.openConnection();
        conn.setRequestMethod(method);
        conn.setInstanceFollowRedirects(false);
        conn.setUseCaches(false);
        conn.setConnectTimeout(connectTimeoutMs);
        conn.setReadTimeout(readTimeoutMs);
        conn.setRequestProperty("User-Agent", "OC11-POSMini/1.0");
        conn.setRequestProperty("X-OC11-Run", runId);
        conn.setRequestProperty("Accept", "application/json");
        conn.setRequestProperty("Accept-Encoding", "identity");
        if (withAuth) {
            conn.setRequestProperty("Authorization", "Bearer " + token);
        }

        try {
            if (body != null) {
                byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(payload.length);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(payload);
                }
            }

            int status = conn.getResponseCode();
            InputStream stream = (status >= 200 && status < 300) ? conn.getInputStream() : conn.getErrorStream();
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            if (stream != null) {
                try (InputStream in = stream) {
                    byte[] chunk = new byte[8192];
                    int read;
                    while ((read = in.read(chunk)) > 0) {
                        if (read > MAX_RESPONSE_BYTES - buffer.size()) {
                            throw new IOException("Phản hồi từ Cloud vượt giới hạn 8 MiB.");
                        }
                        buffer.write(chunk, 0, read);
                    }
                }
            }
            String text = new String(buffer.toByteArray(), StandardCharsets.UTF_8);

            if (status < 200 || status >= 300) {
                throw parseError(status, text);
            }
            if (text.trim().isEmpty()) {
                return new JSONObject();
            }
            return new JSONObject(text);
        } finally {
            conn.disconnect();
        }
    }

    private static ApiProblem parseError(int status, String text) {
        String code = "";
        String message = defaultMessageForStatus(status);
        try {
            JSONObject obj = new JSONObject(text);
            Object detail = obj.opt("detail");
            if (detail instanceof String) {
                String d = ((String) detail).trim();
                if (!d.isEmpty()) message = d;
            } else if (detail instanceof JSONObject) {
                JSONObject d = (JSONObject) detail;
                code = d.optString("code", "");
                String m = d.optString("message", "").trim();
                if (!m.isEmpty()) message = m;
            } else if (obj.has("error") && !obj.isNull("error")) {
                String err = obj.optString("error", "").trim();
                if (!err.isEmpty()) message = err;
            } else if (obj.has("message") && !obj.isNull("message")) {
                String msg = obj.optString("message", "").trim();
                if (!msg.isEmpty()) message = msg;
            }
        } catch (Exception ignored) {}
        return new ApiProblem(status, code, message);
    }

    private static String defaultMessageForStatus(int status) {
        if (status == 401) return "Thiết bị chưa được cấp quyền hoặc token đã hết hạn. Hãy ghép nối lại.";
        if (status == 403) return "Thiết bị không có quyền thực hiện thao tác này.";
        if (status == 404) return "Không tìm thấy dữ liệu hoặc đường dẫn API trên Cloud.";
        if (status == 409) return "Dữ liệu đã thay đổi trên máy khác. Hãy tải lại và thử lại.";
        if (status == 410) return "Mã QR ghép nối đã hết hạn. Hãy tạo mã mới.";
        if (status == 422) return "Dữ liệu gửi lên chưa hợp lệ.";
        if (status >= 500) return "Máy chủ Cloud đang bận (HTTP " + status + "). Vui lòng thử lại.";
        return "Lỗi kết nối Cloud (HTTP " + status + ").";
    }
}
