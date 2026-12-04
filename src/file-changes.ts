// 文件栏的 git 变更标注：把 ChangeSet（路径相对仓库根）换算到文件栏当前目录下，供文件树标注与「只看变更」过滤（纯函数，便于单元测试）
import type { ChangeKind, ChangeSet, ChangedFile } from "./git-utils";
import { normPath } from "./workspace";

/** 状态字母（与变更面板一致：冲突为 U，未跟踪为 ?） */
export const CHANGE_LETTER: Record<ChangeKind, string> = { modified: "M", added: "A", deleted: "D", renamed: "R", conflict: "U", untracked: "?" };

/** 当前目录下的一项变更：rel 为相对当前目录的路径（`/` 分隔、无末尾 /）；dir 为未跟踪的整个目录 */
export interface FileMark extends ChangedFile {
  rel: string;
  dir: boolean;
}

const isWin = (p: string) => /^[a-zA-Z]:([\\/]|$)/.test(p) || p.startsWith("\\\\");

/** dir 相对 root 的路径（`/` 分隔，与 root 相同为空串）；不在 root 下为 null。Windows 路径忽略大小写、不区分分隔符 */
export function relUnder(dir: string, root: string): string | null {
  const d = normPath(dir);
  const r = normPath(root);
  if (d === r) return "";
  const sep = isWin(root) ? "\\" : "/";
  const prefix = r.endsWith(sep) ? r : r + sep;
  if (!d.startsWith(prefix)) return null;
  const orig = isWin(dir) ? dir.replace(/\//g, "\\").replace(/\\+$/, "") : dir.replace(/\/+$/, "");
  return orig.slice(prefix.length).replace(/\\/g, "/");
}

/** ChangeSet → 当前目录 dir 下的变更（键为 rel）；dir 不在该仓库里返回 null */
export function mapChanges(cs: ChangeSet, dir: string): Map<string, FileMark> | null {
  const base = relUnder(dir, cs.root);
  if (base === null) return null;
  const fold = (p: string) => (isWin(cs.root) ? p.toLowerCase() : p);
  const pre = base ? fold(`${base}/`) : "";
  const out = new Map<string, FileMark>();
  for (const f of cs.files) {
    const p = f.path.replace(/\/$/, "");
    if (!fold(p).startsWith(pre)) continue;
    const rel = p.slice(pre.length);
    if (rel) out.set(rel, { ...f, rel, dir: f.path.endsWith("/") });
  }
  return out;
}

/** 某路径的变更：本身有变更，或位于未跟踪的目录里（算未跟踪）；没有为 undefined */
export function markOf(marks: ReadonlyMap<string, FileMark>, rel: string): FileMark | undefined {
  const own = marks.get(rel);
  if (own) return own;
  for (let i = rel.lastIndexOf("/"); i > 0; i = rel.lastIndexOf("/", i - 1)) {
    const up = marks.get(rel.slice(0, i));
    if (up?.dir) return up;
  }
  return undefined;
}

/** 目录聚合：各上级目录（rel）→ 其下的变更数 */
export function dirCounts(marks: ReadonlyMap<string, FileMark>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const rel of marks.keys()) {
    for (let i = rel.indexOf("/"); i > 0; i = rel.indexOf("/", i + 1)) {
      const d = rel.slice(0, i);
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
  }
  return counts;
}

/** 过滤后的树节点：目录链节点没有 mark；未跟踪的整个目录是带 mark 的目录节点（不含子节点） */
export interface ChangeNode {
  name: string;
  rel: string;
  isDir: boolean;
  mark?: FileMark;
  children: ChangeNode[];
}

/** 只含变更文件与其所在目录链的树：目录在前，同类按名称（忽略大小写）排序 */
export function changeTree(marks: ReadonlyMap<string, FileMark>): ChangeNode[] {
  const root: ChangeNode = { name: "", rel: "", isDir: true, children: [] };
  for (const m of marks.values()) {
    let cur = root;
    const parts = m.rel.split("/");
    parts.forEach((name, i) => {
      const rel = parts.slice(0, i + 1).join("/");
      const last = i === parts.length - 1;
      let n = cur.children.find((c) => c.name === name);
      if (!n) cur.children.push((n = { name, rel, isDir: !last || m.dir, children: [] }));
      if (last) n.mark = m;
      cur = n;
    });
  }
  const sort = (ns: ChangeNode[]) => {
    ns.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    for (const n of ns) sort(n.children);
    return ns;
  };
  return sort(root.children);
}
