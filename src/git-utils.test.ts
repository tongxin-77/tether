import { describe, expect, it } from "vitest";
import { buildChangeSet, classifyDiff, commitParts, diffTabKey, diffTabLabel, filterRefs, graphRuns, joinRepoPath, lineMarks, parseDecor, parseLog, parseNumstat, parseNumstatZ, numstatNewPath, parseRefs, parseStatusV2, patchPartPath, relTime, splitPatch, switchTarget, unquotePath } from "./git-utils";

const US = "\x1f";

describe("parseRefs", () => {
  const out = ["* refs/heads/main", "  refs/heads/feature/x", "  refs/remotes/origin/HEAD", "  refs/remotes/origin/main", "  refs/remotes/origin/dev", "  refs/remotes/up/fix", ""].join("\n");

  it("区分当前分支、本地分支与按远程分组的远程分支，排除 <remote>/HEAD", () => {
    expect(parseRefs(out)).toEqual({
      current: "main",
      locals: ["main", "feature/x"],
      remotes: [
        { remote: "origin", branches: ["origin/main", "origin/dev"] },
        { remote: "up", branches: ["up/fix"] },
      ],
    });
  });

  it("CRLF 与空输出", () => {
    expect(parseRefs("* refs/heads/a\r\n  refs/heads/b\r\n").locals).toEqual(["a", "b"]);
    expect(parseRefs("")).toEqual({ current: null, locals: [], remotes: [] });
  });

  it("分离 HEAD 时没有当前分支", () => {
    expect(parseRefs("  refs/heads/main\n").current).toBeNull();
  });
});

describe("switchTarget", () => {
  const refs = parseRefs("* refs/heads/main\n  refs/heads/dev\n  refs/remotes/origin/dev\n  refs/remotes/origin/feat/a\n");

  it("已有同名本地分支：直接切换", () => {
    expect(switchTarget("origin/dev", refs)).toEqual({ name: "dev", track: false });
  });

  it("没有同名本地分支：--track 创建（传完整远程分支名）", () => {
    expect(switchTarget("origin/feat/a", refs)).toEqual({ name: "origin/feat/a", track: true });
  });
});

describe("filterRefs", () => {
  it("忽略大小写的子串匹配；空查询返回全部", () => {
    expect(filterRefs(["main", "Feature/X", "dev"], "fea")).toEqual(["Feature/X"]);
    expect(filterRefs(["main", "dev"], "  ")).toEqual(["main", "dev"]);
  });
});

describe("parseLog", () => {
  it("提交行拆出图形列与各字段；纯图形行只有 graph", () => {
    const out = [
      `* ${US}aaaa111${US}aaaa1${US}HEAD -> main, origin/main, tag: v1${US}张三${US}1700000000${US}合并 x | y`,
      "|\\  ",
      `| * ${US}bbbb222${US}bbbb2${US}${US}Li${US}1699990000${US}fix: a${US}b`,
      "|/  ",
      "",
    ].join("\n");
    expect(parseLog(out)).toEqual([
      { graph: "* ", commit: { hash: "aaaa111", short: "aaaa1", refs: ["HEAD -> main", "origin/main", "tag: v1"], author: "张三", time: 1700000000, subject: "合并 x | y" } },
      { graph: "|\\  " },
      // 标题里含分隔符时其余部分仍归入标题
      { graph: "| * ", commit: { hash: "bbbb222", short: "bbbb2", refs: [], author: "Li", time: 1699990000, subject: `fix: a${US}b` } },
      { graph: "|/  " },
    ]);
  });

  it("CRLF", () => {
    expect(parseLog(`* ${US}h${US}h${US}${US}a${US}1${US}s\r\n`)[0].commit?.subject).toBe("s");
  });
});

describe("parseDecor", () => {
  it("HEAD 指向、标签、普通引用", () => {
    expect(parseDecor("HEAD -> main")).toEqual({ name: "main", kind: "head" });
    expect(parseDecor("HEAD")).toEqual({ name: "HEAD", kind: "head" });
    expect(parseDecor("tag: v1.0")).toEqual({ name: "v1.0", kind: "tag" });
    expect(parseDecor("origin/main")).toEqual({ name: "origin/main", kind: "ref" });
  });
});

