/**
 * Pure vanilla JS Git-DAG engine with:
 *   1. Local-first IndexedDB persistence (commits, branches, HEAD, multi-subpath routes).
 *   2. Native `git fast-import` stream export (reconstructs a 100% real `.git` repo
 *      with all branches, forks, merges, and `route.geojson` for manual `git push`).
 *   3. Lossless `.ltl-repo.json` full repository backup & import.
 *   4. Direct GitHub REST Git Data API (`https://api.github.com`, native CORS, zero proxy)
 *      to pull branches/commits and push local branches & commits straight to GitHub.
 *   5. Chronological & active-branch Score History extraction for interactive charting.
 */

import { analyzeRoute, normalizePaths, parseGeoJSON, routeToGeoJSON } from "./geom.js";

const DB_NAME = "ltl_studio_git_v1";
const DB_VERSION = 1;
const STORE_STATE = "repo_state";
const STATE_KEY = "active_repo";

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_STATE)) {
        db.createObjectStore(STORE_STATE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbLoad(key = STATE_KEY) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STATE, "readonly");
    const req = tx.objectStore(STORE_STATE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSave(value, key = STATE_KEY) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STATE, "readwrite");
    tx.objectStore(STORE_STATE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Deterministic SHA-1 hex digest (Web Crypto when available, pure-JS FNV fallback for file://). */
async function sha1Hex(text) {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    try {
      const data = new TextEncoder().encode(text);
      const buf = await crypto.subtle.digest("SHA-1", data);
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      // Fall through to pure JS hash on insecure origins
    }
  }
  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f];
  let out = "";
  for (let s = 0; s < seeds.length; s++) {
    let h = seeds[s] >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, "0");
  }
  return out;
}

