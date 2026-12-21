// git 输出解析的小纯函数（无副作用，便于单元测试）；git 命令由后端 src-tauri/src/lib.rs 执行
import { fmtAgo } from "./i18n";

export interface Refs {
  /** 当前分支，分离 HEAD 时为 null */
  current: string | null;
  locals: string[];
  /** 按远程分组，分支名带远程前缀（如 origin/main） */
  remotes: { remote: string; branches: string[] }[];
}

/** `git for-each-ref --format='%(HEAD) %(refname)' refs/heads refs/remotes` 的输出；排除 <remote>/HEAD */
export function parseRefs(out: string): Refs {
  const refs: Refs = { current: null, locals: [], remotes: [] };
  for (const line of out.split(/\r?\n/)) {
    const ref = line.slice(2);
    if (ref.startsWith("refs/heads/")) {
      const name = ref.slice(11);
      refs.locals.push(name);
      if (line[0] === "*") refs.current = name;
    } else if (ref.startsWith("refs/remotes/")) {
      const name = ref.slice(13);
      const remote = name.split("/")[0];
      if (name === `${remote}/HEAD` || name === remote) continue;
      let g = refs.remotes.find((r) => r.remote === remote);
      if (!g) refs.remotes.push((g = { remote, branches: [] }));
      g.branches.push(name);
    }
  }
  return refs;
}

/** 选远程分支 origin/x：已有同名本地分支 x 则直接切换，否则 `git switch --track origin/x` */
export function switchTarget(remoteBranch: string, refs: Refs): { name: string; track: boolean } {
  const local = remoteBranch.slice(remoteBranch.indexOf("/") + 1);
  return refs.locals.includes(local) ? { name: local, track: false } : { name: remoteBranch, track: true };
}

/** 按名称过滤分支（忽略大小写的子串匹配） */
export function filterRefs(names: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  return q ? names.filter((n) => n.toLowerCase().includes(q)) : names;
}

export interface Commit {
  hash: string;
  short: string;
  /** %D 的各项，如 `HEAD -> main`、`origin/main`、`tag: v1` */
  refs: string[];
  author: string;
  /** 作者时间，Unix 秒 */
  time: number;
  subject: string;
}

/** 一行 `git log --graph`：图形列 + 提交（纯图形连接行没有 commit） */
export interface LogRow {
  graph: string;
  commit?: Commit;
}

/** `git log --graph --format=%x1f%H%x1f%h%x1f%D%x1f%an%x1f%at%x1f%s`：图形列在第一个 \x1f 之前 */
export function parseLog(out: string): LogRow[] {
  const rows: LogRow[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const [graph, hash, short, decor, author, time, ...subject] = line.split("\x1f");
    if (hash === undefined) {
      rows.push({ graph });
      continue;
    }
    const refs = decor ? decor.split(", ") : [];
    rows.push({ graph, commit: { hash, short, refs, author, time: Number(time), subject: subject.join("\x1f") } });
  }
  return rows;
}

/** refs 装饰项分类：`HEAD -> x` / `HEAD` 为 head，`tag: x` 为 tag，其余为 ref */
export function parseDecor(d: string): { name: string; kind: "head" | "tag" | "ref" } {
  if (d.startsWith("HEAD -> ")) return { name: d.slice(8), kind: "head" };
  if (d === "HEAD") return { name: d, kind: "head" };
  if (d.startsWith("tag: ")) return { name: d.slice(5), kind: "tag" };
  return { name: d, kind: "ref" };
}

/** 图形列按 lane 着色：每 2 个字符一条 lane（git --graph 的列宽），空白 lane 为 -1；相邻同 lane 字符合并 */
export function graphRuns(graph: string): { text: string; lane: number }[] {
  const runs: { text: string; lane: number }[] = [];
  [...graph].forEach((ch, i) => {
    const lane = ch === " " ? -1 : i >> 1;
    const last = runs[runs.length - 1];
    if (last && last.lane === lane) last.text += ch;
    else runs.push({ text: ch, lane });
  });
  return runs;
}

export interface FileStat {
  path: string;
  /** 二进制文件为 null */
  add: number | null;
  del: number | null;
}

/** `git show --numstat --format=` 的输出：`增\t删\t路径`，二进制文件为 `-\t-\t路径` */
export function parseNumstat(out: string): FileStat[] {
  const files: FileStat[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.*)$/);
    if (m) files.push({ path: m[3], add: m[1] === "-" ? null : Number(m[1]), del: m[2] === "-" ? null : Number(m[2]) });
  }
  return files;
}

export type DiffKind = "meta" | "hunk" | "add" | "del" | "ctx";

