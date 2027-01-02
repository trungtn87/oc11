// Cloudflare Worker của OC11: đồng bộ POS/Android và web quản lý từ xa (Workers Free + D1).
// Mỗi lần triển khai, cấu hình trên Cloudflare được thay bằng nội dung file này.
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "oc11-sync-api",
    compatibilityDate: "2026-12-29",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      STORE_NAME: bindings.text("Quán Ốc 11"),
      DB: bindings.d1({
        name: "oc11-pos",
        id: "a9e8a3a5-4876-4e0e-940c-0459a1ea7a1c",
      }),
      ASSETS: bindings.assets(),
      // Giá trị chỉ nằm trên Cloudflare; khai báo ở đây để lần triển khai nào cũng giữ lại.
      BOOTSTRAP_ADMIN_SECRET: bindings.secret(),
    },
  },
});
