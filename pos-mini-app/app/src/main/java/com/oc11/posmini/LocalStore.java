package com.oc11.posmini;

import android.content.Context;
import android.content.SharedPreferences;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/** Credentials stored in SharedPreferences + instant JSON bootstrap cache file. */
final class LocalStore {
    static final String PREFS_NAME = "oc11_posmini_prefs";
    private static final String KEY_CLOUD_URL = "cloud_url";
    private static final String KEY_STORE_ID = "store_id";
    private static final String KEY_STORE_NAME = "store_name";
    private static final String KEY_DEVICE_TOKEN = "device_token";
    private static final String KEY_PAIRED_AT = "paired_at";
    private static final String KEY_CACHE_UPDATED_AT = "cache_updated_at";
    private static final String CACHE_FILE = "bootstrap_cache.json";

    private final SharedPreferences prefs;
    private final File cacheFile;

    LocalStore(Context context) {
        Context app = context.getApplicationContext();
        this.prefs = app.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        this.cacheFile = new File(app.getFilesDir(), CACHE_FILE);
    }

    boolean isPaired() {
        return OrderMath.isValidCloudUrl(getCloudUrl()) && getDeviceToken().length() >= 32;
    }

    String getCloudUrl() {
        return prefs.getString(KEY_CLOUD_URL, PosMiniApiClient.DEFAULT_CLOUD_URL);
    }

    String getStoreId() {
        return prefs.getString(KEY_STORE_ID, "");
    }

    String getStoreName() {
        String name = prefs.getString(KEY_STORE_NAME, "Quán Ốc 11");
        return (name == null || name.trim().isEmpty()) ? "Quán Ốc 11" : name.trim();
    }

    String getDeviceToken() {
        return prefs.getString(KEY_DEVICE_TOKEN, "");
    }

    String getPairedAt() {
        return prefs.getString(KEY_PAIRED_AT, "");
    }

    String getCacheUpdatedAt() {
        return prefs.getString(KEY_CACHE_UPDATED_AT, "");
    }

    String maskedToken() {
        String token = getDeviceToken();
        if (token.length() <= 10) return token.isEmpty() ? "—" : "••••";
        return token.substring(0, 6) + "••••" + token.substring(token.length() - 4);
    }

    boolean saveCredentials(String cloudUrl, String storeId, String storeName, String deviceToken, String pairedAt) {
        String normalized = OrderMath.normalizeCloudUrl(cloudUrl);
        return prefs.edit()
                .putString(KEY_CLOUD_URL, normalized)
                .putString(KEY_STORE_ID, storeId == null ? "" : storeId.trim())
                .putString(KEY_STORE_NAME, (storeName == null || storeName.trim().isEmpty()) ? "Quán Ốc 11" : storeName.trim())
                .putString(KEY_DEVICE_TOKEN, deviceToken == null ? "" : deviceToken.trim())
                .putString(KEY_PAIRED_AT, pairedAt == null ? "" : pairedAt)
                .commit();
    }

    void clearCredentials() {
        prefs.edit()
                .remove(KEY_STORE_ID)
                .remove(KEY_STORE_NAME)
                .remove(KEY_DEVICE_TOKEN)
                .remove(KEY_PAIRED_AT)
                .remove(KEY_CACHE_UPDATED_AT)
                .apply();
        if (cacheFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            cacheFile.delete();
        }
    }

    void saveBootstrapCache(String rawJson, String updatedAt) {
        if (rawJson == null || rawJson.isEmpty()) return;
        File temp = new File(cacheFile.getParentFile(), CACHE_FILE + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temp)) {
            out.write(rawJson.getBytes(StandardCharsets.UTF_8));
            out.flush();
        } catch (Exception ignored) {
            return;
        }
        if (!temp.renameTo(cacheFile)) {
            try (FileOutputStream out = new FileOutputStream(cacheFile)) {
                out.write(rawJson.getBytes(StandardCharsets.UTF_8));
                out.flush();
            } catch (Exception ignored) {
                return;
            } finally {
                //noinspection ResultOfMethodCallIgnored
                temp.delete();
            }
        }
        prefs.edit().putString(KEY_CACHE_UPDATED_AT, updatedAt == null ? "" : updatedAt).apply();
    }

    String loadBootstrapCache() {
        if (!cacheFile.exists() || !cacheFile.isFile()) return null;
        try (FileInputStream in = new FileInputStream(cacheFile);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception ignored) {
            return null;
        }
    }
}
