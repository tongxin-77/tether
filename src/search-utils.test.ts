import { describe, expect, it } from "vitest";
import { type FileMatches, createDoubleShift, insertSorted, joinRel, parseGoto, parseMask, relTo, revealOf, segments, selAt, selIndex, moveSel, searchRoot, isUnder, escapeRegex } from "./search-utils";

describe("parseGoto", () => {
  it("末尾 :行 与 :行:列 拆出来", () => {
    expect(parseGoto("preview.ts:120")).toEqual({ path: "preview.ts", line: 120, col: undefined });
    expect(parseGoto("src/a.ts:7:3")).toEqual({ path: "src/a.ts", line: 7, col: 3 });
  });
  it("Windows 盘符不当作行号", () => {
    expect(parseGoto("C:\\x\\a.ts:7")).toEqual({ path: "C:\\x\\a.ts", line: 7, col: undefined });
    expect(parseGoto("C:\\x\\a.ts")).toEqual({ path: "C:\\x\\a.ts" });
    expect(parseGoto("C:12")).toEqual({ path: "C:12" });
  });
  it("没有行号 / 输入中途的末尾冒号", () => {
    expect(parseGoto("  prevut ")).toEqual({ path: "prevut" });
    expect(parseGoto("a.ts:")).toEqual({ path: "a.ts" });
    expect(parseGoto("a.ts:x")).toEqual({ path: "a.ts:x" });
  });
});

describe("parseMask", () => {
  it("逗号 / 分号分隔，! 为排除，空项忽略", () => {
    expect(parseMask("*.ts, !*.test.ts")).toEqual({ include: ["*.ts"], exclude: ["*.test.ts"] });
    expect(parseMask("*.rs;; !*test* ,!")).toEqual({ include: ["*.rs"], exclude: ["*test*"] });
    expect(parseMask("")).toEqual({ include: [], exclude: [] });
  });
});

describe("insertSorted", () => {
  const fm = (path: string, ...lines: number[]): FileMatches => ({ path, matches: lines.map((line) => ({ line, col: 1, text: "", ranges: [] })) });
  it("按路径有序插入", () => {
    const g: FileMatches[] = [];
    for (const p of ["src/b.ts", "a.ts", "src/a.ts", "z/x.rs"]) insertSorted(g, fm(p, 1));
    expect(g.map((x) => x.path)).toEqual(["a.ts", "src/a.ts", "src/b.ts", "z/x.rs"]);
  });
  it("同一路径合并并按行排序", () => {
    const g = [fm("a.ts", 5)];
    expect(insertSorted(g, fm("a.ts", 2))).toBe(0);
    expect(g).toHaveLength(1);
    expect(g[0].matches.map((m) => m.line)).toEqual([2, 5]);
  });
});

describe("segments", () => {
  it("切出高亮片段", () => {
    expect(segments("hello world", [[6, 11]])).toEqual([
      { text: "hello ", hit: false },
      { text: "world", hit: true },
    ]);
  });
  it("越界截断、重叠合并、乱序排序", () => {
    expect(segments("abcdef", [[4, 99], [0, 2], [1, 3]])).toEqual([
      { text: "ab", hit: true },
      { text: "c", hit: true },
      { text: "d", hit: false },
      { text: "ef", hit: true },
    ]);
  });
  it("代理对按 UTF-16 码元计", () => {
    const s = "a😀b";
    expect(segments(s, [[1, 3]])).toEqual([
      { text: "a", hit: false },
      { text: "😀", hit: true },
      { text: "b", hit: false },
    ]);
  });
  it("没有范围时整段不高亮", () => {
    expect(segments("x", [])).toEqual([{ text: "x", hit: false }]);
    expect(segments("", [])).toEqual([{ text: "", hit: false }]);
  });
});

describe("revealOf", () => {
  it("预览截取过时按首个匹配的列号换算到整行", () => {
    // 整行第 101 列（0 起 100）匹配，预览从 "…" + 前 80 字符起，匹配在预览中位于 81
    const r = revealOf({ line: 9, col: 101, text: "…", ranges: [[81, 84], [90, 93]] });
    expect(r).toEqual({ line: 9, col: 101, ranges: [[100, 103], [109, 112]], query: undefined });
  });
  it("未截取时不变", () => {
    expect(revealOf({ line: 1, col: 3, text: "abcd", ranges: [[2, 4]] }).ranges).toEqual([[2, 4]]);
  });
});

describe("relTo / joinRel", () => {
  it("Windows 路径忽略大小写，结果用 /", () => {
    expect(relTo("C:\\Work\\Repo", "c:\\work\\repo\\src\\a.ts")).toBe("src/a.ts");
    expect(relTo("C:\\Work\\Repo\\", "C:\\Work\\Repo")).toBe("");
    expect(relTo("C:\\Work\\Repo", "C:\\Work\\Repo2\\a.ts")).toBe("C:\\Work\\Repo2\\a.ts");
  });
  it("拼回绝对路径按 root 的分隔符", () => {
    expect(joinRel("C:\\Work\\Repo\\", "src/a.ts")).toBe("C:\\Work\\Repo\\src\\a.ts");
    expect(joinRel("/home/u/r", "src/a.ts")).toBe("/home/u/r/src/a.ts");
    expect(joinRel("C:\\r", "")).toBe("C:\\r");
  });
});