describe("graphRuns", () => {
  it("按列（每 2 字符一条 lane）分段，空白不着色", () => {
    expect(graphRuns("| * ")).toEqual([
      { text: "|", lane: 0 },
      { text: " ", lane: -1 },
      { text: "*", lane: 1 },
      { text: " ", lane: -1 },
    ]);
  });

  it("同一 lane 的相邻字符合并", () => {
    expect(graphRuns("|\\")).toEqual([{ text: "|\\", lane: 0 }]);
    expect(graphRuns("")).toEqual([]);
  });
});

describe("parseNumstat", () => {
  it("增删行数、二进制文件为 null、重命名路径原样保留", () => {
    const out = "3\t1\tsrc/a.ts\n-\t-\timg.png\n0\t0\tsrc/{old => new}.ts\r\n\n";
    expect(parseNumstat(out)).toEqual([
      { path: "src/a.ts", add: 3, del: 1 },
      { path: "img.png", add: null, del: null },
      { path: "src/{old => new}.ts", add: 0, del: 0 },
    ]);
  });
});

describe("classifyDiff", () => {
  const diff = [
    "diff --git a/x b/x",
    "index 1..2 100644",
    "--- a/x",
    "+++ b/x",
    "@@ -1,3 +1,3 @@ fn",
    " ctx",
    "-old",
    "--- removed line starting with --",
    "+new",
    "+++ added line starting with ++",
    "\\ No newline at end of file",
    "diff --git a/y b/y",
    "--- a/y",
  ].join("\n");

  it("文件头为 meta，hunk 内按首字符分类（--- / +++ 开头的改动行不误判为文件头；「\\ No newline」为 meta）", () => {
    expect(classifyDiff(diff, 100).lines.map((l) => l.kind)).toEqual([
      "meta", "meta", "meta", "meta", "hunk", "ctx", "del", "del", "add", "add", "meta", "meta", "meta",
    ]);
  });

  it("按 @@ 推算新旧行号：删行只有旧行号，增行只有新行号，上下文两者都有", () => {
    const nums = classifyDiff(diff, 100).lines.map((l) => [l.old, l.new]);
    expect(nums.slice(4, 11)).toEqual([
      [undefined, undefined],
      [1, 1],
      [2, undefined],
      [3, undefined],
      [undefined, 2],
      [undefined, 3],
      [undefined, undefined],
    ]);
    expect(nums[0]).toEqual([undefined, undefined]);
  });

  it("多个 hunk 各自从 @@ 的起始行号算起；省略行数（@@ -5 +7 @@）与新文件（-0,0）", () => {
    const text = ["@@ -10,2 +12,3 @@ ctx", " a", "+b", " c", "@@ -40 +43 @@", "-d", "+e", "@@ -0,0 +1,2 @@", "+x", "+y"].join("\n");
    expect(classifyDiff(text, 100).lines.map((l) => [l.old ?? "", l.new ?? ""].join(":"))).toEqual([
      ":", "10:12", ":13", "11:14", ":", "40:", ":43", ":", ":1", ":2",
    ]);
  });

  it("超过行数上限截断", () => {
    const r = classifyDiff(diff, 5);
    expect(r.lines).toHaveLength(5);
    expect(r.truncated).toBe(true);
    expect(classifyDiff(diff, 100).truncated).toBe(false);
  });

  it("空 diff；末尾换行不产生空行", () => {
    expect(classifyDiff("", 10).lines).toEqual([]);
    expect(classifyDiff("@@ -1 +1 @@\r\n+a\r\n", 10).lines).toEqual([
      { text: "@@ -1 +1 @@", kind: "hunk" },
      { text: "+a", kind: "add", new: 1 },
    ]);
  });
});

