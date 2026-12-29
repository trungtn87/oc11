// Cloudflare Worker configuration for OC11 POS & Android Cloud Sync (Plan B: Workers Free + D1)
export default {
  name: "oc11-sync-api",
  main: "src/index.ts",
  compatibilityDate: "2026-12-29",
  observability: {
    enabled: true,
    traces: {
      enabled: true,
    },
  },
  d1Databases: {
    DB: {
      databaseName: "oc11-pos",
      databaseId: "a9e8a3a5-4876-4e0e-940c-0459a1ea7a1c",
    },
  },
  vars: {
    STORE_NAME: "Quán Ốc 11",
  },
};
