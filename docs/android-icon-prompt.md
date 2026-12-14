# Prompt tạo icon Ốc 11

Chế độ: công cụ **imagegen tích hợp**, tạo mới, `transparent_background: true`.
Ảnh được dùng nguyên bản trong resource Android, không vẽ lại hoặc chỉnh sửa pixel.

Asset: `mobile-app/app/src/main/res/drawable-nodpi/ic_launcher_mark.png`.

## Prompt chính xác

```text
Use case: logo-brand. Create ONE finished, original Android app icon foreground mark for the Vietnamese app 'Ốc 11', an offline stocktaking and purchasing app for a seafood restaurant. The app has a calm, modern forest-green interface. Subject: a beautifully simplified snail / spiral sea-shell emblem with a low rounded body and two short upright rounded antenna strokes, subtly echoing the two strokes of 11. Keep it professional, warm, geometric and immediately readable at small launcher-icon sizes; no cartoon eyes or face. Style: flat vector-like logo, confident thick smooth shapes, clean optical spacing, a clear open spiral in the shell, rounded ends, no tiny details. Palette: a single deep forest green #126B50; all cutouts and spaces are truly transparent. Composition: one centered emblem on a square 1024x1024 transparent canvas, approximately 76% of the canvas width and at most 64% of its height, balanced with generous clear space around it. Intended app background will be pale mint #E7F3EC, but DO NOT draw the background or any enclosing tile. No words, letters, captions, watermark, border, shadow, gradients, photorealism, mockup, grids, alternate versions or extra objects. Deliver a polished single green logo mark with genuine alpha transparency, suitable as the Android adaptive icon foreground.
```

## Tích hợp

- Foreground PNG: RGBA, kích thước thực tế 1254 × 1254 px.
- Nền launcher: `@color/oc_green_soft` (`#E7F3EC`).
- Foreground adaptive dùng inset 20% mỗi cạnh.
- Manifest trỏ `android:icon` và `android:roundIcon` tới mipmap.
- Cấu hình gồm legacy, adaptive và themed / monochrome.