function utf8ByteLength(str) {
  return new TextEncoder().encode(str).length;
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64Utf8(b64) {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function sanitizeBranchName(name) {
  return (name || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._/-]/g, "")
    .replace(/^[-./]+|[-./]+$/g, "")
    .slice(0, 60);
}

/** Upgrade any legacy single-path commit object in-place to canonical `paths` & `numSubpaths`. */
function normalizeCommitObj(c) {
  if (!c) return c;
  const paths = normalizePaths(c.paths !== undefined ? c.paths : c.points);
  c.paths = paths;
  delete c.points;
  if (!c.metrics) {
    const a = analyzeRoute(paths);
    c.metrics = {
      score: Number(a.score.toFixed(4)),
      phi: Number(a.phi.toFixed(3)),
      lengthM: Number(a.lengthM.toFixed(1)),
      diameterM: Number(a.diameterM.toFixed(1)),
      gapM: Number(a.gapM.toFixed(1)),
      valid: a.valid,
      numPoints: a.numPoints,
      numSubpaths: paths.length,
    };
  } else if (c.metrics.numSubpaths === undefined) {
    c.metrics.numSubpaths = paths.length;
  }
  return c;
}

/**
 * Core Git-DAG repository manager.
 *
 * State structure:
 *   - name: string
 *   - commits: Record<sha, CommitObj>
 *       CommitObj = { id, parentId, parent2Id, message, timestamp, paths, points, metrics, remoteSha? }
 *   - branches: Record<branchName, sha>
 *   - currentBranch: string
 *   - github: { owner, repo, filePath } | null
 */
export class LTLGitRepo {
  constructor(state = null) {
    this.name = state?.name || "ltl-route-repo";
    this.commits = {};
    if (state?.commits) {
      for (const [sha, c] of Object.entries(state.commits)) {
        this.commits[sha] = normalizeCommitObj({ ...c });
      }
    }
    this.branches = state?.branches ? { ...state.branches } : {};
    this.currentBranch = state?.currentBranch || "main";
    this.github = state?.github || null;
  }

  static async loadOrCreate(defaultPathsOrPoints, defaultMessage = "Initial Jackson Heights loop") {
    try {
      const saved = await idbLoad();
      if (saved && saved.commits && Object.keys(saved.commits).length > 0) {
        return new LTLGitRepo(saved);
      }
    } catch {
      // Ignore IDB failures (e.g. private browsing) and fall back to memory
    }
    const repo = new LTLGitRepo();
    await repo.initWithRoute(defaultPathsOrPoints, defaultMessage);
    return repo;
  }

  toJSON() {
    return {
      format: "ltl-git-repo-v1",
      name: this.name,
      currentBranch: this.currentBranch,
      branches: { ...this.branches },
      commits: this.commits,
      github: this.github,
    };
  }

  async save() {
    try {
      await idbSave(this.toJSON());
    } catch {
      // Non-fatal in sandboxed contexts
    }
  }

  get headCommitId() {
    return this.branches[this.currentBranch] || null;
  }

  get headCommit() {
    const id = this.headCommitId;
    return id ? this.commits[id] || null : null;
  }

  async initWithRoute(pathsOrPoints, message = "Initial route") {
    this.commits = {};
    this.branches = {};
    this.currentBranch = "main";
    const c = await this._createCommitObj(pathsOrPoints, message, null, null);
    this.commits[c.id] = c;
    this.branches["main"] = c.id;
    await this.save();
    return c;
  }

  async _createCommitObj(pathsOrPoints, message, parentId, parent2Id = null, extra = {}) {
    const cleanPaths = normalizePaths(pathsOrPoints).map((sub) =>
      sub.map(([lat, lon]) => [Number(lat.toFixed(6)), Number(lon.toFixed(6))])
    );
    const analysis = analyzeRoute(cleanPaths);
    const timestamp = extra.timestamp || new Date().toISOString();
    const payload = JSON.stringify({
      p: parentId,
      p2: parent2Id,
      m: message,
      t: timestamp,
      paths: cleanPaths,
    });
    const id = extra.id || (await sha1Hex(payload));
    return {
      id,
      parentId: parentId || null,
      parent2Id: parent2Id || null,
      message: message || "Update route",
      timestamp,
      paths: cleanPaths,
      metrics: {
        score: Number(analysis.score.toFixed(4)),
        phi: Number(analysis.phi.toFixed(3)),
        lengthM: Number(analysis.lengthM.toFixed(1)),
        diameterM: Number(analysis.diameterM.toFixed(1)),
        gapM: Number(analysis.gapM.toFixed(1)),
        valid: analysis.valid,
        numPoints: analysis.numPoints,
        numSubpaths: cleanPaths.length,
      },
      remoteSha: extra.remoteSha || null,
    };
  }

  async commit(pathsOrPoints, message) {
    const parentId = this.headCommitId;
    const c = await this._createCommitObj(pathsOrPoints, message, parentId, null);
    this.commits[c.id] = c;
    this.branches[this.currentBranch] = c.id;
    await this.save();
    return c;
  }

  async forkBranch(rawName, fromCommitId = null) {
    const name = sanitizeBranchName(rawName);
    if (!name) throw new Error("Branch name cannot be empty");
    if (this.branches[name]) throw new Error(`Branch '${name}' already exists`);
    const baseId = fromCommitId || this.headCommitId;
    if (!baseId || !this.commits[baseId]) throw new Error("Invalid base commit for fork");
    this.branches[name] = baseId;
    this.currentBranch = name;
    await this.save();
    return name;
  }

  async checkoutBranch(branchName) {
    if (!this.branches[branchName]) throw new Error(`Unknown branch '${branchName}'`);
    this.currentBranch = branchName;
    await this.save();
    return this.headCommit;
  }

  async deleteBranch(branchName) {
    if (branchName === "main") throw new Error("Cannot delete main branch");
    if (branchName === this.currentBranch) throw new Error("Switch off branch before deleting it");
    delete this.branches[branchName];
    await this.save();
  }

  isAncestor(maybeAncestorId, descendantId) {
    if (!maybeAncestorId || !descendantId) return false;
    const visited = new Set();
    const stack = [descendantId];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === maybeAncestorId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const c = this.commits[cur];
      if (!c) continue;
      if (c.parentId) stack.push(c.parentId);
      if (c.parent2Id) stack.push(c.parent2Id);
    }
    return false;
  }

  /**
   * Merge / promote `sourceBranch` into `main` (fast-forward if linear, else clean 2-parent merge commit).
   */
  async mergeIntoMain(sourceBranch, customMessage = null) {
    const srcId = this.branches[sourceBranch];
    if (!srcId || !this.commits[srcId]) throw new Error(`Unknown source branch '${sourceBranch}'`);
    if (sourceBranch === "main") throw new Error("Already on main");

    const mainId = this.branches["main"];
    if (!mainId || this.isAncestor(mainId, srcId)) {
      this.branches["main"] = srcId;
      this.currentBranch = "main";
      await this.save();
      return { fastForward: true, commit: this.commits[srcId] };
    }

    const srcCommit = this.commits[srcId];
    const msg =
      customMessage ||
      `Merge '${sourceBranch}' into main (Score ${srcCommit.metrics.score.toFixed(3)})`;
    const merged = await this._createCommitObj(srcCommit.paths, msg, mainId, srcId);
    this.commits[merged.id] = merged;
    this.branches["main"] = merged.id;
    this.currentBranch = "main";
    await this.save();
    return { fastForward: false, commit: merged };
  }

  /** Return all reachable commits sorted newest-first with topological lane assignment for SVG graph. */
  getGraphLayout() {
    const reachable = new Set();
    const queue = Object.values(this.branches).filter((id) => this.commits[id]);
    while (queue.length) {
      const id = queue.shift();
      if (reachable.has(id)) continue;
      reachable.add(id);
      const c = this.commits[id];
      if (c.parentId && this.commits[c.parentId]) queue.push(c.parentId);
      if (c.parent2Id && this.commits[c.parent2Id]) queue.push(c.parent2Id);
    }

    const childCount = new Map();
    for (const id of reachable) childCount.set(id, 0);
    for (const id of reachable) {
      const c = this.commits[id];
      if (c.parentId && reachable.has(c.parentId)) {
        childCount.set(c.parentId, childCount.get(c.parentId) + 1);
      }
      if (c.parent2Id && reachable.has(c.parent2Id)) {
        childCount.set(c.parent2Id, childCount.get(c.parent2Id) + 1);
      }
    }

    const ready = [];
    for (const [id, deg] of childCount.entries()) {
      if (deg === 0) ready.push(id);
    }
    const ordered = [];
    while (ready.length) {
      ready.sort((a, b) => {
        const ta = Date.parse(this.commits[a].timestamp) || 0;
        const tb = Date.parse(this.commits[b].timestamp) || 0;
        return tb - ta;
      });
      const cur = ready.shift();
      ordered.push(this.commits[cur]);
      const c = this.commits[cur];
      for (const pid of [c.parentId, c.parent2Id]) {
        if (pid && reachable.has(pid)) {
          const nextDeg = childCount.get(pid) - 1;
          childCount.set(pid, nextDeg);
          if (nextDeg === 0) ready.push(pid);
        }
      }
    }

    const mainSpine = new Set();
    let p = this.branches["main"];
    while (p && this.commits[p] && !mainSpine.has(p)) {
      mainSpine.add(p);
      p = this.commits[p].parentId;
    }

    const activeLanes = [];
    const laneOf = new Map();
    for (const c of ordered) {
      let lane;
      if (mainSpine.has(c.id)) {
        lane = 0;
      } else {
        lane = activeLanes.indexOf(c.id);
        if (lane <= 0) {
          lane = 1;
          while (activeLanes[lane] !== undefined && activeLanes[lane] !== null) lane++;
        }
      }
      laneOf.set(c.id, lane);
      activeLanes[lane] = c.parentId && reachable.has(c.parentId) ? c.parentId : null;
      if (c.parent2Id && reachable.has(c.parent2Id) && !activeLanes.includes(c.parent2Id)) {
        let l2 = 1;
        while (activeLanes[l2] !== undefined && activeLanes[l2] !== null) l2++;
        activeLanes[l2] = c.parent2Id;
      }
    }

    const branchesByCommit = new Map();
    for (const [bName, sha] of Object.entries(this.branches)) {
      if (!branchesByCommit.has(sha)) branchesByCommit.set(sha, []);
      branchesByCommit.get(sha).push(bName);
    }
    for (const list of branchesByCommit.values()) {
      list.sort((a, b) => (a === "main" ? -1 : b === "main" ? 1 : a.localeCompare(b)));
    }

    const maxLane = Math.max(0, ...laneOf.values());
    return {
      commits: ordered,
      laneOf,
      branchesByCommit,
      maxLane,
    };
  }

  /**
   * Build ordered Score History series for the clickable LTL Score chart modal.
   *
   * - `mode = "branch"`: first-parent linear history of `currentBranch` (Commit 1..K).
   * - `mode = "all"`: all reachable commits in topological oldest->newest order with
   *   parent edges & branch lane indices so forks and merges plot cleanly!
   */
  getScoreHistory(mode = "branch") {
    const layout = this.getGraphLayout();

    if (mode === "branch") {
      const chain = [];
      const seen = new Set();
      let cur = this.headCommitId;
      while (cur && this.commits[cur] && !seen.has(cur)) {
        seen.add(cur);
        chain.push(this.commits[cur]);
        cur = this.commits[cur].parentId;
      }
      chain.reverse();

      const items = chain.map((c, idx) => ({
        step: idx + 1,
        id: c.id,
        parentId: idx > 0 ? chain[idx - 1].id : null,
        parent2Id: null,
        lane: layout.laneOf.get(c.id) ?? 0,
        branches: layout.branchesByCommit.get(c.id) || [],
        isHead: c.id === this.headCommitId,
        message: c.message,
        timestamp: c.timestamp,
        metrics: c.metrics,
      }));

      const edges = [];
      for (let i = 1; i < items.length; i++) {
        edges.push({ fromIdx: i - 1, toIdx: i, lane: items[i].lane, isMerge: false });
      }
      return { mode, branch: this.currentBranch, items, edges };
    }

    // All reachable commits, oldest -> newest
    const oldestFirst = [...layout.commits].reverse();
    const idxOf = new Map();
    const items = oldestFirst.map((c, idx) => {
      idxOf.set(c.id, idx);
      return {
        step: idx + 1,
        id: c.id,
        parentId: c.parentId,
        parent2Id: c.parent2Id,
        lane: layout.laneOf.get(c.id) ?? 0,
        branches: layout.branchesByCommit.get(c.id) || [],
        isHead: c.id === this.headCommitId,
        message: c.message,
        timestamp: c.timestamp,
        metrics: c.metrics,
      };
    });

    const edges = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.parentId && idxOf.has(it.parentId)) {
        edges.push({ fromIdx: idxOf.get(it.parentId), toIdx: i, lane: it.lane, isMerge: false });
      }
      if (it.parent2Id && idxOf.has(it.parent2Id)) {
        const p2Idx = idxOf.get(it.parent2Id);
        edges.push({ fromIdx: p2Idx, toIdx: i, lane: items[p2Idx].lane, isMerge: true });
      }
    }
    return { mode, branch: this.currentBranch, items, edges };
  }

  /**
   * Export the ENTIRE repository (every reachable commit, parent/merge edge, and branch)
   * as a genuine `git fast-import` stream so the user can reconstruct a native `.git` repo
   * locally and `git push --all origin` to GitHub with their standard SSH key!
   */
  exportFastImportStream({
    authorName = "LTL Studio",
    authorEmail = "ltl-studio@local",
    filePath = "route.geojson",
  } = {}) {
    const layout = this.getGraphLayout();
    const oldestFirst = [...layout.commits].reverse();

    const marks = new Map();
    const lines = [];
    let nextMark = 1;

    const stageRef = "refs/heads/__ltl_import_tmp";

    for (const c of oldestFirst) {
      const mark = nextMark++;
      marks.set(c.id, mark);
      const unixTs = Math.floor((Date.parse(c.timestamp) || Date.now()) / 1000);
      const geojsonStr =
        JSON.stringify(
          routeToGeoJSON(c.paths, {
            name: `${this.name} (${c.id.slice(0, 7)})`,
            message: c.message,
            timestamp: c.timestamp,
          }),
          null,
          2
        ) + "\n";

      const subTag = c.paths.length > 1 ? ` | Subpaths: ${c.paths.length}` : "";
      const msgStr = `${c.message}\n\nScore: ${c.metrics.score.toFixed(4)} | Phi: ${c.metrics.phi.toFixed(
        2
      )}/km | L: ${(c.metrics.lengthM / 1000).toFixed(2)}km | D: ${(c.metrics.diameterM / 1000).toFixed(
        2
      )}km${subTag}\n`;

      if (!c.parentId || !marks.has(c.parentId)) {
        lines.push(`reset ${stageRef}`);
      }
      lines.push(`commit ${stageRef}`);
      lines.push(`mark :${mark}`);
      lines.push(`author ${authorName} <${authorEmail}> ${unixTs} +0000`);
      lines.push(`committer ${authorName} <${authorEmail}> ${unixTs} +0000`);
      lines.push(`data ${utf8ByteLength(msgStr)}`);
      lines.push(msgStr.slice(0, -1));
      if (c.parentId && marks.has(c.parentId)) {
        lines.push(`from :${marks.get(c.parentId)}`);
      }
      if (c.parent2Id && marks.has(c.parent2Id)) {
        lines.push(`merge :${marks.get(c.parent2Id)}`);
      }
      lines.push(`M 100644 inline ${filePath}`);
      lines.push(`data ${utf8ByteLength(geojsonStr)}`);
      lines.push(geojsonStr.slice(0, -1));
      lines.push("");
    }

    for (const [bName, sha] of Object.entries(this.branches)) {
      const m = marks.get(sha);
      if (m) {
        lines.push(`reset refs/heads/${bName}`);
        lines.push(`from :${m}`);
        lines.push("");
      }
    }
    lines.push("done");
    return lines.join("\n") + "\n";
  }

  /**
   * Import a full Git repository from a `.fast-import` (or `git fast-export --all`) stream!
   * Restores all commits, branches, forks, 2-parent merges, and multi-subpath GeoJSON routes.
   */
  async importFastImportStream(streamText, repoName = "ltl-route-repo") {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const bytes = encoder.encode(streamText);
    const len = bytes.length;
    let pos = 0;

    const readLine = () => {
      if (pos >= len) return null;
      let end = pos;
      while (end < len && bytes[end] !== 0x0a) end++;
      let lineEnd = end;
      if (lineEnd > pos && bytes[lineEnd - 1] === 0x0d) lineEnd--;
      const line = decoder.decode(bytes.subarray(pos, lineEnd));
      pos = end < len ? end + 1 : len;
      return line;
    };

    const peekLine = () => {
      const saved = pos;
      const line = readLine();
      pos = saved;
      return line;
    };

    const readData = (byteLen) => {
      const slice = bytes.subarray(pos, pos + byteLen);
      pos = Math.min(len, pos + byteLen);
      return decoder.decode(slice);
    };

    const blobs = new Map();
    const markToCommitId = new Map();
    const refTip = new Map();
    const loadedCommits = {};

    while (pos < len) {
      const line = readLine();
      if (line === null) break;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed === "done") break;

      if (trimmed === "blob") {
        let mark = null;
        while (pos < len) {
          const p = peekLine();
          if (p === null) break;
          if (p.startsWith("mark :")) {
            readLine();
            mark = p.slice(6).trim();
          } else if (p.startsWith("data ")) {
            readLine();
            const n = Number.parseInt(p.slice(5).trim(), 10);
            const content = readData(Number.isFinite(n) ? n : 0);
            if (mark) blobs.set(mark, content);
            break;
          } else {
            break;
          }
        }
        continue;
      }

      if (trimmed.startsWith("reset ")) {
        const ref = trimmed.slice(6).trim();
        let next = peekLine();
        while (next !== null && next.trim() === "") {
          readLine();
          next = peekLine();
        }
        if (next && next.startsWith("from :")) {
          readLine();
          const targetId = markToCommitId.get(next.slice(6).trim());
          if (targetId) refTip.set(ref, targetId);
        } else {
          refTip.delete(ref);
        }
        continue;
      }

      if (trimmed.startsWith("commit ")) {
        const ref = trimmed.slice(7).trim();
        let mark = null;
        let timestamp = new Date().toISOString();
        let rawMsg = "Update route";
        let parentId = refTip.get(ref) || null;
        let hasExplicitFrom = false;
        let parent2Id = null;
        let geojsonText = null;

        while (pos < len) {
          const p = peekLine();
          if (p === null) break;
          if (p === "") {
            readLine();
            if (geojsonText !== null) break;
            continue;
          }
          if (
            p.startsWith("commit ") ||
            p.startsWith("reset ") ||
            p.startsWith("blob") ||
            p.startsWith("tag ") ||
            p === "done"
          ) {
            break;
          }
          readLine();
          if (p.startsWith("mark :")) {
            mark = p.slice(6).trim();
          } else if (p.startsWith("committer ") || p.startsWith("author ")) {
            const m = p.match(/>\s+(\d+)\s+[+-]\d{4}/);
            if (m) timestamp = new Date(Number(m[1]) * 1000).toISOString();
          } else if (p.startsWith("data ")) {
            const n = Number.parseInt(p.slice(5).trim(), 10);
            rawMsg = readData(Number.isFinite(n) ? n : 0);
          } else if (p.startsWith("from :")) {
            hasExplicitFrom = true;
            parentId = markToCommitId.get(p.slice(6).trim()) || null;
          } else if (p.startsWith("merge :")) {
            const p2 = markToCommitId.get(p.slice(7).trim()) || null;
            if (p2 && !parent2Id) parent2Id = p2;
          } else if (p.startsWith("M ")) {
            const mInline = p.match(/^M\s+\S+\s+inline\s+(.+)$/);
            const mBlob = p.match(/^M\s+\S+\s+:(\S+)\s+(.+)$/);
            if (mInline) {
              const fPath = mInline[1].trim();
              const dLine = readLine();
              if (dLine && dLine.startsWith("data ")) {
                const n = Number.parseInt(dLine.slice(5).trim(), 10);
                const content = readData(Number.isFinite(n) ? n : 0);
                if (fPath.endsWith(".geojson") || fPath.endsWith(".json")) {
                  if (!geojsonText || fPath.endsWith("route.geojson")) geojsonText = content;
                }
              }
            } else if (mBlob) {
              const bMark = mBlob[1];
              const fPath = mBlob[2].trim();
              if ((fPath.endsWith(".geojson") || fPath.endsWith(".json")) && blobs.has(bMark)) {
                if (!geojsonText || fPath.endsWith("route.geojson")) geojsonText = blobs.get(bMark);
              }
            }
          }
        }

        if (!hasExplicitFrom && !refTip.has(ref)) parentId = null;

        let paths = null;
        if (geojsonText) {
          try {
            paths = parseGeoJSON(geojsonText).paths;
          } catch {
            paths = null;
          }
        }
        if (!paths && parentId && loadedCommits[parentId]) {
          paths = loadedCommits[parentId].paths;
        }
        if (!paths) continue;

        // Strip auto-appended "\n\nScore: ..." trailer so roundtrips stay clean
        const cleanMsg = rawMsg.replace(/\n\nScore:[\s\S]*$/, "").trim() || "Update route";
        const c = await this._createCommitObj(paths, cleanMsg, parentId, parent2Id, { timestamp });
        loadedCommits[c.id] = c;
        if (mark) markToCommitId.set(mark, c.id);
        refTip.set(ref, c.id);
      }
    }

    const newBranches = {};
    for (const [ref, sha] of refTip.entries()) {
      if (ref.startsWith("refs/heads/") && loadedCommits[sha]) {
        const bName = ref.slice("refs/heads/".length);
        if (bName && bName !== "__ltl_import_tmp") newBranches[bName] = sha;
      }
    }
    if (Object.keys(newBranches).length === 0) {
      // Fallback if stream only had staging ref commits without branch reset lines
      const ids = Object.keys(loadedCommits);
      if (ids.length === 0) throw new Error("No valid LTL route commits found in .fast-import stream");
      newBranches["main"] = ids[ids.length - 1];
    }

    this.name = (repoName || "ltl-route-repo").replace(/\.fast-import$/i, "") || "ltl-route-repo";
    this.commits = loadedCommits;
    this.branches = newBranches;
    this.currentBranch = newBranches["main"] ? "main" : Object.keys(newBranches)[0];
    this.github = null;
    await this.save();
    return {
      commits: Object.keys(loadedCommits).length,
      branches: Object.keys(newBranches).length,
    };
  }

  /** Replace entire repo state from a saved `.ltl-repo.json` backup bundle. */
  async importRepoBundle(bundle) {
    if (!bundle || bundle.format !== "ltl-git-repo-v1" || !bundle.commits || !bundle.branches) {
      throw new Error("Invalid .ltl-repo.json bundle");
    }
    this.name = bundle.name || "ltl-route-repo";
    this.commits = {};
    for (const [sha, c] of Object.entries(bundle.commits)) {
      this.commits[sha] = normalizeCommitObj({ ...c });
    }
    this.branches = { ...bundle.branches };
    this.currentBranch = bundle.currentBranch in bundle.branches ? bundle.currentBranch : "main";
    this.github = bundle.github || null;
    await this.save();
  }

  // -------------------------------------------------------------------------
  // Direct GitHub REST Git Data API (`https://api.github.com`, native CORS!)
  // -------------------------------------------------------------------------

  async _ghFetch(url, { method = "GET", token = "", body = null } = {}) {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) headers.Authorization = `Bearer ${token.trim()}`;
    if (body !== null) headers["Content-Type"] = "application/json";
    const resp = await fetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    if (!resp.ok) {
      let detail = "";
      try {
        const errObj = await resp.json();
        detail = errObj.message || "";
      } catch {
        detail = resp.statusText;
      }
      throw new Error(`GitHub API ${resp.status}: ${detail}`);
    }
    return resp.json();
  }

  async pullFromGitHub({
    owner,
    repo,
    token = "",
    filePath = "route.geojson",
    maxCommitsPerBranch = 25,
    onProgress = null,
  }) {
    const emit = (info) => {
      if (typeof onProgress === "function") onProgress(info);
    };
    const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    emit({ phase: "branches", message: `Connecting to ${owner}/${repo} — fetching branches…`, done: 0, total: 0 });
    const ghBranches = await this._ghFetch(`${base}/branches?per_page=30`, { token });
    if (!Array.isArray(ghBranches) || ghBranches.length === 0) {
      throw new Error("GitHub repository has no branches yet (initialize with a README or push first).");
    }

    const newBranches = {};
    const commitStubs = new Map();

    for (let bIdx = 0; bIdx < ghBranches.length; bIdx++) {
      const b = ghBranches[bIdx];
      emit({
        phase: "commits",
        message: `Scanning branch '${b.name}' (${bIdx + 1}/${ghBranches.length})…`,
        done: bIdx,
        total: ghBranches.length,
      });
      newBranches[b.name] = b.commit.sha;
      const list = await this._ghFetch(
        `${base}/commits?sha=${encodeURIComponent(b.name)}&per_page=${maxCommitsPerBranch}`,
        { token }
      );
      for (const item of list) {
        if (!commitStubs.has(item.sha)) {
          commitStubs.set(item.sha, {
            sha: item.sha,
            parentId: item.parents?.[0]?.sha || null,
            parent2Id: item.parents?.[1]?.sha || null,
            message: (item.commit?.message || "").split("\n")[0] || "Commit",
            timestamp: item.commit?.committer?.date || new Date().toISOString(),
          });
        }
      }
    }

    const loadedCommits = {};
    const entries = [...commitStubs.entries()];
    const totalCommits = entries.length;
    let doneCommits = 0;
    let fetchedCount = 0;

    emit({
      phase: "fetching",
      message: `Loading ${totalCommits} commit${totalCommits === 1 ? "" : "s"}…`,
      done: 0,
      total: totalCommits,
    });

    // Fetch unseen commits with bounded concurrency (4) for ~3–4x faster pulls + smooth progress
    const CONCURRENCY = 4;
    let nextIdx = 0;
    const worker = async () => {
      while (nextIdx < entries.length) {
        const [sha, stub] = entries[nextIdx++];
        if (this.commits[sha] && this.commits[sha].remoteSha === sha) {
          loadedCommits[sha] = this.commits[sha];
        } else {
          try {
            const contentResp = await this._ghFetch(
              `${base}/contents/${filePath}?ref=${encodeURIComponent(sha)}`,
              { token }
            );
            if (contentResp && contentResp.content) {
              const text = fromBase64Utf8(contentResp.content);
              const { paths } = parseGeoJSON(text);
              loadedCommits[sha] = await this._createCommitObj(
                paths,
                stub.message,
                stub.parentId,
                stub.parent2Id,
                { id: sha, timestamp: stub.timestamp, remoteSha: sha }
              );
              fetchedCount++;
            }
          } catch {
            // Commit did not contain route.geojson yet
          }
        }
        doneCommits++;
        emit({
          phase: "fetching",
          message: `Loading commits (${doneCommits}/${totalCommits}) — ${sha.slice(0, 7)}…`,
          done: doneCommits,
          total: totalCommits,
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, entries.length) }, worker));

    const validBranches = {};
    for (const [bName, sha] of Object.entries(newBranches)) {
      if (loadedCommits[sha]) {
        validBranches[bName] = sha;
      }
    }
    if (Object.keys(validBranches).length === 0) {
      throw new Error(`No '${filePath}' found in any branch of ${owner}/${repo}. Push your current branch first!`);
    }

    for (const c of Object.values(loadedCommits)) {
      if (c.parentId && !loadedCommits[c.parentId]) c.parentId = null;
      if (c.parent2Id && !loadedCommits[c.parent2Id]) c.parent2Id = null;
    }

    emit({ phase: "saving", message: "Saving repository locally…", done: totalCommits, total: totalCommits });
    this.name = `${owner}/${repo}`;
    this.commits = loadedCommits;
    this.branches = validBranches;
    this.currentBranch = validBranches["main"]
      ? "main"
      : validBranches[this.currentBranch]
      ? this.currentBranch
      : Object.keys(validBranches)[0];
    this.github = { owner, repo, filePath };
    await this.save();
    return {
      branches: Object.keys(validBranches).length,
      commits: Object.keys(loadedCommits).length,
      fetchedCount,
    };
  }

  async pushBranchToGitHub({
    owner,
    repo,
    token,
    branch = null,
    filePath = "route.geojson",
    onProgress = null,
  }) {
    const emit = (info) => {
      if (typeof onProgress === "function") onProgress(info);
    };
    if (!token || !token.trim()) {
      throw new Error("A GitHub Fine-Grained PAT (Contents: Read & Write) is required to push.");
    }
    const bName = branch || this.currentBranch;
    const tipId = this.branches[bName];
    if (!tipId || !this.commits[tipId]) throw new Error(`No commits on branch '${bName}'`);

    const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    emit({ phase: "prepare", message: `Checking remote branch '${bName}' on ${owner}/${repo}…`, done: 0, total: 0 });

    const toPush = [];
    let curId = tipId;
    const seen = new Set();
    while (curId && this.commits[curId] && !seen.has(curId)) {
      seen.add(curId);
      const c = this.commits[curId];
      if (c.remoteSha) break;
      toPush.push(c);
      curId = c.parentId;
    }
    toPush.reverse();

    let remoteBranchSha = null;
    try {
      const refObj = await this._ghFetch(`${base}/git/ref/heads/${encodeURIComponent(bName)}`, { token });
      remoteBranchSha = refObj?.object?.sha || null;
    } catch {
      remoteBranchSha = null;
    }

    let parentRemoteSha =
      curId && this.commits[curId]?.remoteSha ? this.commits[curId].remoteSha : remoteBranchSha;
    let baseTreeSha = null;
    if (parentRemoteSha) {
      emit({ phase: "prepare", message: `Reading base tree (${parentRemoteSha.slice(0, 7)})…`, done: 0, total: 0 });
      const parentCommitObj = await this._ghFetch(`${base}/git/commits/${parentRemoteSha}`, { token });
      baseTreeSha = parentCommitObj?.tree?.sha || null;
    }

    if (toPush.length === 0 && remoteBranchSha === this.commits[tipId].remoteSha) {
      this.github = { owner, repo, filePath };
      await this.save();
      return { pushedCommits: 0, branch: bName, sha: remoteBranchSha };
    }

    const totalSteps = toPush.length * 3 + 1;
    let doneSteps = 0;
    let latestSha = parentRemoteSha;
    const idRemap = new Map();

    for (let i = 0; i < toPush.length; i++) {
      const localCommit = toPush[i];
      const tag = `${i + 1}/${toPush.length}`;
      const shortMsg = (localCommit.message || "Update").slice(0, 32);

      const geojsonText =
        JSON.stringify(
          routeToGeoJSON(localCommit.paths, {
            name: `${repo} (${bName})`,
            message: localCommit.message,
            branch: bName,
            timestamp: localCommit.timestamp,
          }),
          null,
          2
        ) + "\n";

      emit({
        phase: "blob",
        message: `Commit ${tag}: uploading route blob (${(geojsonText.length / 1024).toFixed(0)} KB)…`,
        done: doneSteps,
        total: totalSteps,
      });
      const blob = await this._ghFetch(`${base}/git/blobs`, {
        method: "POST",
        token,
        body: { content: toBase64Utf8(geojsonText), encoding: "base64" },
      });
      doneSteps++;

      emit({
        phase: "tree",
        message: `Commit ${tag}: creating Git tree…`,
        done: doneSteps,
        total: totalSteps,
      });
      const treeBody = {
        tree: [{ path: filePath, mode: "100644", type: "blob", sha: blob.sha }],
      };
      if (baseTreeSha) treeBody.base_tree = baseTreeSha;
      const tree = await this._ghFetch(`${base}/git/trees`, {
        method: "POST",
        token,
        body: treeBody,
      });
      doneSteps++;

      emit({
        phase: "commit",
        message: `Commit ${tag}: writing "${shortMsg}"…`,
        done: doneSteps,
        total: totalSteps,
      });
      const parents = [];
      if (latestSha) parents.push(latestSha);
      if (localCommit.parent2Id) {
        const p2Remote = idRemap.get(localCommit.parent2Id) || this.commits[localCommit.parent2Id]?.remoteSha;
        if (p2Remote && !parents.includes(p2Remote)) parents.push(p2Remote);
      }
      const subTag = localCommit.paths.length > 1 ? ` | Subpaths: ${localCommit.paths.length}` : "";
      const fullMsg = `${localCommit.message}\n\nScore: ${localCommit.metrics.score.toFixed(
        4
      )} | Phi: ${localCommit.metrics.phi.toFixed(2)}/km | L: ${(
        localCommit.metrics.lengthM / 1000
      ).toFixed(2)}km | D: ${(localCommit.metrics.diameterM / 1000).toFixed(2)}km${subTag}`;

      const created = await this._ghFetch(`${base}/git/commits`, {
        method: "POST",
        token,
        body: {
          message: fullMsg,
          tree: tree.sha,
          parents,
        },
      });
      doneSteps++;

      latestSha = created.sha;
      baseTreeSha = tree.sha;
      idRemap.set(localCommit.id, created.sha);
    }

    emit({
      phase: "ref",
      message: `Updating branch ref 'refs/heads/${bName}'…`,
      done: doneSteps,
      total: totalSteps,
    });
    const finalSha = latestSha || this.commits[tipId].remoteSha;
    if (remoteBranchSha) {
      await this._ghFetch(`${base}/git/refs/heads/${encodeURIComponent(bName)}`, {
        method: "PATCH",
        token,
        body: { sha: finalSha, force: false },
      });
    } else {
      await this._ghFetch(`${base}/git/refs`, {
        method: "POST",
        token,
        body: { ref: `refs/heads/${bName}`, sha: finalSha },
      });
    }
    doneSteps = totalSteps;

    emit({ phase: "saving", message: "Saving synced commit SHAs locally…", done: doneSteps, total: totalSteps });
    for (const [oldId, newSha] of idRemap.entries()) {
      const c = this.commits[oldId];
      if (!c) continue;
      delete this.commits[oldId];
      c.id = newSha;
      c.remoteSha = newSha;
      if (c.parentId && idRemap.has(c.parentId)) c.parentId = idRemap.get(c.parentId);
      if (c.parent2Id && idRemap.has(c.parent2Id)) c.parent2Id = idRemap.get(c.parent2Id);
      this.commits[newSha] = c;
    }
    for (const c of Object.values(this.commits)) {
      if (c.parentId && idRemap.has(c.parentId)) c.parentId = idRemap.get(c.parentId);
      if (c.parent2Id && idRemap.has(c.parent2Id)) c.parent2Id = idRemap.get(c.parent2Id);
    }
    for (const [bn, sha] of Object.entries(this.branches)) {
      if (idRemap.has(sha)) this.branches[bn] = idRemap.get(sha);
    }

    this.name = `${owner}/${repo}`;
    this.github = { owner, repo, filePath };
    await this.save();
    return { pushedCommits: toPush.length, branch: bName, sha: finalSha };
  }
}
