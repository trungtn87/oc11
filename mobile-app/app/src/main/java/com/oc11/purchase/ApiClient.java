package com.oc11.purchase;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/** The QR key, never DNS or the remembered IPv4 address, identifies the PC. */
final class ApiClient {
    private static final int MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

    static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder();
        for (byte b : bytes) result.append(Integer.toHexString(256 + (b & 255)).substring(1));
        return result.toString();
    }

    static String hash(byte[] bytes) throws Exception {
        return hex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    static boolean local(String ip) {
        try {
            return ip.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}") && InetAddress.getByName(ip).isSiteLocalAddress();
        } catch (Exception e) { return false; }
    }

    static final class Problem extends Exception {
        final int status;
        final String reason, code, conflictItems;
        Problem(int status, String reason, String message, String code) {
            this(status, reason, message, code, null);
        }
        Problem(int status, String reason, String message, String code, String conflictItems) {
            super(message);
            this.status = status;
            this.reason = reason;
            this.code = code;
            this.conflictItems = conflictItems;
        }
    }

    final String pin, pc, token, run, cloudUrl;
    final SSLContext tls;
    String ip;
    int status;
    String tag;

    static boolean isValidCloudUrl(String url) {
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

    static ApiClient forCloud(String cloudUrl, String storeId, String token, String run) throws Exception {
        if (!isValidCloudUrl(cloudUrl)) throw new Exception("Địa chỉ Cloud phải dùng HTTPS.");
        if (storeId == null || !storeId.matches("[a-zA-Z0-9]{8,64}"))
            throw new Exception("Mã cửa hàng không hợp lệ.");
        String normalized = cloudUrl.trim();
        while (normalized.endsWith("/")) normalized = normalized.substring(0, normalized.length() - 1);
        return new ApiClient(normalized, storeId, token, run, true);
    }

    private ApiClient(String cloudUrl, String storeId, String token, String run, boolean cloudMode) {
        this.cloudUrl = cloudMode ? cloudUrl : null;
        this.pin = storeId;
        this.pc = storeId.length() >= 24 ? storeId.substring(0, 24) : storeId;
        this.token = token;
        this.run = run;
        this.tls = null;
    }

    ApiClient(String pin, String token, String run) throws Exception {
        if (!pin.matches("[a-f0-9]{64}")) throw new Exception("Cần quét lại mã PC.");
        this.cloudUrl = null;
        this.pin = pin;
        this.pc = pin.substring(0, 24);
        this.token = token;
        this.run = run;
        tls = SSLContext.getInstance("TLS");
        tls.init(null, new TrustManager[]{new X509TrustManager() {
            public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException {
                throw new CertificateException();
            }
            public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException {
                try {
                    chain[0].checkValidity();
                    if (pin.equals(hash(chain[0].getPublicKey().getEncoded()))) return;
                } catch (Exception e) { throw new CertificateException(e); }
                throw new CertificateException("Khóa PC không khớp");
            }
        }}, null);
    }

    boolean isCloud() {
        return cloudUrl != null;
    }

    JSONObject call(String path, JSONObject body, String etag) throws Exception {
        status = 0;
        boolean probe = path.equals("identity") || path.equals("pair");
        HttpsURLConnection c;
        if (isCloud()) {
            c = (HttpsURLConnection) new URL(cloudUrl + "/api/sync/" + path)
                    .openConnection();
            c.setConnectTimeout(probe ? 6000 : 10000);
            c.setReadTimeout(probe ? 8000 : 25000);
        } else {
            if (!local(ip)) throw new IOException("IPv4");
            c = (HttpsURLConnection) new URL("https://" + ip + ":8443/api/sync/" + path)
                    .openConnection(Proxy.NO_PROXY);
            c.setSSLSocketFactory(tls.getSocketFactory());
            // SPKI is enforced in the TLS handshake, before any headers or body are transmitted.
            c.setHostnameVerifier((host, session) -> host.equals(ip));
            c.setConnectTimeout(probe ? 1800 : 4000);
            c.setReadTimeout(probe ? 2400 : 15000);
        }
        c.setInstanceFollowRedirects(false);
        c.setUseCaches(false);
        c.setRequestProperty("User-Agent", "OC11-Android/1.0");
        c.setRequestProperty("X-OC11-Run", run);
        c.setRequestProperty("Accept-Encoding", "identity");
        if (!path.equals("pair")) c.setRequestProperty("Authorization", "Bearer " + token);
        if (etag != null) c.setRequestProperty("If-None-Match", etag);
        try {
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(bytes.length);
                c.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = c.getOutputStream()) { out.write(bytes); }
            }
            status = c.getResponseCode();
            tag = c.getHeaderField("ETag");
            if (status == 304 && etag != null && etag.equals(tag)) return null;
            if (status >= 500 || status < 0) throw new IOException("HTTP " + status);
            ByteArrayOutputStream data = new ByteArrayOutputStream();
            try (InputStream in = status == 200 ? c.getInputStream() : c.getErrorStream()) {
                byte[] buf = new byte[8192];
                int n;
                while (in != null && (n = in.read(buf)) > 0) {
                    if (n > MAX_RESPONSE_BYTES - data.size())
                        throw new Exception("Phản hồi từ PC vượt quá 16 MiB.");
                    data.write(buf, 0, n);
                }
            }
            byte[] bytes = data.toByteArray();
            String text = new String(bytes, StandardCharsets.UTF_8);
            if (status != 200) {
                String message = status == 401 ? "Hãy ghép lại điện thoại trên PC." : "HTTP " + status;
                String reason = "", code = "", conflictItems = null;
                try {
                    Object detail = new JSONObject(text).opt("detail");
                    if (detail instanceof String) message = (String) detail;
                    if (detail instanceof JSONObject) {
                        JSONObject d = (JSONObject) detail;
                        reason = d.optString("code");
                        code = d.isNull("server_code") ? "" : d.optString("server_code", "");
                        message = d.optString("message", message);
                        JSONArray rows = d.optJSONArray("items");
                        if (rows != null) {
                            conflictItems = rows.toString();
                            StringBuilder details = new StringBuilder(message);
                            for (int i = 0; i < rows.length(); i++) {
                                String name = rows.getJSONObject(i).optString("item_name", "");
                                if (!name.isEmpty()) details.append("\n• ").append(name);
                            }
                            message = details.toString();
                        }
                    }
                } catch (Exception ignored) {}
                throw new Problem(status, reason, message, code, conflictItems);
            }
            if (!path.equals("pair") && !pc.equals(c.getHeaderField("X-OC11-PC")))
                throw new IOException("PC");
            if (path.equals("snapshot") && !("\"" + hash(bytes) + "\"").equals(tag))
                throw new IOException("ETag");
            return new JSONObject(text);
        } finally { c.disconnect(); }
    }
}
