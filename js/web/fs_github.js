// GitHubFS: a LibFS adapter (fs.js interface) that keeps the library in a GitHub repository, through the REST
// API from the browser. Same methods as DirFS / IdbFS: name, kind ("github"), readOnly, readBytes, readText,
// readFile, stat, exists, list, write, mkdirp, remove, copy, move.
//
//   new GitHubFS({owner, repo, branch = "main", token, apiBase = "https://api.github.com", root = "",
//                 name, queueDb = "pm-gh-queue:<owner>/<repo>:<branch>"})
//   await fs.open()      reads the repository's file list (one call: git trees, recursive) and the saved queue
//   fs.status()          {pending, online, lastError, lastSync}; fs.onStatus(fn) is told of every change
//   await fs.synced()    resolves once every queued change has reached GitHub
//
// Reading: one tree call lists every file with its blob sha and size; it is redone at most every
// REFRESH_MS when a read asks. File bytes come from GET git/blobs/{sha} (raw media type, files up to 100 MB),
// cached by sha (a blob never changes), so the 1 MB limit of the contents API's JSON never applies.
//
// Writing: write() changes the page's own view at once and appends the change to a queue kept in IndexedDB
// (so a closed tab or a lost network loses nothing), then returns. About 1 s after the last change
// (flushDelayMs) the whole queue goes to GitHub as ONE commit through the git data API (see "flushing"
// below: 5 calls, plus one per binary file). Each queued change keeps its BASE sha, the version of the file
// this device had when the change was made (so an edit made offline, or before a later refresh, is never
// sent as if it were made on the newer copy). A later change to the same path supersedes an earlier queued
// one and keeps its base. Files up to 100 MB (GitHub's blob limit).
// A file whose sha on GitHub is no longer the change's base was changed elsewhere: it is merged three ways
// (base, theirs, ours) before the commit:
//   *.marks.json   marks by id: a mark changed or added on one side only takes that side (a deletion counts
//                  as a change); changed on both, field by field, the newer edit winning a field both changed
//                  (edited/updated/modified/created time, this device on a tie); a new mark whose number is taken gets the next free one; rev is one
//                  more than the larger of the two.
//   library.json   the same way field by field, down to each paper's versions (attachments), projects, tags and
//                  mark types (this device wins a value both changed; of two times the later one stays).
//   anything else  this device's copy is sent (notes, settings, marks.md: GitHub keeps the other version in
//                  its history).
// A deletion that meets a newer version of a marks file or library.json is dropped (theirs kept). Up to 8
// tries per change.
// Offline (fetch fails, or the browser says offline, or GitHub answers 5xx) the queue waits; it is sent when
// the browser fires "online", or on a backoff timer (2 s doubling to 60 s). 401/403/404 stop the flusher with
// lastError "denied" until the page is opened again with a working token.
//
// The token is never written to the repository. setup.js keeps it in this browser's localStorage, so each
// device signs in once (one paste) and never again until the token is revoked or expires.

import { FsError, checkPath, cmpNames, readOnlyError, baseName } from "./fserror.js";
import { utf8, fromUtf8 } from "./pyjson.js";
import { parseLibJson, dumpLibJson, keysOf, assign, isFloat, markFloat, exactText, markExact } from "./store/libjson.js";

const REFRESH_MS = 5000;
const PREFETCH_PARALLEL = 8;           // parallel blob reads after a listing (browsers allow 6 or more per host over HTTP/2)
const PREFETCH_MAX = 512 * 1024;       // only small files are fetched ahead
const CACHE_MAX = 100 * 1024 * 1024;   // files kept in this browser's copy (PDFs too; GitHub's blob limit)
const BIG = 1024 * 1024;          // above this a write goes through the git data API
const MAX_TRIES = 8;

