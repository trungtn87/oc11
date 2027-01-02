import { defineWranglerConfig } from "wrangler/experimental-config";

// `cf` dùng wrangler để đóng gói Worker; web quản lý được dựng trước bằng `npm run build:web`.
export default defineWranglerConfig({
  assetsDirectory: "./web/dist",
});
