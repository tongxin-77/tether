// 文件类型图标：按扩展名（或少数固定文件名）给出色块上的字母与配色类（.fi-<kind>，颜色见 styles.css），标签栏与文件树共用

export interface FileBadge {
  /** 色块上的字母，至多两个字符 */
  label: string;
  /** 配色类名后缀 */
  kind: string;
}

const BY_EXT: Record<string, FileBadge> = {};
const def = (exts: string, label: string, kind: string) => {
  for (const e of exts.split(" ")) BY_EXT[e] = { label, kind };
};
def("ts mts cts", "TS", "ts");
def("tsx", "TX", "ts");
def("js mjs cjs", "JS", "js");
def("jsx", "JX", "js");
def("css less", "#", "css");
def("scss sass", "S", "css");
def("html htm svelte", "<>", "html");
def("vue", "V", "vue");
def("md markdown", "M", "md");
def("json jsonc", "{}", "json");
def("yaml yml", "Y", "yaml");
def("toml ini conf cfg properties env", "T", "yaml");
def("rs", "RS", "rs");
def("go", "GO", "go");
def("py", "PY", "py");
def("java kt", "J", "java");
def("c h", "C", "c");
def("cpp cc cxx hpp hh", "C+", "c");
def("cs", "C#", "c");
def("sql", "SQ", "db");
def("xml svg", "<>", "xml");
def("sh bash zsh ps1 bat cmd", "$", "sh");
def("png jpg jpeg gif webp ico bmp", "IM", "img");

const BY_NAME: Record<string, FileBadge> = {
  dockerfile: { label: "D", kind: "sh" },
  makefile: { label: "MK", kind: "sh" },
};

/** 文件名（可带路径）对应的图标；不认识的扩展名用灰色块加扩展名首字母 */
export function fileBadge(path: string): FileBadge {
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!.toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  if (name.startsWith(".env")) return BY_EXT.env;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  return BY_EXT[ext] ?? { label: (ext[0] ?? "·").toUpperCase(), kind: "tx" };
}

/** 图标的 HTML（不认识的扩展名首字母来自文件名，需转义） */
export function fileBadgeHtml(path: string): string {
  const b = fileBadge(path);
  const label = b.label.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<span class="fi fi-${b.kind}">${label}</span>`;
}
