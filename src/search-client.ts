// 工作区搜索的请求方（Find in Files / Go to File 共用）：只认最新一次请求的回复，新请求自动取消旧的内容搜索。
// 多个窗口共用一条 daemon 连接、回复广播给所有窗口：reqId 起点随机错开（同 files.ts）
import { t } from "./i18n";
import type { ClientMsg, ServerMsg } from "./protocol";
import type { FileHit, FileMatches, SearchQuery } from "./search-utils";
import { daemonProto } from "./updater";

/** 支持搜索消息的最低管道协议版本 */
const SEARCH_PROTO = 2;

export type SearchDone = Extract<ServerMsg, { type: "searchDone" }>;
export type FileHits = { files: FileHit[]; total: number; truncated: boolean; error: string | null };
type Reply = Extract<ServerMsg, { type: "searchHits" | "searchDone" | "fileHits" }>;

export interface SearchClient {
  /** 内容搜索；onHits 每批调用，onDone 结束时调用一次（被新请求覆盖的不再回调） */
  text(sessionId: number, root: string, scope: string | null, q: SearchQuery, onHits: (files: FileMatches[]) => void, onDone: (m: SearchDone) => void): void;
  /** 取消进行中的内容搜索 */
  cancel(): void;
  /** 按文件名查找；被后一次请求覆盖时返回 undefined */
  files(sessionId: number, root: string, query: string, max: number): Promise<FileHits | undefined>;
  onMessage(m: Reply): void;
}

/** daemon 已知且早于搜索协议时的提示；未知（独立窗口）按支持处理 */
export function searchUnsupported(): string | undefined {
  const p = daemonProto();
  return p !== undefined && p < SEARCH_PROTO ? t("search.oldDaemon") : undefined;
}

export function createSearchClient(send: (msg: ClientMsg) => void): SearchClient {
  let seq = Math.floor(Math.random() * 2 ** 40);
  let text: { reqId: number; onHits: (f: FileMatches[]) => void; onDone: (m: SearchDone) => void } | undefined;
  let files: { reqId: number; resolve: (r: FileHits | undefined) => void } | undefined;
  const done = (reqId: number, error: string): SearchDone => ({ type: "searchDone", reqId, files: 0, matches: 0, truncated: false, cancelled: false, error, elapsedMs: 0 });

  function cancel() {
    if (!text) return;
    send({ type: "searchCancel", reqId: text.reqId });
    text = undefined;
  }

  return {
    text(sessionId, root, scope, q, onHits, onDone) {
      cancel();
      const reqId = ++seq;
      const old = searchUnsupported();
      if (old) return onDone(done(reqId, old));
      text = { reqId, onHits, onDone };
      send({ type: "searchText", reqId, sessionId, root, scope, query: q });
    },
    cancel,
    files(sessionId, root, query, max) {
      files?.resolve(undefined);
      const reqId = ++seq;
      const old = searchUnsupported();
      if (old) return Promise.resolve({ files: [], total: 0, truncated: false, error: old });
      return new Promise((resolve) => {
        files = { reqId, resolve };
        send({ type: "findFiles", reqId, sessionId, root, query, max });
      });
    },
    onMessage(m) {
      if (m.type === "fileHits") {
        if (files?.reqId !== m.reqId) return;
        const { resolve } = files;
        files = undefined;
        return resolve({ files: m.files, total: m.total, truncated: m.truncated, error: m.error });
      }
      if (text?.reqId !== m.reqId) return;
      if (m.type === "searchHits") return text.onHits(m.files);
      const { onDone } = text;
      text = undefined;
      onDone(m);
    },
  };
}