describe("relTime", () => {
  const now = Date.UTC(2026, 0, 31, 12);
  const ago = (s: number) => now / 1000 - s;
  it("刚刚 / 分钟 / 小时 / 天 / 月 / 年（按语言，Intl.RelativeTimeFormat）", () => {
    const rtf = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
    expect(relTime(ago(10), now)).toBe("刚刚");
    expect(relTime(ago(5 * 60), now)).toBe(rtf.format(-5, "minute"));
    expect(relTime(ago(3 * 3600), now)).toBe(rtf.format(-3, "hour"));
    expect(relTime(ago(5 * 86400), now)).toBe(rtf.format(-5, "day"));
    expect(relTime(ago(65 * 86400), now)).toBe(rtf.format(-2, "month"));
    expect(relTime(ago(800 * 86400), now)).toBe(rtf.format(-2, "year"));
    expect(relTime(ago(5 * 60), now)).toMatch(/^5\s?分钟前$/);
  });
});

// 与 src-tauri 的 git_changes_kinds 用例同一个仓库状态：修改、删除、git mv 重命名、二进制修改、未跟踪
const Z = "\0";
const STATUS = [
  "# branch.oid 1234567890abcdef1234567890abcdef12345678",
  "# branch.head main",
  "# branch.upstream origin/main",
  "# branch.ab +2 -1",
  "1 .M N... 100644 100644 100644 aaa aaa bin.dat",
  "1 .D N... 100644 100644 000000 bbb bbb gone.txt",
  "1 .M N... 100644 100644 100644 ccc ccc keep.txt",
  "2 R. N... 100644 100644 100644 ddd ddd R100 new name.txt",
  "old.txt",
  "u UU N... 100644 100644 100644 100644 e1 e2 e3 merge me.txt",
  "? 新 文件.txt",
  "! ignored.log",
  "",
].join(Z);
const NUMSTAT = ["-\t-\tbin.dat", "0\t1\tgone.txt", "2\t1\tkeep.txt", "0\t0\t", "old.txt", "new name.txt", "3\t3\tmerge me.txt", ""].join(Z);

describe("parseStatusV2", () => {
  it("分支头与各类条目（路径可含空格、重命名带原路径、忽略 ! 条目）", () => {
    const st = parseStatusV2(STATUS);
    expect(st).toMatchObject({ branch: "main", oid: "1234567890abcdef1234567890abcdef12345678", upstream: "origin/main", ahead: 2, behind: 1 });
    expect(st.entries).toEqual([
      { path: "bin.dat", xy: ".M", kind: "modified" },
      { path: "gone.txt", xy: ".D", kind: "deleted" },
      { path: "keep.txt", xy: ".M", kind: "modified" },
      { path: "new name.txt", orig: "old.txt", xy: "R.", kind: "renamed" },
      { path: "merge me.txt", xy: "UU", kind: "conflict" },
      { path: "新 文件.txt", xy: "??", kind: "untracked" },
    ]);
  });

  it("空仓库与分离 HEAD；暂存的新文件为 added", () => {
    const st = parseStatusV2(["# branch.oid (initial)", "# branch.head main", "1 A. N... 000000 100644 100644 000 aaa a.txt", ""].join(Z));
    expect([st.oid, st.branch, st.upstream, st.ahead]).toEqual([null, "main", null, 0]);
    expect(st.entries[0].kind).toBe("added");
    expect(parseStatusV2(["# branch.oid abcdef0123", "# branch.head (detached)", ""].join(Z)).branch).toBeNull();
    expect(parseStatusV2("").entries).toEqual([]);
  });
});

describe("parseNumstatZ", () => {
  it("普通、二进制与重命名（原路径、新路径各占一项）", () => {
    expect(parseNumstatZ(NUMSTAT)).toEqual([
      { path: "bin.dat", add: null, del: null },
      { path: "gone.txt", add: 0, del: 1 },
      { path: "keep.txt", add: 2, del: 1 },
      { path: "new name.txt", orig: "old.txt", add: 0, del: 0 },
      { path: "merge me.txt", add: 3, del: 3 },
    ]);
    expect(parseNumstatZ("")).toEqual([]);
  });
});

