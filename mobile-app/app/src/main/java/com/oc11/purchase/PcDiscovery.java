package com.oc11.purchase;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.SystemClock;
import java.io.IOException;
import java.util.ArrayDeque;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

@SuppressWarnings("deprecation")
final class PcDiscovery implements NsdManager.DiscoveryListener {
    private final NsdManager nsd;
    private final ApiClient api;
    private final LinkedBlockingQueue<String> candidates = new LinkedBlockingQueue<>();
    // Keep the in-flight service at the head until its success or failure callback.
    private final ArrayDeque<NsdServiceInfo> resolutions = new ArrayDeque<>();
    private volatile boolean stopped;
    private boolean mismatch;

    PcDiscovery(Context ctx, ApiClient api) {
        this.api = api;
        nsd = (NsdManager) ctx.getSystemService(Context.NSD_SERVICE);
    }

    void find(String previous) throws Exception {
        if (ApiClient.local(previous)) candidates.offer(previous);
        long deadline = SystemClock.elapsedRealtime() + 6500;
        Set<String> tried = new HashSet<>();
        try {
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
            if (mismatch) throw new Exception("Khóa PC không khớp. Kiểm tra máy thu ngân và quét lại mã PC.");
            throw new IOException("Không tìm thấy máy");
        } finally {
            stopped = true;
            try { nsd.stopServiceDiscovery(this); } catch (RuntimeException ignored) {}
        }
    }

    public synchronized void onServiceFound(NsdServiceInfo service) {
        if (stopped || !service.getServiceName().startsWith("OC11-" + api.pc)) return;
        resolutions.add(service);
        if (resolutions.size() == 1) resolveNext();
    }

    private synchronized void resolved(NsdServiceInfo info) {
        resolutions.remove();
        if (stopped) return;
        if (info != null && info.getPort() == 8443 && info.getHost() != null) {
            String ip = info.getHost().getHostAddress();
            if (ApiClient.local(ip)) candidates.offer(ip);
        }
        resolveNext();
    }

    private void resolveNext() {
        while (!stopped && !resolutions.isEmpty()) {
            try {
                nsd.resolveService(resolutions.element(), new NsdManager.ResolveListener() {
                    public void onServiceResolved(NsdServiceInfo info) { resolved(info); }
                    public void onResolveFailed(NsdServiceInfo info, int error) { resolved(null); }
                });
                return;
            } catch (RuntimeException ignored) {
                resolutions.remove();
            }
        }
    }

    public void onDiscoveryStarted(String type) {
        if (stopped) try { nsd.stopServiceDiscovery(this); } catch (RuntimeException ignored) {}
    }
    public void onServiceLost(NsdServiceInfo info) {}
    public void onDiscoveryStopped(String type) {}
    public void onStartDiscoveryFailed(String type, int error) {}
    public void onStopDiscoveryFailed(String type, int error) {}
}
