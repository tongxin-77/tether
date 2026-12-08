import { defineConfig } from "vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  // vitest：单测默认按简体中文（源语言）断言界面文字
  test: { setupFiles: ["src/test-setup.ts"] },

  // dev：编辑器与语言包都是按需 import，首次打开文件时才被发现会触发依赖重新打包并整页重载
  // （或出现两份 @codemirror/state），导致这次打开失败；启动时预先打包。只影响 dev，不影响 build
  optimizeDeps: {
    // 依赖扫描只从入口出发：默认会遍历仓库内所有 html（含体积巨大的 Rust 产物目录 target/），dev 启动后十几分钟请求都被挂起
    entries: ["index.html"],
    include: [
      "@codemirror/commands", "@codemirror/language", "@codemirror/lint", "@codemirror/search",
      "@codemirror/state", "@codemirror/view", "@lezer/highlight",
      "@codemirror/lang-cpp", "@codemirror/lang-css", "@codemirror/lang-go", "@codemirror/lang-html",
      "@codemirror/lang-java", "@codemirror/lang-javascript", "@codemirror/lang-json", "@codemirror/lang-markdown",
      "@codemirror/lang-python", "@codemirror/lang-rust", "@codemirror/lang-sass", "@codemirror/lang-sql",
      "@codemirror/lang-xml", "@codemirror/lang-yaml",
      "@codemirror/legacy-modes/mode/clike", "@codemirror/legacy-modes/mode/properties",
      "@codemirror/legacy-modes/mode/toml", "@codemirror/legacy-modes/mode/shell",
    ],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**", "**/target/**"],
    },
  },
}));
