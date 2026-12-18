import { defineConfig } from "vite";
import type { Plugin } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mediaDirectory } from "./media-pack.mjs";
import react from "@vitejs/plugin-react";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const repoRootDir = path.resolve(rootDir, "../..");
const fontLicensePath = path.resolve(
  rootDir,
  "src-tauri/resources/licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt",
);
const mediaAttributionFiles = [
  "ASSET_LICENSES.md",
  "THIRD_PARTY_NOTICES.md",
  "TRADEMARKS.md",
  "LICENSES/CC-BY-4.0.txt",
  "LICENSES/CODING-LIGHTS-BRAND-ASSETS.md",
].map((fileName) => ({ fileName, sourcePath: path.join(repoRootDir, fileName) }));

function demoStaticEntryPlugin(hasMedia: boolean): Plugin {
  return {
    name: "coding-lights-demo-entry",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === "/" || req.url === "/index.html") {
          req.url = "/demo.html";
        }
        next();
      });
    },
    generateBundle() {
      if (fs.existsSync(fontLicensePath)) {
        this.emitFile({
          type: "asset",
          fileName: "BUNDLED-FONTS-OFL-1.1.txt",
          source: fs.readFileSync(fontLicensePath, "utf8"),
        });
      }
      if (hasMedia) {
        for (const { fileName, sourcePath } of mediaAttributionFiles) {
          if (fs.existsSync(sourcePath)) {
            this.emitFile({
              type: "asset",
              fileName,
              source: fs.readFileSync(sourcePath, "utf8"),
            });
          }
        }
      }
    },
    writeBundle(options) {
      const outDir = options.dir ?? path.resolve(rootDir, "dist-demo");
      const demoHtml = path.join(outDir, "demo.html");
      const indexHtml = path.join(outDir, "index.html");
      if (fs.existsSync(demoHtml)) {
        fs.renameSync(demoHtml, indexHtml);
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const isDemo = mode === "demo";
  const media = mediaDirectory();
  return {
    base: "./",
    publicDir: media,
    define: {
      __CODING_LIGHTS_MEDIA__: JSON.stringify(Boolean(media)),
      __CODING_LIGHT_DAEMON_PORT__: JSON.stringify(
        mode === "coding-lights-official" ? "8765" : "",
      ),
    },
    plugins: isDemo ? [react(), demoStaticEntryPlugin(Boolean(media))] : [react()],
    server: {
      port: isDemo ? 5181 : 5180,
      strictPort: true,
    },
    ...(isDemo
      ? {
          build: {
            outDir: "dist-demo",
            rollupOptions: {
              input: path.resolve(rootDir, "demo.html"),
            },
          },
        }
      : {}),
  };
});