export interface DiffLine {
  text: string;
  kind: DiffKind;
  /** 旧文件 / 新文件中的行号（按 @@ -a,b +c,d @@ 推算）；增行无 old，删行无 new，meta / hunk 都没有 */
  old?: number;
  new?: number;
}

/** diff 逐行分类，最多 maxLines 行。文件头（diff --git / index / --- / +++ 等）为 meta；
 *  只有 hunk 内才按首字符判断增删，避免把内容以 -- / ++ 开头的改动行误判为文件头；
 *  hunk 内的「\ No newline at end of file」为 meta，不占行号 */
export function classifyDiff(text: string, maxLines: number): { lines: DiffLine[]; truncated: boolean } {
  const all = text.split(/\r?\n/);
  if (all[all.length - 1] === "") all.pop();
  const lines: DiffLine[] = [];
  let inHunk = false;
  let o = 0;
  let n = 0;
  for (const line of all.slice(0, maxLines)) {
    if (line.startsWith("diff ")) {
      inHunk = false;
      lines.push({ text: line, kind: "meta" });
    } else if (line.startsWith("@@")) {
      inHunk = true;
      const m = /^@@+ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      if (m) [o, n] = [Number(m[1]), Number(m[2])];
      lines.push({ text: line, kind: "hunk" });
    } else if (!inHunk || line[0] === "\\") lines.push({ text: line, kind: "meta" });
    else if (line[0] === "+") lines.push({ text: line, kind: "add", new: n++ });
    else if (line[0] === "-") lines.push({ text: line, kind: "del", old: o++ });
    else lines.push({ text: line, kind: "ctx", old: o++, new: n++ });
  }
  return { lines, truncated: all.length > maxLines };
}

export type LineMarkKind = "add" | "mod" | "del";

/** 单文件 diff 换算成新文件各行的改动标记（编辑器行号栏）：一段连续的删 + 增里，与删除行数对得上的增行算修改、多出的算新增；
 *  只删不增的位置标在删除处的上一行（在文件开头则标第 1 行），行号 1 起 */
export function lineMarks(diff: string): { line: number; kind: LineMarkKind }[] {
  const out: { line: number; kind: LineMarkKind }[] = [];
  let dels = 0;
  let adds: number[] = [];
  let at = 1;
  const flush = () => {
    adds.forEach((line, i) => out.push({ line, kind: i < dels ? "mod" : "add" }));
    if (dels && !adds.length) out.push({ line: Math.max(1, at - 1), kind: "del" });
    dels = 0;
    adds = [];
  };
  for (const l of classifyDiff(diff, Number.MAX_SAFE_INTEGER).lines) {
    if (l.kind === "del") {
      if (adds.length) flush();
      dels++;
    } else if (l.kind === "add") {
      adds.push(l.new!);
      at = l.new! + 1;
    } else {
      flush();
      if (l.kind === "ctx") at = l.new! + 1;
      else if (l.kind === "hunk") at = Number(/\+(\d+)/.exec(l.text)?.[1] ?? 1);
    }
  }
  flush();
  return out;
}

/** 多文件 patch（git show）按行首（开头或 \n 之后）的 `diff --git ` 拆成各文件的片段；
 *  内容里的 \r、U+2028 等不算分界。类型变更（普通文件 ↔ 符号链接）同一路径会有相邻两段 */
export function splitPatch(diff: string): string[] {
  const HEAD = "diff --git ";
  const starts: number[] = [];
  if (diff.startsWith(HEAD)) starts.push(0);
  for (let i = diff.indexOf(`\n${HEAD}`); i >= 0; i = diff.indexOf(`\n${HEAD}`, i + 1)) starts.push(i + 1);
  return starts.map((s, k) => diff.slice(s, starts[k + 1] ?? diff.length));
}

