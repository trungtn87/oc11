package com.oc11.purchase;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.SystemClock;
import java.io.IOException;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

@SuppressWarnings("deprecation")
final class PcDiscovery implements NsdManager.DiscoveryListener {
    private final NsdManager nsd;
    private final ApiClient api;
    private final Context context;
    private final LinkedBlockingQueue<String> candidates = new LinkedBlockingQueue<>();
    private volatile boolean stopped;
    private boolean mismatch;

    static final class UnverifiedPc extends IOException {
        UnverifiedPc() {
            super("Không xác minh được PC ở địa chỉ cũ. Kiểm tra IP trên PC rồi chọn Nhập IP máy tính.");
        }
    }

    PcDiscovery(Context ctx, ApiClient api) {
        this.api = api;
        context = ctx.getApplicationContext();
        nsd = (NsdManager) ctx.getSystemService(Context.NSD_SERVICE);
    }

    // An address hint is never proof of identity. Every candidate must pass pinned HTTPS.
    static String addressHint(String name, String pc) {
        String prefix = "OC11-" + pc + "-";
        if (!name.startsWith(prefix)) return null;
        String ip = name.substring(prefix.length()).replace('-', '.');
        return ApiClient.local(ip) ? ip : null;
    }

    void find(String previous) throws Exception {
        if (ApiClient.local(previous)) candidates.offer(previous);
        long deadline = SystemClock.elapsedRealtime() + 6500;
        Set<String> tried = new HashSet<>();
        WifiManager.MulticastLock lock = null;
        try {
            try {
                WifiManager wifi = (WifiManager) context.getSystemService(Context.WIFI_SERVICE);
                if (wifi != null) {
                    lock = wifi.createMulticastLock("oc11:discovery");
                    lock.acquire();
                }
            } catch (RuntimeException ignored) { lock = null; }
            try { nsd.discoverServices("_oc11._tcp.", NsdManager.PROTOCOL_DNS_SD, this); }
            catch (RuntimeException ignored) {}
            while (SystemClock.elapsedRealtime() < deadline) {
                String ip = candidates.poll(deadline - SystemClock.elapsedRealtime(), TimeUnit.MILLISECONDS);
                if (ip == null) break;
                if (!tried.add(ip)) continue;
                api.ip = ip;
                try {
                    if (api.pc.equals(api.call("identity", null, null).getString("pc"))) return;
                } catch (javax.net.ssl.SSLException e) { mismatch = true; }
                catch (IOException ignored) {}
            }
            if (mismatch) throw new UnverifiedPc();
            throw new IOException("Không tìm thấy máy");
        } finally {
            stopped = true;
            if (lock != null) try { lock.release(); } catch (RuntimeException ignored) {}
            try { nsd.stopServiceDiscovery(this); } catch (RuntimeException ignored) {}
        }
    }

    public void onServiceFound(NsdServiceInfo service) {
        if (stopped || !service.getServiceName().startsWith("OC11-" + api.pc)) return;
        // A stale service can occupy Android's single resolve slot after an IP change.
        String hint = addressHint(service.getServiceName(), api.pc);
        if (hint != null) {
            candidates.offer(hint);
            return;
        }
        try {
            nsd.resolveService(service, new NsdManager.ResolveListener() {
                public void onServiceResolved(NsdServiceInfo info) {
                    if (stopped || info.getPort() != 8443) return;
                    if (Build.VERSION.SDK_INT >= 34) {
                        for (InetAddress host : info.getHostAddresses()) offer(host.getHostAddress());
                    } else if (info.getHost() != null) offer(info.getHost().getHostAddress());
                    byte[] ips = info.getAttributes().get("ipv4");
                    if (ips != null) {
                        for (String ip : new String(ips, StandardCharsets.US_ASCII).split(",")) offer(ip);
                    }
                }
                public void onResolveFailed(NsdServiceInfo info, int error) {}
            });
        } catch (RuntimeException ignored) {}
    }
    private void offer(String ip) {
        if (ApiClient.local(ip)) candidates.offer(ip);
    }

    public void onDiscoveryStarted(String type) {
        if (stopped) try { nsd.stopServiceDiscovery(this); } catch (RuntimeException ignored) {}
    }
    public void onServiceLost(NsdServiceInfo info) {}
    public void onDiscoveryStopped(String type) {}
    public void onStartDiscoveryFailed(String type, int error) {}
    public void onStopDiscoveryFailed(String type, int error) {}
}
