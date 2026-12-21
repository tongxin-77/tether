import { describe, expect, it } from "vitest";
import { fileBadge, fileBadgeHtml } from "./file-icon";

describe("fileBadge", () => {
  it("按扩展名取字母与配色，大小写不敏感、可带路径", () => {
    expect(fileBadge("src/a.ts")).toEqual({ label: "TS", kind: "ts" });
    expect(fileBadge("C:\\x\\App.TSX")).toEqual({ label: "TX", kind: "ts" });
    expect(fileBadge("README.md")).toEqual({ label: "M", kind: "md" });
    expect(fileBadge("package.json")).toEqual({ label: "{}", kind: "json" });
    expect(fileBadge("lib.rs")).toEqual({ label: "RS", kind: "rs" });
    expect(fileBadge("App.vue")).toEqual({ label: "V", kind: "vue" });
  });
  it("固定文件名与 .env 系列", () => {
    expect(fileBadge("Dockerfile").kind).toBe("sh");
    expect(fileBadge(".env.local")).toEqual(fileBadge("a.env"));
  });
  it("不认识的扩展名用灰色块加首字母；没有扩展名用点", () => {
    expect(fileBadge("a.zig")).toEqual({ label: "Z", kind: "tx" });
    expect(fileBadge("LICENSE")).toEqual({ label: "·", kind: "tx" });
    expect(fileBadge(".bashrc")).toEqual({ label: "·", kind: "tx" });
  });
  it("HTML 转义字母", () => {
    expect(fileBadgeHtml("a.html")).toBe('<span class="fi fi-html">&#60;&#62;</span>');
    expect(fileBadgeHtml("x.&b")).toBe('<span class="fi fi-tx">&#38;</span>');
  });
});
