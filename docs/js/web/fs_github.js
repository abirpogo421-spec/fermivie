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
// below: 5 calls, plus one per binary file). Files up to 100 MB (GitHub's blob limit).
// A queued change to a file that can be merged keeps the copy the page made it on (`made`) beside the new one
// (`data`): the two together say what was done. What the page sees, and what a save sends, is always the same
// sum: GitHub's newest copy with the queued changes done to it in order (_sum). So nothing has to be rewritten
// when a save lands or another device saves. Where GitHub's copy is still the one a change was made on, the
// sum is the new copy as it is; else it is a merge of three (made, theirs, ours):
//   *.marks.json   marks by id: a mark changed or added on one side only takes that side (a deletion counts
//                  as a change); changed on both, field by field, the newer edit winning a field both changed
//                  (edited/updated/modified/created time, this device on a tie); a new mark whose number is taken gets the next free one; rev is one
//                  more than the larger of the two.
//   library.json   the same way field by field, down to each paper's versions (attachments), projects, tags and
//                  mark types (this device wins a value both changed; of two times the later one stays).
//   anything else  this device's copy is sent (notes, settings, marks.md: GitHub keeps the other version in
//                  its history).
// A later change to any other file supersedes an earlier queued one.
// A deletion that meets a newer version of a marks file or library.json is dropped (theirs kept). Up to 8
// tries per change.
// A save whose answer never came may have landed: the next one first asks GitHub whether its commit is in the
// branch, and then does not do its changes again (_sent, _arrived).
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
const equal = (a, b) => a === b || (a.length === b.length && a.every((x, i) => x === b[i]));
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
  // a number GitHub's copy gave a mark is no change of the mark
  const tm = byId(theirs?.marks), as = (list) => new Map([...byId(list)].map(([id, m]) => [id, tm.get(id)?.num !== undefined ? { ...m, num: tm.get(id).num } : m]));
  const bm = as(base?.marks);
  const out = merge3(bm, tm, as(ours?.marks), (t, o, id) => {
    // field by field; the later edit wins a field both changed; the number stays as GitHub has it
    const m = stampOf(o) >= stampOf(t) ? mergeDicts(bm.get(id), t, o) : mergeDicts(bm.get(id), o, t);
    if (t.num !== undefined) m.num = t.num;
    return m;
  }).map(([, v]) => v);
  // a mark GitHub's copy does not have keeps its number unless another mark has it already
  const added = out.filter((m) => !tm.has(m.id));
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