describe("buildChangeSet", () => {
  it("文件以 status 为准，行数取 numstat；未跟踪只标新、不计行数；带最近提交", () => {
    const log = [["h1", "abc1234", "HEAD -> main", "me", "100", "second"].join(US), ["h0", "abc0000", "", "me", "50", "first"].join(US), ""].join("\n");
    const cs = buildChangeSet({ root: "/r", status: STATUS, numstat: NUMSTAT, log });
    expect(cs.files.map((f) => [f.path, f.kind, f.add, f.del])).toEqual([
      ["bin.dat", "modified", null, null],
      ["gone.txt", "deleted", 0, 1],
      ["keep.txt", "modified", 2, 1],
      ["new name.txt", "renamed", 0, 0],
      ["merge me.txt", "conflict", 3, 3],
      ["新 文件.txt", "untracked", null, null],
    ]);
    expect([cs.added, cs.deleted, cs.branch, cs.ahead, cs.behind]).toEqual([5, 5, "main", 2, 1]);
    expect(cs.commits.map((c) => [c.short, c.subject, c.refs])).toEqual([
      ["abc1234", "second", ["HEAD -> main"]],
      ["abc0000", "first", []],
    ]);
  });

  it("干净的仓库没有文件；分离 HEAD 时分支为提交前 7 位", () => {
    const cs = buildChangeSet({ root: "/r", status: ["# branch.oid 1234567890ab", "# branch.head (detached)", ""].join(Z), numstat: "", log: "" });
    expect([cs.files, cs.added, cs.branch, cs.commits]).toEqual([[], 0, "1234567", []]);
  });
});

describe("splitPatch", () => {
  it("按 diff --git 拆成各文件片段，片段内的 +diff 行不算分界", () => {
    const a = "diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+diff not a header\n";
    const b = "diff --git a/y b/y\n@@ -0,0 +1 @@\n+y\n";
    expect(splitPatch(a + b)).toEqual([a, b]);
  });

  it("空输出没有片段", () => {
    expect(splitPatch("")).toEqual([]);
  });

  it("内容里的 \\r、U+2028 之后的 diff 不算分界", () => {
    const a = "diff --git a/x b/x\n@@ -1 +1 @@\n-a\rdiff --git oops diff --git nope\n+b\n";
    const b = "diff --git a/y b/y\n@@ -0,0 +1 @@\n+y\n";
    expect(splitPatch(a + b)).toEqual([a, b]);
  });
});

describe("commitParts", () => {
  it("类型变更产生同一路径的两段：合并到 numstat 的同一行，后面的文件不错位", () => {
    const a1 = "diff --git a/a.txt b/a.txt\ndeleted file mode 100644\n--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
    const a2 = "diff --git a/a.txt b/a.txt\nnew file mode 120000\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+target\n";
    const b = "diff --git a/b.txt b/b.txt\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-1\n+2\n";
    const c = "diff --git a/c.txt b/c.txt\n--- a/c.txt\n+++ b/c.txt\n@@ -1 +1 @@\n-3\n+4\n";
    const files = parseNumstat("1\t1\ta.txt\n1\t1\tb.txt\n1\t1\tc.txt\n");
    const r = commitParts(files, a1 + a2 + b + c);
    expect(r.parts).toEqual([a1 + a2, b, c]);
    expect(r.last).toBe(2);
  });

  it("重命名（含 {old => new} 形式）、引号路径、被截断而缺失的文件", () => {
    const ren = "diff --git a/src/old.ts b/src/new.ts\nsimilarity index 90%\nrename from src/old.ts\nrename to src/new.ts\n";
    const quoted = 'diff --git "a/\\344\\270\\255.txt" "b/\\344\\270\\255.txt"\n--- "a/\\344\\270\\255.txt"\n+++ "b/\\344\\270\\255.txt"\n@@ -1 +1 @@\n-a\n+b\n';
    const files = parseNumstat('2\t1\tsrc/{old.ts => new.ts}\n1\t1\t"\\344\\270\\255.txt"\n5\t0\tlater.ts\n');
    const r = commitParts(files, ren + quoted);
    expect(r.parts).toEqual([ren, quoted, undefined]);
    expect(r.last).toBe(1);
  });

  it("没有内容改动（仅模式变化）时按 diff --git 头对半取路径", () => {
    const p = "diff --git a/run me.sh b/run me.sh\nold mode 100644\nnew mode 100755\n";
    expect(patchPartPath(p)).toBe("run me.sh");
    expect(numstatNewPath("x => y")).toBe("y");
    expect(numstatNewPath("a/{ => b}/c.ts")).toBe("a/b/c.ts");
    expect(unquotePath('"\\344\\270\\255\\t.txt"')).toBe("中\t.txt");
  });
});

