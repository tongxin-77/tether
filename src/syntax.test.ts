import { describe, expect, it } from "vitest";
import type { CodeLang } from "./preview-utils";
import { highlightLines, loadLanguage } from "./syntax";

// 每种语言一段样例与其中应被高亮（带类名）的词：验证语言包能在编辑器之外解析、highlightTree 产出区间
const SAMPLES: [CodeLang, string, string][] = [
  ["javascript", "const a = 1; // c", "const"],
  ["jsx", "const x = <div className='a'/>;", "div"],
  ["typescript", "interface A { b: string }", "interface"],
  ["tsx", "type P = {}; const x = <P />;", "type"],
  ["rust", "fn main() { let x = 1; }", "fn"],
  ["go", "package main\nfunc f() {}", "func"],
  ["python", "def f():\n    return None", "def"],
  ["java", "public class A {}", "public"],
  ["cpp", "#include <x>\nint main() { return 0; }", "return"],
  ["csharp", "public class A { void F() {} }", "class"],
  ["html", "<div id=\"a\"><script>let x = 1;</script></div>", "let"],
  ["vue", "<template><p>{{ msg }}</p></template>\n<script setup>const a = 1;</script>", "const"],
  ["css", "a { color: red; }", "color"],
  ["scss", "$c: red;\na { color: $c; }", "color"],
  ["sass", "a\n  color: red", "color"],
  ["sql", "SELECT a FROM t WHERE b = 1", "SELECT"],
  ["xml", "<a b=\"c\">text</a>", "a"],
];

describe("highlightLines", () => {
  for (const [lang, code, word] of SAMPLES) {
    it(lang, async () => {
      const { language } = await loadLanguage(lang);
      const per = highlightLines(code, language);
      expect(per).toHaveLength(code.split("\n").length);
      const lines = code.split("\n");
      const hit = per.some((spans, i) => spans.some((s) => lines[i].slice(s.from, s.to) === word && s.cls));
      expect(hit, `${lang}: ${JSON.stringify(per)}`).toBe(true);
    });
  }
});