/** What GitHub no longer has and this device deleted too stays away: only its own earlier changes brought it back. */
function leave(all, was, ours, there) {
  const gone = (now, before, theirs) => (k) => before && k in before && !(k in (now || {})) && !(k in (theirs || {}));
  const ids = (x) => Object.fromEntries(byId(x?.marks));
  if (isDict(all.items)) { const out = gone(ours?.items, was?.items, there?.items); for (const k of Object.keys(all.items)) if (out(k)) delete all.items[k]; }
  if (Array.isArray(all.marks)) { const out = gone(ids(ours), ids(was), ids(there)); all.marks = all.marks.filter((m) => !out(m.id)); }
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
    this.served = new Map();   // path -> the copy the page holds, read or written last: its bytes for a file that can be merged, else its sha
    this._sums = new Map();    // path -> {of, data}: the last sum of _sum(), `of` names what went into it
    this._landings = 0;        // saves of this page that reached GitHub
    this.queue = [];           // [{id, op: "put"|"del", path, data?, made?}], oldest first; mirrored in IndexedDB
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
        const landings = this._landings;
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
        if (landings !== this._landings) return;       // a save of this page landed meanwhile: its list is the newer one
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
  /** GitHub's copy (`start`: bytes, or null) with these queued changes to the file done to it. -> bytes, or null for no file */
  async _sum(path, start, ops, sending = false) {
    const merger = this._mergerFor(path);
    let now = start;
    for (const q of ops) {
      if (!merger) { now = q.op === "put" ? q.data : null; continue; }
      const made = q.made !== undefined ? q.made : q.base ? await this._blob(q.base).catch((err) => { if (sending && err instanceof Offline) throw err; return null; }) : null;
      if (q.op === "del") { if (!now || !made || equal(now, made)) now = null; continue; }          // changed elsewhere: the newer copy stays
      if (!now || equal(now, q.data) || (made && equal(now, made))) { now = q.data; continue; }
      try {
        const read = (x) => x && parseLibJson(fromUtf8(x)), was = read(made), ours = read(q.data), all = merger(was, read(now), ours);
        if (q !== ops[0]) leave(all, was, ours, read(start));
        now = dumpLibJson(all); this.state.conflictsMerged++;
      }
      catch (err) { console.warn("Fermivie GitHub: couldn't merge, keeping this device's copy", path, err); now = q.data; }
    }
    return now;
  }
  /** What the page sees of a file with queued changes. */
  async _seen(path) {
    for (;;) {
      const ops = this.queue.filter((q) => q.path === path), sha = this.remote.get(path)?.sha, of = [sha, ...ops.map((q) => q.id)].join();
      if (this._sums.get(path)?.of === of) return this._sums.get(path).data;
      let start = null, known = true;
      if (sha && this._mergerFor(path)) {
        try { start = await this._blob(sha); }
        catch (err) { if (!(err instanceof Offline) || !ops.length) throw err; start = ops[0].made ?? null; known = false; }      // not read yet, and offline
      }
      const data = await this._sum(path, start, ops);
      if (this.remote.get(path)?.sha !== sha || of !== [sha, ...this.queue.filter((q) => q.path === path).map((q) => q.id)].join()) continue;      // something came or went meanwhile
      if (known) this._sums.set(path, { of, data });
      return data;
    }
  }
  // the view = GitHub's files, then every queued change on top, in order
  _rebuildView() {
    const old = this.view, view = new Map();
    for (const [p, r] of this.remote) {
      const o = old.get(p);
      view.set(p, { sha: r.sha, size: r.size, mtime: o && o.sha === r.sha ? o.mtime : Date.now() });
    }
    for (const q of this.queue) {
      const sha = this.remote.get(q.path)?.sha, o = old.get(q.path);
      if (q.op === "put") view.set(q.path, { local: q.id, on: sha, size: q.data.length, mtime: o?.local === q.id && o.on !== sha ? Date.now() : o?.local === q.id ? o.mtime : q.mtime });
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
    const before = new Map();                                    // queued by an earlier version of the app, which kept `base`, and in `baseData` the copy read
    for (const q of ops) {
      if (q.made === undefined && this._mergerFor(q.path)) { if (q.baseData) q.made = q.baseData; else if (!q.base && before.has(q.path)) q.made = before.get(q.path); }          // one of the same path before it may be another tab's
      before.set(q.path, q.op === "put" ? q.data : null);
    }
    this.queue = ops;
    this._stored = new WeakSet(ops);           // those that are in IndexedDB
    this._sent = await this._cget("meta", "sent").catch(() => null) || null;
    this._seq = Math.max(0, ...ops.map((q) => q.id), ...(this._sent?.ids || []));          // no new change gets the number of one that was sent
  }
  async _enqueue(op) {
    const held = this.served.get(op.path), last = this.queue.findLast((q) => q.path === op.path), merges = Boolean(this._mergerFor(op.path));
    if (merges) {
      if (held !== undefined) op.made = held;
      else if (last) op.made = last.op === "put" ? last.data : null;
      else op.base = this.remote.get(op.path)?.sha || null;           // never read here
      this.served.set(op.path, op.op === "put" ? op.data : null);
    }
    // a change right after one that still waits: the two are one
    const joins = last && !last.sending && !this._sent?.ids.includes(last.id) && last.op === "put" && op.op === "put" && (!merges || (op.made && equal(op.made, last.data)));
    const alone = op.made;
    if (joins && merges) { if (last.made === undefined) { delete op.made; op.base = last.base; } else op.made = last.made; }
    op.id = Math.max(this._seq || 0, Date.now() * 1000) + 1 + Math.floor(Math.random() * 900);          // another tab may write in the same ms
    this._seq = op.id;
    op.mtime = Date.now();
    const before = this.queue;
    this.queue = [...(joins ? before.filter((q) => q !== last) : before), op];           // before anything is waited for: a save under way ends in between
    if (op.op === "put") this.view.set(op.path, { local: op.id, on: this.remote.get(op.path)?.sha, size: op.data.length, mtime: op.mtime });
    else this.view.delete(op.path);
    try {
      await this._idb("readwrite", (s) => {
        if (!joins) return s.put(op);
        const there = s.getKey(last.id);          // gone: another tab has sent it, and this change goes by itself
        there.onsuccess = () => { if (there.result === undefined && merges) { op.made = alone; delete op.base; } s.put(op); s.delete(last.id); };
      });
      this._stored.add(op);
    }
    catch (err) {
      this.queue = this.queue.flatMap((q) => (q !== op ? [q] : joins ? [last] : []));
      if (merges && this.served.get(op.path) === (op.op === "put" ? op.data : null)) { if (held === undefined) this.served.delete(op.path); else this.served.set(op.path, held); }
      this._rebuildView();
      throw err;
    }
    this._emit();
    if (!this._flushP) this._schedule();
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
  /** What another tab of this browser has sent since is not sent again from here. */
  async _dropSentElsewhere() {
    const kept = await this._idb("readonly", (st) => st.getAllKeys()).then((ids) => new Set(ids), () => null);
    if (!kept || !this.queue.some((q) => this._stored.has(q) && !kept.has(q.id))) return;
    this.queue = this.queue.filter((q) => !this._stored.has(q) || kept.has(q.id));
    this._head = null;
    this._rebuildView();
    await this.refresh(true);
  }
  async _commitBatch() {
    await this._dropSentElsewhere();
    if (!this.queue.length) return;
    const batch = this.queue.slice();
    for (const q of batch) q.sending = true;
    try { await this._send(batch); } finally { for (const q of batch) delete q.sending; }
  }
  /** Whether a save whose answer never came is in GitHub's history: its changes are not done a second time. */
  async _arrived(commit) {
    if (!commit) return false;
    try { return ["ahead", "identical"].includes((await this._call("GET", `compare/${commit}...${encodeURIComponent(this.branch)}?per_page=1`)).status); }
    catch (e) { if (e instanceof HttpError && (e.status === 404 || e.status === 422)) return false; throw e; }
  }
  async _send(queued) {
    let batch = queued, fast = false;
    const there = this._there, sent = this._sent && queued.some((q) => this._sent.ids.includes(q.id)) ? this._sent : null;
    let done = sent?.done || [];                 // of a save before that one
    if (sent) {
      this._head = null;
      if (await this._arrived(sent.commit)) done = sent.ids;
      batch = queued.filter((q) => !done.includes(q.id));
    }
    // each path is sent once, for its last change
    const last = new Map();
    for (const op of batch) last.set(op.path, op);
    const ops = [...last.values()];
    const dataOf = new Map(ops.map((op) => [op, op.data]));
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
      const entries = [], skip = new Set();
      for (const { sha } of theirs.values()) there.add(sha);
      for (const op of ops) {
        const full = this._full(op.path), cur = theirs.get(full), curSha = cur ? cur.sha : null;
        const merger = this._mergerFor(op.path), start = merger && cur ? await this._blob(curSha) : null;
        const data = await this._sum(op.path, start, batch.filter((q) => q.path === op.path), true);
        if (op.op === "del") {
          if (cur && !data) entries.push({ path: full, mode: "100644", type: "blob", sha: null });
          else skip.add(op);                       // not there, or changed elsewhere: the newer copy stays
          continue;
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
        this._sent = { commit: c.sha, ids: queued.map((q) => q.id), done };
        await this._cput("meta", "sent", this._sent).catch(() => {});
        try {
          await this._call("PATCH", `git/refs/heads/${encodeURIComponent(this.branch)}`, { body: { sha: c.sha, force: false } });
          newHead = c.sha; newTree = tree.sha;
        } catch (e) {
          if (e instanceof HttpError && (e.status === 422 || e.status === 409)) {   // the branch moved: redo on the new head
            this._head = null;
            this._sent = { ...this._sent, commit: "" };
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
        const data = dataOf.get(op), sha = await gitBlobSha(data);
        remote.set(op.path, { sha, size: data.length });
        this.cache.set(sha, data);
        if (data.length <= CACHE_MAX) this._cput("blobs", sha, data).catch(() => {});
      }
      // from here to the new view nothing is waited for: GitHub's list holds these changes, so the queue lets them go
      const news = !fast;
      this._landings++;
      this._sums.clear();
      this.remote = remote;
      this.queue = this.queue.filter((q) => !queued.includes(q));
      for (const op of ops) if (!this._mergerFor(op.path)) this.served.set(op.path, remote.get(op.path)?.sha);
      this.loadedAt = Date.now();
      this._head = newHead; this._headTree = newTree;
      this._headTreeFiles = new Map([...theirs].filter(([p]) => !p.startsWith(pre)));
      for (const [p, v] of remote) this._headTreeFiles.set(pre + p, v);
      this.headCommit = newHead;   // this browser's copy follows our own commit, so a reopen starts from it
      this._cput("meta", "tree", { commit: newHead, remote: [...this.remote] }).catch(() => {});
      this._rebuildView();
      if (news) this._changed();
      for (const op of queued) await this._idb("readwrite", (st) => st.delete(op.id));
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
    const merges = Boolean(this._mergerFor(p));
    if (v.local) {
      const b = await this._seen(p);
      if (note && merges) this.served.set(p, b);
      return b && b.slice();
    }
    try {
      const b = await this._blob(v.sha);
      if (note) this.served.set(p, merges ? b : v.sha);
      return b.slice();
    } catch (e) {
      // offline and GitHub has a newer copy this device never read: give the copy it read last (its changes
      // are then sent against that version and merged)
      const held = this.served.get(p), old = typeof held === "string" ? this.cache.get(held) : held;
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
