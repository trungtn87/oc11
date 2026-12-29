import { mkdirSync, copyFileSync, cpSync, existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const webDir = resolve(root, "web");
const distDir = resolve(webDir, "dist");
const assetsDir = resolve(distDir, "assets");

if (existsSync(distDir)) {
  rmSync(distDir, { recursive: true, force: true });
}
mkdirSync(assetsDir, { recursive: true });

copyFileSync(resolve(webDir, "index.html"), resolve(distDir, "index.html"));
copyFileSync(resolve(webDir, "src/styles.css"), resolve(assetsDir, "app.css"));
if (existsSync(resolve(webDir, "public"))) {
  cpSync(resolve(webDir, "public"), distDir, { recursive: true });
}

await build({
  entryPoints: [resolve(webDir, "src/main.ts")],
  bundle: true,
  minify: true,
  format: "esm",
  platform: "browser",
  target: ["es2020"],
  outfile: resolve(assetsDir, "app.js"),
  legalComments: "none",
});

console.log("Built Manager Web SPA into web/dist/");