const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(String(s).replace(/\s/g, "")), (c) => c.charCodeAt(0));
const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Git's blob sha of some bytes: sha1("blob <length>\0" + bytes). */
async function gitBlobSha(bytes) {
  const head = utf8(`blob ${bytes.length}\0`), all = new Uint8Array(head.length + bytes.length);
  all.set(head); all.set(bytes, head.length);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
class Offline extends Error {}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Three-way merge of keyed entries. base/theirs/ours: Map key -> value (undefined = absent). order: keys of
 *  theirs, then ours' new ones; with ourOrder, ours' order when only ours reordered. pick(t, o, key) decides a
 *  two-sided change. Returns [[key, value]] in order. */
function merge3(base, theirs, ours, pick, ourOrder = false) {
  const [first, rest] = ourOrder && same([...theirs.keys()], [...base.keys()]) ? [ours, theirs] : [theirs, ours];
  const keys = [...first.keys()];
  for (const k of rest.keys()) if (!first.has(k)) keys.push(k);
  const out = [];
  for (const k of keys) {
    const b = base.get(k), t = theirs.get(k), o = ours.get(k);
    let v;
    if (same(o, b)) v = t;                       // only theirs changed (or nobody)
    else if (same(t, b)) v = o;                  // only ours changed
    else if (t === undefined) v = onlyOpened(b, o) ? undefined : o;             // they deleted, we changed: keep ours
    else if (o === undefined) v = onlyOpened(b, t) ? undefined : t;             // we deleted, they changed: keep theirs
    else v = pick(t, o, k);
    if (v !== undefined) out.push([k, v]);
  }
  return out;
}
const byId = (list) => new Map((Array.isArray(list) ? list : []).filter((m) => m && m.id !== undefined).map((m) => [m.id, m]));

/** Merge marks files (parsed objects) three ways by mark id; base may be null (unknown). Exported for tests. */
export function mergeMarksFiles(base, theirs, ours) {
  const stampOf = (m) => String(m.edited || m.updated || m.modified || m.created || "");
  const tm = byId(theirs?.marks), bm = byId(base?.marks);
  const out = merge3(bm, tm, byId(ours?.marks), (t, o, id) => {
    // field by field; the later edit wins a field both changed; the number stays as GitHub has it
    const m = stampOf(o) >= stampOf(t) ? mergeDicts(bm.get(id), t, o) : mergeDicts(bm.get(id), o, t);
    if (t.num !== undefined) m.num = t.num;
    return m;
  }).map(([, v]) => v);
  // a mark only ours added keeps its number unless another mark has it already
  const added = out.filter((m) => !tm.has(m.id) && !bm.has(m.id));
  const used = new Set(out.filter((m) => !added.includes(m)).map((m) => m.num));
  let next = out.reduce((a, m) => Math.max(a, Number(m.num) || 0), 0);
  for (const m of added) { if (used.has(m.num)) m.num = ++next; used.add(m.num); }
  const rev = Math.max(Number(theirs?.rev) || 0, Number(ours?.rev) || 0) + 1;
  return { ...theirs, ...ours, marks: out, rev };
}

/** Merge library.json three ways, field by field down to single attachments, so a save made on an old copy only
 *  brings its own changes and an entry added elsewhere stays. Unknown base (null): nothing is taken as deleted.
 *  Ours wins a value both sides changed; of two times the later one stays. */
export function mergeLibraryFiles(base, theirs, ours) {
  return mergeDicts(base, theirs, ours);
}
/** A paper that was only looked at since is no change that brings it back. */
const onlyOpened = (b, x) => isDict(b) && isDict(x) && "opened" in x && same({ ...b, opened: 0 }, { ...x, opened: 0 });
const isDict = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const TIMES = new Set(["opened", "modified", "savedAt"]);
const idOf = (m) => (isDict(m) ? m.key ?? m.id : undefined);
const keyed = (list) => list.every((m) => idOf(m) !== undefined) && new Set(list.map(idOf)).size === list.length;
const texts = (list) => list.every((m) => typeof m === "string");
const list3 = (b, t, o, idf, pick) => {
  const map = (l) => new Map((Array.isArray(l) ? l : []).map((m) => [idf(m), m]));
  return merge3(map(b), map(t), map(o), pick, true).map(([, v]) => v);
};
function mergeDicts(base, theirs, ours) {
  const b = isDict(base) ? base : {}, out = {};
  const asMap = (d) => new Map(keysOf(d).map((k) => [k, d[k]]));
  for (const [k, v] of merge3(asMap(b), asMap(theirs), asMap(ours), (t, o, key) => mergeValues(b[key], t, o, key), true)) {
    assign(out, k, v);
    if ([ours, theirs].some((d) => d[k] === v && isFloat(d, k))) markFloat(out, k);
    const digits = [ours, theirs].map((d) => d[k] === v && exactText(d, k)).find(Boolean);
    if (digits) markExact(out, k, digits);
  }
  // the version shown first has to be one that is still there
  const has = (k) => out.attachments.some((a) => a && a.key === k);
  if (Array.isArray(out.attachments) && out.primary && !has(out.primary)) {
    const p = [theirs.primary, ours.primary, b.primary].find(has);
    if (p) out.primary = p;
  }
  return out;
}
function mergeValues(b, t, o, key) {
  if (isDict(t) && isDict(o)) return mergeDicts(b, t, o);
  if (Array.isArray(t) && Array.isArray(o)) {
    if (keyed(t) && keyed(o)) return list3(b, t, o, idOf, (x, y, id) => mergeDicts((Array.isArray(b) ? b : []).find((m) => idOf(m) === id), x, y));
    if (texts(t) && texts(o)) return list3(b, t, o, (m) => m, (x, y) => y);
  }
  if (TIMES.has(key) && typeof t === "string" && typeof o === "string") return t > o ? t : o;
  return o;
}

export class GitHubFS {
  constructor({ owner, repo, branch = "main", token, apiBase = "https://api.github.com", root = "", name, queueDb, flushDelayMs = 1000 } = {}) {
    if (!owner || !repo) throw new FsError("A GitHub library needs an owner and a repository.", { code: "invalid" });
    this.owner = owner; this.repo = repo; this.branch = branch; this.token = token || "";
    this.apiBase = apiBase.replace(/\/+$/, "");
    this.root = root.replace(/^\/+|\/+$/g, "");
    this.name = name || `${owner}/${repo}`;
    this.kind = "github";
    this.readOnly = false;
    this.queueDb = queueDb || `pm-gh-queue:${owner}/${repo}:${branch}`;
    this.remote = new Map();   // path -> {sha, size} as GitHub has it (last tree or our own PUTs)
    this.view = new Map();     // path -> {sha?|local, size, mtime}: what the page sees (remote + queue)
    this.dirs = new Set();     // folders made with mkdirp that hold no file yet
    this.cache = new Map();    // blob sha -> Uint8Array
    this._inflight = new Map(); // blob sha -> Promise of its bytes, while a request is on its way
    this.cacheDb = `pm-gh-cache:${owner}/${repo}:${branch}`; // this browser's copy: file list and blobs by sha
    this._there = new Set();         // shas of blobs GitHub has: in a file list, or sent before
    this.headCommit = null;     // the branch commit the file list was read at
    this.served = new Map();   // path -> what the page last read: {sha, data?} or {local: queued change id}
    this.queue = [];           // [{id, op: "put"|"del", path, data?}], oldest first; mirrored in IndexedDB
    this.loadedAt = 0;
    this._refreshP = null;
    this._flushP = null;
    this._timer = null;
    this._backoff = 2000;
    this._listeners = new Set();
    this.state = { pending: 0, online: true, lastError: "", lastSync: null, conflictsMerged: 0 };
    this.stats = { calls: 0 };
    this._onOnline = () => this.kick();
    this.flushDelayMs = flushDelayMs;
  }

  // ---- status ----------------------------------------------------------------------------------
  status() { return { ...this.state, pending: this.queue.length }; }
  onStatus(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit(patch = {}) {
    Object.assign(this.state, patch);
    const s = this.status();
    for (const fn of this._listeners) { try { fn(s); } catch (_) {} }
  }

  // ---- HTTP ------------------------------------------------------------------------------------
  async _call(method, path, { body, raw = false, okStatuses = [] } = {}) {
    if (globalThis.navigator && navigator.onLine === false) throw new Offline("offline");
    const headers = { Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let r;
    this.stats.calls++;
    try {
      // no-store: GitHub's answers carry max-age=60, and a cached tree would hide another device's change
      r = await fetch(`${this.apiBase}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/${path}`,
        { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store", credentials: "omit" });
    } catch (e) {
      throw new Offline((e && e.message) || "network error");
    }
    if (r.status >= 500) throw new Offline(`GitHub answered ${r.status}`);
    if (!r.ok && !okStatuses.includes(r.status)) {
      let msg = "";
      try { msg = (await r.json()).message || ""; } catch (_) {}
      throw new HttpError(r.status, msg || `GitHub answered ${r.status}`);
    }
    if (!r.ok) return null;
    if (raw) return new Uint8Array(await r.arrayBuffer());
    return r.status === 204 ? null : r.json().catch(() => null);
  }
  _full(p) { return this.root ? `${this.root}/${p}` : p; }

  // ---- open, refresh ---------------------------------------------------------------------------
  async open() {
    this.state.lastError = "";
    await this._loadQueue();
    // A saved copy opens the library at once; GitHub is checked in the background (one call if nothing changed).
    const saved = await this._cget("meta", "tree").catch(() => null);
    if (saved && saved.remote) {
      this.remote = new Map(saved.remote); this.headCommit = saved.commit; this.loadedAt = Date.now();
      this._rebuildView();
      this.refresh(true).catch(() => this._emit({ online: false }));
      if (globalThis.addEventListener) globalThis.addEventListener("online", this._onOnline);
      this.kick();
      return this;
    }
    try { await this.refresh(true); }
    catch (e) { if (!(e instanceof Offline)) throw this._fsErr(e, ""); this._rebuildView(); this._emit({ online: false }); }
    if (globalThis.addEventListener) globalThis.addEventListener("online", this._onOnline);
    this.kick();
    return this;
  }
  close() {
    if (globalThis.removeEventListener) globalThis.removeEventListener("online", this._onOnline);
    clearTimeout(this._timer);
  }

  /** Re-read the file list (one call), at most every REFRESH_MS unless forced. */
  refresh(force = false) {
    if (!force && Date.now() - this.loadedAt < REFRESH_MS) return Promise.resolve();
    if (this._refreshP) return this._refreshP;
    this._refreshP = (async () => {
      try {
        const ref = await this._call("GET", `git/ref/heads/${encodeURIComponent(this.branch)}`);
        const commit = ref.object && ref.object.sha;
        if (commit && commit === this.headCommit) { this.loadedAt = Date.now(); this._emit({ online: true }); return; }
        const j = await this._call("GET", `git/trees/${commit || encodeURIComponent(this.branch)}?recursive=1`);
        const pre = this.root ? this.root + "/" : "";
        const remote = new Map();
        for (const e of j.tree || []) {
          if (e.type !== "blob" || !e.path.startsWith(pre)) continue;
          remote.set(e.path.slice(pre.length), { sha: e.sha, size: e.size });
        }
        if (j.truncated) console.warn("Fermivie GitHub: the file list was truncated by GitHub (over 100,000 files).");
        this.remote = remote;
        this.headCommit = commit || null;
        this.loadedAt = Date.now();
        this._cput("meta", "tree", { commit: this.headCommit, remote: [...remote] }).catch(() => {});
        this._rebuildView();
        this._prefetch();
        this._emit({ online: true });
        this._changed();
      } finally { this._refreshP = null; }
    })();
    return this._refreshP;
  }
  /** The list now holds a commit made elsewhere: the app reads the library again (app.js). */
  _changed() { if (globalThis.dispatchEvent && globalThis.Event) globalThis.dispatchEvent(new Event("fermivie-library-changed")); }
  /** Asks GitHub for the newest list. -> false when it can't be reached */
  async latest() {
    try { await this.refresh(true); return true; } catch (e) { if (e instanceof Offline) return false; throw this._fsErr(e, ""); }
  }
  // the view = GitHub's files, then every queued change on top, in order
  _rebuildView() {
    const old = this.view, view = new Map();
    for (const [p, r] of this.remote) {
      const o = old.get(p);
      view.set(p, { sha: r.sha, size: r.size, mtime: o && o.sha === r.sha ? o.mtime : Date.now() });
    }
    for (const q of this.queue) {
      if (q.op === "put") view.set(q.path, { local: q.id, size: q.data.length, mtime: q.mtime });
      else view.delete(q.path);
    }
    this.view = view;
  }
  async _fresh() {
    try { await this.refresh(); } catch (e) { if (!(e instanceof Offline)) throw this._fsErr(e, ""); }
  }

  // ---- this browser's copy (IndexedDB "pm-gh-cache:...": store "meta" holds the file list, "blobs" file bytes by sha)
  _cdb() {
    if (!this._cdbP) {
      this._cdbP = new Promise((res, rej) => {
        if (!globalThis.indexedDB) return rej(new Error("no IndexedDB"));
        const r = indexedDB.open(this.cacheDb, 1);
        r.onupgradeneeded = () => { r.result.createObjectStore("meta"); r.result.createObjectStore("blobs"); };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return this._cdbP;
  }
  async _cget(store, key) {
    const db = await this._cdb();
    return new Promise((res, rej) => {
      const q = db.transaction(store, "readonly").objectStore(store).get(key);
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
  }
  async _cput(store, key, val) {
    const db = await this._cdb();
    return new Promise((res, rej) => {
      const tx = db.transaction(store, "readwrite"); tx.objectStore(store).put(val, key);
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
  }

  // ---- the saved queue (IndexedDB, store "ops", key = increasing id) ----------------------------
  _db() {
    if (!this._dbP) {
      this._dbP = new Promise((res, rej) => {
        const r = indexedDB.open(this.queueDb, 1);
        r.onupgradeneeded = () => r.result.createObjectStore("ops", { keyPath: "id" });
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return this._dbP;
  }
  async _idb(mode, fn) {
    const db = await this._db();
    return new Promise((res, rej) => {
      const tx = db.transaction("ops", mode);
      const req = fn(tx.objectStore("ops"));
      tx.oncomplete = () => res(req ? req.result : undefined);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  }
  async _loadQueue() {
    const ops = (await this._idb("readonly", (s) => s.getAll())) || [];
    ops.sort((a, b) => a.id - b.id);
    this.queue = ops;
    this._seq = ops.length ? ops[ops.length - 1].id : 0;
  }
  async _enqueue(op) {
    // the version this change was made on: an earlier queued change to the path passes its base on
    const prev = [...this.queue].reverse().find((q) => q.path === op.path);
    const seen = this.served.get(op.path);
    if (prev) { op.base = prev.base; if (prev.baseData) op.baseData = prev.baseData; }
    else if (seen && seen.sha !== undefined) { op.base = seen.sha; if (seen.data) op.baseData = seen.data; }
    else op.base = this.remote.get(op.path)?.sha || null;
    op.id = Math.max(this._seq || 0, Date.now() * 1000) + 1;
    this._seq = op.id;
    op.mtime = Date.now();
    await this._idb("readwrite", (s) => s.put(op));
    this.queue.push(op);
    if (op.op === "put") this.view.set(op.path, { local: op.id, size: op.data.length, mtime: op.mtime });
    else this.view.delete(op.path);
    this._emit();
    if (!this._flushP) this._schedule();
  }
  async _dequeue(op) {
    await this._idb("readwrite", (s) => s.delete(op.id));
    this.queue = this.queue.filter((q) => q.id !== op.id);
  }

  // ---- flushing --------------------------------------------------------------------------------
  // A change waits flushDelayMs (1 s) for more; then everything queued goes to GitHub as ONE commit:
  //   GET git/ref/heads/<branch>         the branch head        } skipped when the head is still the commit
  //   GET git/trees/<head>?recursive=1   every file's sha there } this device made last (one device saving)
  //   (POST git/blobs                    only for a file that is not UTF-8 text, e.g. a PDF)
  //   POST git/trees {base_tree, tree}   the changed files (text inline), deletions as sha null
  //   POST git/commits {tree, parents}   one commit
  //   PATCH git/refs/heads/<branch>      move the branch, fast-forward only
  // A file whose sha on GitHub is not the change's base was changed elsewhere: it is merged three ways first
  // (see the top of this file). If the branch moved before the PATCH (422), all of it is redone on the new head.

  /** Send the queue now (joins a flush that is running). */
  kick() {
    clearTimeout(this._timer);
    this._timer = null;
    if (!this._flushP) {
      this._flushP = this._flush().finally(() => {
        this._flushP = null;
        if (this.queue.length && !this._timer && !this.state.lastError) this._schedule();
      });
    }
    return this._flushP;
  }
  /** Send the queue after flushDelayMs, so quick edits go as one commit. */
  _schedule(ms = this.flushDelayMs) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => { this._timer = null; this.kick(); }, ms);
  }
  /** Resolves when the queue is empty (waits for the delay; never sends early); rejects if the flusher stopped for a reason other than the network. */
  async synced() {
    for (;;) {
      if (!this.queue.length) return;
      if (this.state.lastError && this.state.lastError !== "offline") throw new Error(this.state.lastError);
      if (!this._flushP && !this._timer) this._schedule();
      await sleep(50);
    }
  }
  async _flush() {
    const lock = globalThis.navigator?.locks;
    const run = () => this._flushUnlocked();
    return lock && typeof lock.request === "function" ? lock.request(`pm-gh-flush:${this.queueDb}`, run) : run();
  }
  async _flushUnlocked() {
    if (!this.queue.length) return;
    try {
      await this._commitBatch();
      this._backoff = 2000;
      this._emit({ online: true, lastError: "", lastSync: new Date().toISOString() });
    } catch (e) {
      if (e instanceof Offline) {
        this._emit({ online: false, lastError: "offline" });
        this._schedule(this._backoff);
        this._backoff = Math.min(this._backoff * 2, 60000);
        return;
      }
      const denied = e.status === 401 || e.status === 403 || e.status === 404;
      this._emit({ lastError: denied ? "denied" : (e.message || String(e)) });
      console.warn("Fermivie GitHub: changes could not be saved:", e);
      if (denied && globalThis.dispatchEvent && globalThis.Event) globalThis.dispatchEvent(new Event("fermivie-save-refused"));
      if (!denied) setTimeout(() => { this.state.lastError = ""; this.kick(); }, 30000);
    }
  }
  async _commitBatch() {
    const batch = this.queue.slice();
    // the last change per path is sent; the earlier ones are in it (it inherited their base)
    const last = new Map();
    for (const op of batch) last.set(op.path, op);
    const ops = [...last.values()];
    const dataOf = new Map(ops.map((op) => [op, op.data])), there = this._there;
    let fast = false;
    for (let tries = 0; tries < MAX_TRIES; tries++) {
      // fast path: the head this device committed last is still the head (one device saving): no reads, 3 calls.
      // If another device moved the branch, the PATCH fails and the next round reads the new head.
      let head, tj, theirs = new Map();
      fast = tries === 0 && !!(this._head && this._headTreeFiles);
      if (fast) {
        head = this._head;
        tj = { sha: this._headTree };
        theirs = new Map(this._headTreeFiles);
      } else {
        const ref = await this._call("GET", `git/ref/heads/${encodeURIComponent(this.branch)}`);
        head = ref.object.sha;
        tj = await this._call("GET", `git/trees/${head}?recursive=1`);
        for (const e of tj.tree || []) if (e.type === "blob") theirs.set(e.path, { sha: e.sha, size: e.size });
      }
      const parse = async (s) => (s ? parseLibJson(fromUtf8(await this._blob(s))) : null);
      const entries = [], skip = new Set();
      for (const { sha } of theirs.values()) there.add(sha);
      for (const op of ops) {
        const full = this._full(op.path), cur = theirs.get(full), curSha = cur ? cur.sha : null;
        const baseSha = op.base !== undefined ? op.base : (this.remote.get(op.path)?.sha || null);
        const merger = this._mergerFor(op.path);
        if (op.op === "del") {
          if (!cur) { skip.add(op); continue; }
          if (curSha !== baseSha && merger) { skip.add(op); continue; }   // changed elsewhere: keep the newer copy
          entries.push({ path: full, mode: "100644", type: "blob", sha: null });
          continue;
        }
        let data = op.data;
        if (cur && (curSha !== baseSha || op.baseData) && merger) {
          try {
            const base = op.baseData ? parseLibJson(fromUtf8(op.baseData)) : await parse(baseSha).catch(() => null);
            data = dumpLibJson(merger(base, await parse(curSha), parseLibJson(fromUtf8(op.data))));
            this.state.conflictsMerged++;
          } catch (err) { if (err instanceof Offline) throw err; console.warn("Fermivie GitHub: couldn't merge, keeping this device's copy", op.path, err); }
        }
        dataOf.set(op, data);
        let text = null;
        if (data.length <= BIG) { try { text = fromUtf8(data); } catch (_) { text = null; } }
        if (text !== null) entries.push({ path: full, mode: "100644", type: "blob", content: text });
        else {
          const sha = await gitBlobSha(data);         // a moved file, or a second try: GitHub has it already
          if (!there.has(sha)) { await this._call("POST", "git/blobs", { body: { content: b64(data), encoding: "base64" } }); there.add(sha); }
          entries.push({ path: full, mode: "100644", type: "blob", sha });
        }
      }
      await this._keepFiles(ops, dataOf, theirs, entries, skip);
      let newHead = head, newTree = tj.sha;
      if (entries.length) {
        const tree = await this._call("POST", "git/trees", { body: { base_tree: tj.sha, tree: entries } });
        const n = entries.length;
        const c = await this._call("POST", "git/commits", { body: { message: n === 1 ? `Fermivie: ${entries[0].path}` : `Fermivie: ${n} files`,
          tree: tree.sha, parents: [head] } });
        try {
          await this._call("PATCH", `git/refs/heads/${encodeURIComponent(this.branch)}`, { body: { sha: c.sha, force: false } });
          newHead = c.sha; newTree = tree.sha;
        } catch (e) {
          if (e instanceof HttpError && (e.status === 422 || e.status === 409)) {   // the branch moved: redo on the new head
            this._head = null;
            if (tries > 0) await sleep(50 + Math.random() * 200 * tries);
            continue;
          }
          throw e;
        }
      }
      // landed: GitHub's list as of this commit, our changes in it
      const pre = this.root ? this.root + "/" : "";
      const remote = new Map();
      for (const [p, v] of theirs) if (p.startsWith(pre)) remote.set(p.slice(pre.length), v);
      for (const op of ops) {
        if (skip.has(op) && op.op === "put") continue;
        if (op.op === "del") { if (!skip.has(op)) remote.delete(op.path); continue; }
        const data = dataOf.get(op);
        remote.set(op.path, { sha: await gitBlobSha(data), size: data.length });
      }
      this.remote = remote;
      this.loadedAt = Date.now();
      this._head = newHead; this._headTree = newTree;
      this._headTreeFiles = new Map([...theirs].filter(([p]) => !p.startsWith(pre)));
      for (const [p, v] of remote) this._headTreeFiles.set(pre + p, v);
      for (const op of ops) if (op.op === "put") await this._landed(op, this.remote.get(op.path).sha, dataOf.get(op));
      this.headCommit = newHead;   // this browser's copy follows our own commit, so a reopen starts from it
      this._cput("meta", "tree", { commit: newHead, remote: [...this.remote] }).catch(() => {});
      for (const op of batch) await this._dequeue(op);
      this._rebuildView();
      if (!fast) this._changed();
      this.stats.commits = (this.stats.commits || 0) + (entries.length ? 1 : 0);
      return;
    }
    throw new Error(`Gave up saving after ${MAX_TRIES} tries: the branch kept moving.`);
  }
  /** One side deleted a paper and the other changed it: it stays, so its files stay too. */
  async _keepFiles(ops, dataOf, theirs, entries, skip) {
    const op = ops.find((o) => o.path === "library.json" && o.op === "put");
    if (!op || dataOf.get(op) === op.data) return;                      // nothing was merged
    const items = parseLibJson(fromUtf8(dataOf.get(op))).items || {}, ours = parseLibJson(fromUtf8(op.data)).items || {};
    const stays = (path) => { const [top, key] = path.split("/"); return top === "items" && key in items && key; };
    for (const o of ops) {                                               // deleted here
      if (o.op !== "del" || !stays(o.path) || stays(o.path) in ours || skip.has(o)) continue;
      skip.add(o);
      entries.splice(entries.findIndex((e) => e.path === this._full(o.path)), 1);
    }
    const here = (p) => p.slice(this.root ? this.root.length + 1 : 0), written = new Set(ops.map((o) => o.path)), kept = new Set(), away = new Map();
    for (const full of theirs.keys()) {                                  // deleted there: its files lie in _deleted/<time>_<key>/
      const [top, folder, ...rest] = here(full).split("/"), key = /^\d+_\d+_(.+?)(?:_\d+)?$/.exec(folder)?.[1];
      if (top === "items" && !written.has(here(full))) kept.add(folder);
      if (top === "_deleted" && key in items && key in ours && rest.join("/") !== "item.json") away.set(`items/${key}/${rest.join("/")}`, theirs.get(full));      // the latest folder comes last
    }
    for (const [path, { sha, size }] of away) {
      if (kept.has(path.split("/")[1]) || written.has(path)) continue;
      entries.push({ path: this._full(path), mode: "100644", type: "blob", sha });
      theirs.set(this._full(path), { sha, size });
    }
  }
  // Later changes to the same path, queued while this one was on its way, were made on top of this one: their
  // base becomes the landed sha, and if the landed copy was a merge, the merge is carried into them.
  async _landed(op, sha, bytes) {
    this.remote.set(op.path, { sha, size: bytes.length });
    this.cache.set(sha, bytes);
    if (bytes.length <= CACHE_MAX) this._cput("blobs", sha, bytes).catch(() => {});
    const v = this.view.get(op.path);
    if (v && v.local === op.id) this.view.set(op.path, { sha, size: bytes.length, mtime: bytes === op.data ? v.mtime : Date.now() });
    const sv = this.served.get(op.path);
    if (sv && sv.local === op.id) this.served.set(op.path, bytes === op.data ? { sha } : { sha, data: op.data });
    const merger = this._mergerFor(op.path);
    for (const q of this.queue) {
      if (q === op || q.path !== op.path) continue;
      q.base = sha;
      delete q.baseData;
      if (q.op === "put" && bytes !== op.data && merger) {
        try {
          q.data = dumpLibJson(merger(parseLibJson(fromUtf8(op.data)), parseLibJson(fromUtf8(bytes)), parseLibJson(fromUtf8(q.data))));
          const lv = this.view.get(q.path);
          if (lv && lv.local === q.id) this.view.set(q.path, { local: q.id, size: q.data.length, mtime: Date.now() });
        } catch (err) { console.warn("Fermivie GitHub: couldn't carry a merge forward", q.path, err); }
      }
      await this._idb("readwrite", (st) => st.put(q));
    }
  }
  _mergerFor(path) {
    return /\.marks\.json$/.test(path) ? mergeMarksFiles : path === "library.json" ? mergeLibraryFiles : null;
  }
  // ---- reading ---------------------------------------------------------------------------------
  _blob(sha) {
    if (this.cache.has(sha)) return Promise.resolve(this.cache.get(sha));
    // one request per blob, shared: the app reads files one after another, and a prefetch may already be on its way
    if (this._inflight.has(sha)) return this._inflight.get(sha);
    const p = this._cget("blobs", sha).catch(() => null)
      .then((kept) => kept ? new Uint8Array(kept) : this._call("GET", `git/blobs/${sha}`, { raw: true }).then((bytes) => {
        if (bytes.length <= CACHE_MAX) this._cput("blobs", sha, bytes).catch(() => {});
        return bytes;
      }))
      .then((bytes) => { this.cache.set(sha, bytes); return bytes; })
      .finally(() => this._inflight.delete(sha));
    this._inflight.set(sha, p);
    return p;
  }
  /** Fetch the small JSON files (library.json, marks, settings) in parallel after a file listing. The app reads them
   *  one after another at startup, about 0.4 s each on real GitHub (37 files took 15 s, Dec 20), so it waited with a
   *  blank list. Old copies under history/ and _deleted/ are skipped. */
  _prefetch() {
    const todo = [];
    for (const [p, r] of this.remote) {
      if (!/\.json$/.test(p) || /^(history|_deleted)\//.test(p) || r.size > PREFETCH_MAX || this.cache.has(r.sha)) continue;
      todo.push(r.sha);
    }
    let i = 0;
    const worker = async () => { while (i < todo.length) { const sha = todo[i++]; try { await this._blob(sha); } catch (_) {} } };
    for (let k = 0; k < PREFETCH_PARALLEL; k++) worker();
  }
  _isDir(p) {
    if (this.dirs.has(p)) return true;
    const pre = p + "/";
    for (const k of this.view.keys()) if (k.startsWith(pre)) return true;
    for (const d of this.dirs) if (d.startsWith(pre)) return true;
    return false;
  }
  _fsErr(e, path) {
    if (e instanceof FsError) return e;
    if (e instanceof Offline) return new FsError("GitHub can't be reached right now.", { code: "io", path, cause: e });
    if (e.status === 401 || e.status === 403) return new FsError("GitHub refused the token. Paste a new one to continue.", { code: "denied", path, cause: e });
    if (e.status === 404) return new FsError("GitHub can't find that repository, or the token can't see it.", { code: "denied", path, cause: e });
    return new FsError(e.message || String(e), { code: "io", path, cause: e });
  }

  async readBytes(path, note = true) {
    const p = checkPath(path).join("/");
    await this._fresh();
    const v = this.view.get(p);
    if (!v) {
      if (this._isDir(p)) throw new FsError("Is a folder", { code: "is-dir", path });
      return null;
    }
    if (v.local) {
      const q = this.queue.find((x) => x.id === v.local);
      if (q) { if (note) this.served.set(p, { local: q.id }); return q.data.slice(); }
    }
    try {
      const b = await this._blob(v.sha);
      if (note) this.served.set(p, { sha: v.sha });
      return b.slice();
    } catch (e) {
      // offline and GitHub has a newer copy this device never read: give the copy it read last (its changes
      // are then sent against that version and merged)
      const sv = this.served.get(p);
      const old = sv && (sv.data || (sv.sha && this.cache.get(sv.sha)));
      if (e instanceof Offline && old) return old.slice();
      throw this._fsErr(e, path);
    }
  }
  async readText(path) {
    const b = await this.readBytes(path);
    if (b === null) return null;
    try { return fromUtf8(b); } catch (e) { throw new FsError(e.message, { code: "decode", path, cause: e }); }
  }
  async readFile(path) {
    const b = await this.readBytes(path);
    if (b === null) return null;
    const name = baseName(path), v = this.view.get(checkPath(path).join("/"));
    const type = /\.pdf$/i.test(name) ? "application/pdf" : /\.json$/i.test(name) ? "application/json" : "";
    return new File([b], name, { type, lastModified: v ? v.mtime : Date.now() });
  }
  async stat(path) {
    const segs = checkPath(path, { allowRoot: true });
    if (!segs.length) return { size: 0, mtime: 0, kind: "dir" };
    await this._fresh();
    const p = segs.join("/"), v = this.view.get(p);
    if (v) return { size: v.size, mtime: v.mtime, kind: "file" };
    return this._isDir(p) ? { size: 0, mtime: 0, kind: "dir" } : null;
  }
  async exists(path) { return (await this.stat(path)) !== null; }
  async list(dir) {
    const p = checkPath(dir, { allowRoot: true }).join("/");
    await this._fresh();
    const pre = p ? p + "/" : "";
    const kinds = new Map();
    const add = (k, isFile) => {
      if (!k.startsWith(pre)) return;
      const rest = k.slice(pre.length), i = rest.indexOf("/");
      if (!rest) return;
      if (i < 0) { if (!kinds.has(rest)) kinds.set(rest, isFile ? "file" : "dir"); } else kinds.set(rest.slice(0, i), "dir");
    };
    for (const k of this.view.keys()) add(k, true);
    for (const d of this.dirs) add(d, false);
    return [...kinds].map(([name, kind]) => ({ name, kind })).sort(cmpNames);
  }

  // ---- writing ---------------------------------------------------------------------------------
  async _bytesOf(data, path) {
    if (typeof data === "string") {
      try { return utf8(data); } catch (e) { throw new FsError(e.message, { code: "encode", path, cause: e }); }
    }
    if (data instanceof Uint8Array) return data.slice();
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    if (typeof Blob !== "undefined" && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
    throw new FsError("write() needs bytes, a string or a Blob", { code: "invalid", path });
  }
  _noFileOnTheWay(segs, path, self = false) {
    const n = self ? segs.length : segs.length - 1;
    for (let i = 1; i <= n; i++) if (this.view.has(segs.slice(0, i).join("/"))) throw new FsError("Not a folder", { code: "not-dir", path });
  }
  async write(path, data) {
    if (this.readOnly) throw readOnlyError(path);
    const segs = checkPath(path), p = segs.join("/");
    const bytes = await this._bytesOf(data, path);
    this._noFileOnTheWay(segs, path);
    if (this._isDir(p)) throw new FsError("Is a folder", { code: "is-dir", path });
    await this._enqueue({ op: "put", path: p, data: bytes });
  }
  async mkdirp(dir) {
    if (this.readOnly) throw readOnlyError(dir);
    const segs = checkPath(dir, { allowRoot: true });
    if (!segs.length) return;
    this._noFileOnTheWay(segs, dir, true);
    this.dirs.add(segs.join("/"));   // git has no empty folders: this one lives in the page until a file lands in it
  }
  async remove(path, { recursive = false } = {}) {
    if (this.readOnly) throw readOnlyError(path);
    const p = checkPath(path).join("/");
    await this._fresh();
    if (this.view.has(p)) { await this._enqueue({ op: "del", path: p }); return; }
    if (!this._isDir(p)) return;
    const pre = p + "/", inside = [...this.view.keys()].filter((k) => k.startsWith(pre));
    if (inside.length && !recursive) throw new FsError("Folder is not empty", { code: "not-empty", path });
    for (const k of inside) await this._enqueue({ op: "del", path: k });
    for (const d of [...this.dirs]) if (d === p || d.startsWith(pre)) this.dirs.delete(d);
  }
  async copy(src, dst) {
    if (this.readOnly) throw readOnlyError(dst);
    checkPath(dst);
    // a backup copy is not the page's own read: the version its next save is based on stays the one it read
    const b = await this.readBytes(src, false);
    if (b === null) throw new FsError("No such file", { code: "not-found", path: src });
    await this.write(dst, b);
  }
  async move(src, dst) {
    if (this.readOnly) throw readOnlyError(dst);
    const a = checkPath(src).join("/"), b = checkPath(dst).join("/");
    await this._fresh();
    if (a === b) { if (!this.view.has(a) && !this._isDir(a)) throw new FsError("No such file or folder", { code: "not-found", path: src }); return; }
    if (this.view.has(a)) {
      if (this._isDir(b)) throw new FsError("Is a folder", { code: "is-dir", path: dst });
      await this.write(b, await this.readBytes(a));
      await this._enqueue({ op: "del", path: a });
      return;
    }
    if (!this._isDir(a)) throw new FsError("No such file or folder", { code: "not-found", path: src });
    if (b.startsWith(a + "/")) throw new FsError("Can't move a folder into itself", { code: "invalid", path: dst });
    if (this.view.has(b) || this._isDir(b)) throw new FsError("Already exists", { code: "exists", path: dst });
    const pre = a + "/";
    for (const k of [...this.view.keys()].filter((x) => x.startsWith(pre))) {
      await this.write(b + k.slice(a.length), await this.readBytes(k));
      await this._enqueue({ op: "del", path: k });
    }
    for (const d of [...this.dirs]) if (d === a || d.startsWith(pre)) { this.dirs.delete(d); this.dirs.add(b + d.slice(a.length)); }
  }
}
