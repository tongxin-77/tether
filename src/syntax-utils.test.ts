import { describe, expect, it } from "vitest";
import { classifyDiff } from "./git-utils";
import { diffHunks, diffLineSpans, spansByLine } from "./syntax-utils";

describe("spansByLine", () => {
  it("按行切分区间，偏移改为相对行首", () => {
    const text = "let a\nfoo()";
    expect(spansByLine(text, [{ from: 0, to: 3, cls: "k" }, { from: 6, to: 9, cls: "f" }])).toEqual([
      [{ from: 0, to: 3, cls: "k" }],
      [{ from: 0, to: 3, cls: "f" }],
    ]);
  });
  it("跨行的区间（块注释）拆到各行，不含换行与行尾 \\r", () => {
    const text = "/* a\r\nb */ x";
    expect(spansByLine(text, [{ from: 0, to: 10, cls: "c" }])).toEqual([[{ from: 0, to: 4, cls: "c" }], [{ from: 0, to: 4, cls: "c" }]]);
  });
  it("空行与末尾换行", () => {
    expect(spansByLine("a\n\nb\n", [{ from: 3, to: 4, cls: "x" }])).toEqual([[], [], [{ from: 0, to: 1, cls: "x" }], []]);
  });
});

const DIFF = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,3 +1,3 @@",
  " const a = 1;",
  "-let b = 2;",
  "+var b = 3;",
  " end",
  "diff --git a/b.rs b/b.rs",
  "@@ -5,1 +5,2 @@",
  " fn x() {}",
  "+fn y() {}",
].join("\n");

describe("diffHunks", () => {
  it("每个 hunk 重建旧侧（上下文 + 删行）与新侧（上下文 + 增行），记下所属文件", () => {
    const { lines } = classifyDiff(DIFF, 100);
    const h = diffHunks(lines);
    expect(h).toHaveLength(2);
    expect(h[0].file).toBe(0);
    expect(h[0].old.lines).toEqual(["const a = 1;", "let b = 2;", "end"]);
    expect(h[0].new.lines).toEqual(["const a = 1;", "var b = 3;", "end"]);
    // 旧侧的上下文行不取（-1），由新侧给出
    expect(h[0].old.rows).toEqual([-1, 5, -1]);
    expect(h[0].new.rows).toEqual([4, 6, 7]);
    expect(h[1].file).toBe(1);
    expect(h[1].new.lines).toEqual(["fn x() {}", "fn y() {}"]);
  });
  it("没有 diff --git 头的单文件 diff 记为文件 0", () => {
    const { lines } = classifyDiff("@@ -1 +1 @@\n-a\n+b", 100);
    expect(diffHunks(lines).map((h) => h.file)).toEqual([0]);
  });
});

describe("diffLineSpans", () => {
  // 假解析器：每行第一个词标为 w
  const fake = (text: string) => text.split("\n").map((l) => (l ? [{ from: 0, to: l.indexOf(" ") < 0 ? l.length : l.indexOf(" "), cls: "w" }] : []));

  it("把各侧解析结果映射回 diff 行（删行取旧侧，增行与上下文取新侧）", () => {
    const { lines } = classifyDiff(DIFF, 100);
    const files: number[] = [];
    const m = diffLineSpans(lines, (text, file) => (files.push(file), fake(text)));
    expect(files).toEqual([0, 0, 1, 1]);
    expect(m.get(5)).toEqual([{ from: 0, to: 3, cls: "w" }]); // -let
    expect(m.get(6)).toEqual([{ from: 0, to: 3, cls: "w" }]); // +var
    expect(m.get(4)).toEqual([{ from: 0, to: 5, cls: "w" }]); //  const
    expect(m.has(3)).toBe(false); // hunk 头
    expect(m.has(0)).toBe(false); // 文件头
  });
  it("不支持的文件不高亮；超长 hunk 跳过", () => {
    const { lines } = classifyDiff(DIFF, 100);
    const m = diffLineSpans(lines, (text, file) => (file === 1 ? fake(text) : null));
    expect(m.has(5)).toBe(false);
    expect(m.has(11)).toBe(true);
    expect(diffLineSpans(lines, fake, 5).size).toBe(0);
  });
});