/** git 的 C 风格引号路径（core.quotePath：非 ASCII 为 \ooo 八进制字节）还原；不带引号的原样返回 */
export function unquotePath(s: string): string {
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return s;
  const bytes: number[] = [];
  const esc: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  const body = s.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") {
      bytes.push(...new TextEncoder().encode(c));
      continue;
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 3;
    } else {
      const n = body[i + 1];
      bytes.push(esc[n] ?? n.charCodeAt(0));
      i++;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** numstat 的路径（重命名为 `old => new` 或 `dir/{old => new}/f`）→ 改动后的路径 */
export function numstatNewPath(p: string): string {
  const path = unquotePath(p);
  if (/\{[^{}]* => [^{}]*\}/.test(path)) return path.replace(/\{[^{}]* => ([^{}]*)\}/, "$1").replace(/\/{2,}/g, "/");
  const i = path.indexOf(" => ");
  return i >= 0 ? path.slice(i + 4) : path;
}

/** patch 片段的文件路径（改动后的；删除时为原路径）：优先 rename to / +++ b/ / --- a/，否则按 `diff --git a/P b/P` 对半取 */
export function patchPartPath(part: string): string {
  const lines = part.split("\n", 12).map((l) => l.replace(/\r$/, ""));
  const pick = (prefix: string, strip: string) => {
    const l = lines.find((x) => x.startsWith(prefix));
    if (!l) return undefined;
    const raw = unquotePath(l.slice(prefix.length));
    return raw.startsWith(strip) ? raw.slice(strip.length) : raw;
  };
  const renamed = pick("rename to ", "") ?? pick("copy to ", "");
  if (renamed !== undefined) return renamed;
  const plus = pick("+++ ", "b/");
  if (plus !== undefined && plus !== "/dev/null") return plus;
  const minus = pick("--- ", "a/");
  if (minus !== undefined && minus !== "/dev/null") return minus;
  const head = lines[0].slice("diff --git ".length);
  if (head.startsWith('"')) {
    // "a/…" "b/…"：取第二个引号串
    const m = /^"(?:[^"\\]|\\.)*" ("(?:[^"\\]|\\.)*")$/.exec(head);
    if (m) return unquotePath(m[1]).replace(/^b\//, "");
  }
  // a/P b/P（无重命名时两边相同）
  const n = (head.length - 5) / 2;
  return Number.isInteger(n) && n > 0 ? head.slice(2, 2 + n) : head.replace(/^a\//, "");
}

/** 把 patch 片段按路径对应到 numstat 各行（同一路径的多段依次合并）：返回与 files 同序的片段，缺失（被截断）的为 undefined；
 *  last 为 patch 中最后一段所属文件的下标（截断时该文件只有一部分） */
export function commitParts(files: readonly FileStat[], diff: string): { parts: (string | undefined)[]; last: number } {
  const byPath = new Map<string, string>();
  let lastPath: string | undefined;
  for (const part of splitPatch(diff)) {
    const p = patchPartPath(part);
    byPath.set(p, (byPath.get(p) ?? "") + part);
    lastPath = p;
  }
  const paths = files.map((f) => numstatNewPath(f.path));
  return { parts: paths.map((p) => byPath.get(p)), last: lastPath === undefined ? -1 : paths.indexOf(lastPath) };
}

/** diff 标签的来源：未提交改动，或某次提交中的文件（path 相对仓库根） */
export type DiffSource = { kind: "work"; ws: string; path: string } | { kind: "commit"; ws: string; hash: string; short: string; path: string };

/** diff 标签的去重 key：同一来源同一文件只开一个标签 */
export function diffTabKey(s: DiffSource): string {
  return s.kind === "work" ? `work\0${s.ws}\0${s.path}` : `commit\0${s.ws}\0${s.hash}\0${s.path}`;
}

/** 仓库根 + 相对路径（/ 分隔）→ 完整路径：远程用 /，本地用 \ */
export function joinRepoPath(root: string, rel: string, remote: boolean): string {
  return remote ? `${root.replace(/\/$/, "")}/${rel}` : `${root.replace(/[\\/]$/, "")}\\${rel.replace(/\//g, "\\")}`;
}

/** diff 标签的名字（文件名）、标记（未提交为 workTag，提交为短哈希）与悬停提示（完整路径；提交另起一行附短哈希） */
export function diffTabLabel(s: DiffSource, fullPath: string, workTag: string): { name: string; tag: string; tip: string } {
  const name = s.path.replace(/\/$/, "").split("/").pop() || s.path;
  return s.kind === "work" ? { name, tag: workTag, tip: fullPath } : { name, tag: s.short, tip: `${fullPath}\n${s.short}` };
}

/** 提交的相对时间（sec 为 Unix 秒，now 为毫秒） */
export function relTime(sec: number, now: number): string {
  return fmtAgo(now / 1000 - sec);
}

// ---------------- 未提交改动（git status --porcelain=v2 -z / git diff --numstat -z） ----------------

/** 改动类型；untracked 只标「新」，不统计行数 */
export type ChangeKind = "modified" | "added" | "deleted" | "renamed" | "conflict" | "untracked";

export interface StatusEntry {
  path: string;
  /** 重命名 / 复制前的路径 */
  orig?: string;
  /** 两位状态码（暂存区、工作区），未跟踪为 `??` */
  xy: string;
  kind: ChangeKind;
}

export interface StatusV2 {
  /** 当前分支；分离 HEAD 时为 null */
  branch: string | null;
  /** HEAD 提交；空仓库为 null */
  oid: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: StatusEntry[];
}

const kindOf = (xy: string): ChangeKind => (xy.includes("D") ? "deleted" : xy.includes("A") ? "added" : "modified");

/** `git status --porcelain=v2 -z --branch` 的输出：条目以 NUL 分隔，重命名条目（2）后紧跟原路径一项；忽略的文件（!）跳过 */
export function parseStatusV2(out: string): StatusV2 {
  const st: StatusV2 = { branch: null, oid: null, upstream: null, ahead: 0, behind: 0, entries: [] };
  const items = out.split("\0");
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.startsWith("# ")) {
      const [, key, ...rest] = it.split(" ");
      const v = rest.join(" ");
      if (key === "branch.oid") st.oid = v === "(initial)" ? null : v;
      else if (key === "branch.head") st.branch = v === "(detached)" ? null : v;
      else if (key === "branch.upstream") st.upstream = v;
      else if (key === "branch.ab") {
        const m = v.match(/^\+(\d+) -(\d+)$/);
        if (m) [st.ahead, st.behind] = [Number(m[1]), Number(m[2])];
      }
      continue;
    }
    // 各类条目的字段数固定，路径为最后一个字段（可含空格）
    const f = (n: number) => {
      const parts = it.split(" ");
      return { xy: parts[1], path: parts.slice(n).join(" ") };
    };
    if (it.startsWith("1 ")) {
      const { xy, path } = f(8);
      st.entries.push({ path, xy, kind: kindOf(xy) });
    } else if (it.startsWith("2 ")) {
      const { xy, path } = f(9);
      st.entries.push({ path, orig: items[++i], xy, kind: "renamed" });
    } else if (it.startsWith("u ")) {
      const { xy, path } = f(10);
      st.entries.push({ path, xy, kind: "conflict" });
    } else if (it.startsWith("? ")) {
      st.entries.push({ path: it.slice(2), xy: "??", kind: "untracked" });
    }
  }
  return st;
}