describe("createDoubleShift", () => {
  const ev = (key: string, o: Partial<KeyboardEvent> = {}) => ({ key, repeat: false, ctrlKey: false, altKey: false, metaKey: false, isComposing: false, ...o });
  const setup = () => {
    let t = 0;
    const d = createDoubleShift(() => t);
    const tap = (at: number, len = 50) => {
      t = at;
      d.keydown(ev("Shift"));
      t = at + len;
      return d.keyup(ev("Shift"));
    };
    return { d, tap, at: (x: number) => (t = x) };
  };
  it("快速双击触发，之后复位", () => {
    const { tap } = setup();
    expect(tap(0)).toBe(false);
    expect(tap(200)).toBe(true);
    expect(tap(400)).toBe(false);
  });
  it("间隔超过 350ms 不触发（第二下重新计）", () => {
    const { tap } = setup();
    tap(0);
    expect(tap(450)).toBe(false);
    expect(tap(600)).toBe(true);
  });
  it("长按不触发", () => {
    const { tap } = setup();
    tap(0);
    expect(tap(100, 500)).toBe(false);
  });
  it("中间按了别的键 / 点击 / 失焦复位（Shift+字母不会误触）", () => {
    const { d, tap, at } = setup();
    // Shift+A：按住 Shift 期间按了 A
    at(0);
    d.keydown(ev("Shift"));
    d.keydown(ev("A", { shiftKey: true } as Partial<KeyboardEvent>));
    at(60);
    expect(d.keyup(ev("Shift"))).toBe(false);
    expect(tap(150)).toBe(false);
    d.reset();
    expect(tap(300)).toBe(false);
    expect(tap(400)).toBe(true);
  });
  it("自动重复忽略；带修饰键、输入法组合中不触发", () => {
    const { d, tap, at } = setup();
    at(0);
    d.keydown(ev("Shift"));
    d.keydown(ev("Shift", { repeat: true }));
    at(50);
    d.keyup(ev("Shift"));
    expect(tap(100)).toBe(true);
    at(1000);
    d.keydown(ev("Shift", { ctrlKey: true }));
    d.keyup(ev("Shift"));
    expect(tap(1100)).toBe(false);
    at(2000);
    d.keydown(ev("Process"));
    expect(tap(2100)).toBe(false);
  });
});

describe("搜索结果选中项（按文件与行列记）", () => {
  const lm = (line: number, col = 1) => ({ line, col, text: "x", ranges: [] as [number, number][] });
  const groups = [
    { path: "src/y.ts", matches: [lm(3)] },
    { path: "src/z.ts", matches: [lm(1), lm(2)] },
  ];

  it("流式插入排在前面的新文件后，选中项仍指向同一文件同一行", () => {
    const key = selAt(groups, 1, 1)!;
    const next = [{ path: "src/a.ts", matches: [lm(9)] }, ...groups];
    expect(selIndex(next, key)).toEqual({ g: 2, m: 1 });
  });

  it("跨文件组移动并夹在首尾；没有选中时取第一项", () => {
    expect(moveSel(groups, undefined, 1)).toEqual({ path: "src/y.ts", line: 3, col: 1 });
    expect(moveSel(groups, selAt(groups, 0, 0), 1)).toEqual({ path: "src/z.ts", line: 1, col: 1 });
    expect(moveSel(groups, selAt(groups, 1, 1), 10)).toEqual({ path: "src/z.ts", line: 2, col: 1 });
    expect(moveSel(groups, selAt(groups, 1, 0), -10)).toEqual({ path: "src/y.ts", line: 3, col: 1 });
    expect(moveSel([], undefined, 1)).toBeUndefined();
  });

  it("同一行的不同列是不同的选中项", () => {
    const g = [{ path: "a", matches: [lm(1, 1), lm(1, 9)] }];
    expect(selIndex(g, { path: "a", line: 1, col: 9 })).toEqual({ g: 0, m: 1 });
  });
});

describe("searchRoot / isUnder", () => {
  const r = String.raw;
  it("范围在工作区内用工作区根（忽略大小写）", () => {
    expect(searchRoot(r`C:\repo`, { path: r`c:\Repo\src`, isDir: true })).toBe(r`C:\repo`);
    expect(searchRoot(r`C:\repo`, undefined)).toBe(r`C:\repo`);
    expect(isUnder(r`C:\repo`, r`C:\repo`)).toBe(true);
    expect(isUnder(r`C:\repo`, r`C:\repo2\x`)).toBe(false);
  });

  it("工作区外的目录用该目录，文件用其所在目录；UNC 也一样", () => {
    expect(searchRoot(r`C:\repo`, { path: r`C:\work\other`, isDir: true })).toBe(r`C:\work\other`);
    expect(searchRoot(r`C:\repo`, { path: r`C:\work\other\a.ts`, isDir: false })).toBe(r`C:\work\other`);
    const unc = r`\\wsl.localhost\Ubuntu\home\u\p`;
    expect(searchRoot(r`C:\repo`, { path: `${unc}\\src`, isDir: true })).toBe(`${unc}\\src`);
    expect(searchRoot(unc, { path: `${unc}\\src`, isDir: true })).toBe(unc);
  });
});

describe("escapeRegex", () => {
  it("转义正则元字符，结果按正则匹配原文字", () => {
    const text = String.raw`a.b*(c)[d]{e}+f?^g$h|i\j`;
    expect(new RegExp(`^${escapeRegex(text)}$`).test(text)).toBe(true);
    expect(escapeRegex("plain_text")).toBe("plain_text");
  });
});

