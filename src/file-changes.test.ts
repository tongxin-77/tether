import { describe, expect, it } from "vitest";
import { changeTree, dirCounts, mapChanges, markOf, relUnder } from "./file-changes";
import type { ChangeSet, ChangedFile } from "./git-utils";

const file = (path: string, kind: ChangedFile["kind"], orig?: string): ChangedFile => ({ path, kind, orig, xy: kind === "untracked" ? "??" : ".M", add: null, del: null });
const cs = (root: string, files: ChangedFile[]): ChangeSet => ({ root, branch: "main", ahead: 0, behind: 0, files, added: 0, deleted: 0, commits: [] });

const FILES = [
  file("README.md", "modified"),
  file("src/main.ts", "modified"),
  file("src/new.ts", "added"),
  file("src/old.ts", "deleted"),
  file("src/ui/b.ts", "renamed", "src/ui/a.ts"),
  file("src/gen/", "untracked"),
  file("docs/x.md", "conflict"),
];

describe("relUnder", () => {
  it("本地：忽略大小写与分隔符，按原始大小写返回 / 分隔的相对路径", () => {
    expect(relUnder("C:\\workspace\\tether", "C:\\workspace\\tether")).toBe("");
    expect(relUnder("c:/Workspace/Tether/", "C:\\workspace\\tether")).toBe("");
    expect(relUnder("C:\\workspace\\tether\\Src\\UI", "c:\\WORKSPACE\\tether")).toBe("Src/UI");
    expect(relUnder("C:\\workspace\\tether-hub", "C:\\workspace\\tether")).toBeNull();
    expect(relUnder("C:\\workspace", "C:\\workspace\\tether")).toBeNull();
    expect(relUnder("", "C:\\workspace\\tether")).toBeNull();
  });
  it("远程：区分大小写，根目录 /", () => {
    expect(relUnder("/srv/app/src", "/srv/app")).toBe("src");
    expect(relUnder("/srv/App/src", "/srv/app")).toBeNull();
    expect(relUnder("/srv/app2", "/srv/app")).toBeNull();
    expect(relUnder("/etc", "/")).toBe("etc");
  });
});

describe("mapChanges", () => {
  it("当前目录为仓库根：全部变更，未跟踪目录去掉末尾 / 并标 dir", () => {
    const m = mapChanges(cs("C:\\r", FILES), "C:\\r")!;
    expect([...m.keys()]).toEqual(["README.md", "src/main.ts", "src/new.ts", "src/old.ts", "src/ui/b.ts", "src/gen", "docs/x.md"]);
    expect(m.get("src/gen")?.dir).toBe(true);
    expect(m.get("src/ui/b.ts")?.orig).toBe("src/ui/a.ts");
  });
  it("当前目录为子目录：只含其下的，路径相对当前目录（本地忽略大小写）", () => {
    const m = mapChanges(cs("C:\\r", FILES), "c:\\R\\SRC")!;
    expect([...m.keys()]).toEqual(["main.ts", "new.ts", "old.ts", "ui/b.ts", "gen"]);
    expect([...mapChanges(cs("/r", FILES), "/r/src/ui")!.keys()]).toEqual(["b.ts"]);
  });
  it("不在仓库里返回 null；在仓库里但没有变更为空表", () => {
    expect(mapChanges(cs("C:\\r", FILES), "C:\\other")).toBeNull();
    expect(mapChanges(cs("/r", FILES), "/")).toBeNull();
    expect(mapChanges(cs("/r", FILES), "/r/lib")!.size).toBe(0);
  });
});

describe("markOf / dirCounts", () => {
  const m = mapChanges(cs("/r", FILES), "/r")!;
  it("未跟踪目录里的文件算未跟踪；其他没有变更的为 undefined", () => {
    expect(markOf(m, "src/main.ts")?.kind).toBe("modified");
    expect(markOf(m, "src/gen/a/b.ts")?.kind).toBe("untracked");
    expect(markOf(m, "src/ui/a.ts")).toBeUndefined();
    expect(markOf(m, "src")).toBeUndefined();
  });
  it("各上级目录的变更数（含删除的文件，未跟踪目录算一项）", () => {
    expect(Object.fromEntries(dirCounts(m))).toEqual({ src: 5, "src/ui": 1, docs: 1 });
  });
});

describe("changeTree", () => {
  it("只含变更文件与目录链，目录在前、按名称排序；未跟踪目录为不含子节点的目录", () => {
    const show = (ns: ReturnType<typeof changeTree>, d = 0): string[] => ns.flatMap((n) => [`${" ".repeat(d)}${n.name}${n.isDir ? "/" : ""}${n.mark ? ` ${n.mark.kind}` : ""}`, ...show(n.children, d + 1)]);
    expect(show(changeTree(mapChanges(cs("/r", FILES), "/r")!))).toEqual([
      "docs/",
      " x.md conflict",
      "src/",
      " gen/ untracked",
      " ui/",
      "  b.ts renamed",
      " main.ts modified",
      " new.ts added",
      " old.ts deleted",
      "README.md modified",
    ]);
  });
  it("没有变更为空", () => {
    expect(changeTree(new Map())).toEqual([]);
  });
});