/** `git diff --numstat -z`：`增\t删\t路径`，重命名为 `增\t删\t` 后跟原路径、新路径两项；二进制文件增删为 null */
export function parseNumstatZ(out: string): (FileStat & { orig?: string })[] {
  const files: (FileStat & { orig?: string })[] = [];
  const items = out.split("\0");
  for (let i = 0; i < items.length; i++) {
    const m = items[i].match(/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/);
    if (!m) continue;
    const num = (s: string) => (s === "-" ? null : Number(s));
    if (m[3]) files.push({ path: m[3], add: num(m[1]), del: num(m[2]) });
    else {
      files.push({ orig: items[i + 1], path: items[i + 2] ?? "", add: num(m[1]), del: num(m[2]) });
      i += 2;
    }
  }
  return files;
}

/** git_changes / daemon Git 的原始输出（与 proto::GitChanges 一致） */
export interface GitChanges {
  root: string;
  status: string;
  numstat: string;
  log: string;
}

export interface ChangedFile extends StatusEntry {
  /** 相对 HEAD 的增删行数；二进制与未跟踪文件为 null */
  add: number | null;
  del: number | null;
}

/** 一个工作区的未提交改动 */
export interface ChangeSet {
  root: string;
  /** 分支名；分离 HEAD 时为提交前 7 位，空仓库为 branch.head */
  branch: string;
  ahead: number;
  behind: number;
  files: ChangedFile[];
  /** 已跟踪文件的增删行数合计（未跟踪文件不计） */
  added: number;
  deleted: number;
  /** 最近的提交 */
  commits: Commit[];
}

/** 合并 status 与 numstat：文件列表以 status 为准，行数按（新）路径取 numstat */
export function buildChangeSet(raw: GitChanges): ChangeSet {
  const st = parseStatusV2(raw.status);
  const nums = new Map(parseNumstatZ(raw.numstat).map((f) => [f.path, f]));
  const files = st.entries.map((e): ChangedFile => {
    const n = e.kind === "untracked" ? undefined : nums.get(e.path);
    return { ...e, add: n?.add ?? null, del: n?.del ?? null };
  });
  const commits = parseLog(raw.log.replace(/^(?=.)/gm, "\x1f")).flatMap((r) => (r.commit ? [r.commit] : []));
  return {
    root: raw.root,
    branch: st.branch ?? st.oid?.slice(0, 7) ?? "",
    ahead: st.ahead,
    behind: st.behind,
    files,
    added: files.reduce((s, f) => s + (f.add ?? 0), 0),
    deleted: files.reduce((s, f) => s + (f.del ?? 0), 0),
    commits,
  };
}