describe("diff 标签", () => {
  const work = { kind: "work", ws: "C:\\r", path: "src/a.ts" } as const;
  const commit = { kind: "commit", ws: "C:\\r", hash: "abcdef0123", short: "abcdef0", path: "src/a.ts" } as const;

  it("未提交与提交的同一文件 key 不同；同一提交同一文件 key 相同", () => {
    expect(diffTabKey(work)).not.toBe(diffTabKey(commit));
    expect(diffTabKey(commit)).toBe(diffTabKey({ ...commit }));
    expect(diffTabKey(commit)).not.toBe(diffTabKey({ ...commit, hash: "other" }));
  });

  it("标签名为文件名；未提交标「变更」，提交标短哈希；悬停为完整路径", () => {
    expect(diffTabLabel(work, "C:\\r\\src\\a.ts", "变更")).toEqual({ name: "a.ts", tag: "变更", tip: "C:\\r\\src\\a.ts" });
    expect(diffTabLabel(commit, "C:\\r\\src\\a.ts", "变更")).toEqual({ name: "a.ts", tag: "abcdef0", tip: "C:\\r\\src\\a.ts\nabcdef0" });
    expect(diffTabLabel({ ...work, path: "newdir/" }, "x", "t").name).toBe("newdir");
  });

  it("joinRepoPath：本地用反斜杠，远程用 /", () => {
    expect(joinRepoPath("C:\\r\\", "src/a.ts", false)).toBe("C:\\r\\src\\a.ts");
    expect(joinRepoPath("/home/u/r/", "src/a.ts", true)).toBe("/home/u/r/src/a.ts");
  });
});

describe("lineMarks", () => {
  const head = "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n";
  it("删加配对为修改，多出的增行为新增", () => {
    const d = head + "@@ -1,3 +1,4 @@\n a\n-b\n+B\n+C\n c\n";
    expect(lineMarks(d)).toEqual([{ line: 2, kind: "mod" }, { line: 3, kind: "add" }]);
  });
  it("只删不增标在上一行，文件开头标第 1 行", () => {
    expect(lineMarks(head + "@@ -1,3 +1,2 @@\n a\n-b\n c\n")).toEqual([{ line: 1, kind: "del" }]);
    expect(lineMarks(head + "@@ -1,2 +1,1 @@\n-a\n b\n")).toEqual([{ line: 1, kind: "del" }]);
  });
  it("多个 hunk 按各自起始行号；未跟踪文件全是新增", () => {
    const d = head + "@@ -1,1 +1,1 @@\n-a\n+A\n@@ -10,2 +10,3 @@\n j\n+k\n l\n";
    expect(lineMarks(d)).toEqual([{ line: 1, kind: "mod" }, { line: 11, kind: "add" }]);
    expect(lineMarks("--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+a\n+b\n")).toEqual([{ line: 1, kind: "add" }, { line: 2, kind: "add" }]);
  });
  it("内容以 -- / ++ 开头的行仍按增删算", () => {
    expect(lineMarks(head + "@@ -1,1 +1,1 @@\n--- x\n+++ y\n")).toEqual([{ line: 1, kind: "mod" }]);
  });
});
