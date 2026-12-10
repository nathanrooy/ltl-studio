import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { joinSubpaths, routeToGeoJSON } from "../js/geom.js";
import { LTLGitRepo, sanitizeBranchName } from "../js/git.js";

const sub1 = [[40.750, -73.890], [40.750, -73.885], [40.752, -73.885]];
const sub2 = [[40.755, -73.885], [40.755, -73.890], [40.753, -73.890]];

test("sanitizeBranchName normalizes whitespace and illegal Git ref chars", () => {
  assert.equal(sanitizeBranchName("  bay ridge comb! v2 "), "bay-ridge-comb-v2");
});

test("LTLGitRepo supports legacy migration, branching, fast-forward & 2-parent merges, and Score History", async () => {
  // Simulate legacy v1 IndexedDB state with flat `points` array
  const repo = new LTLGitRepo({
    format: "ltl-git-repo-v1",
    name: "test-ltl",
    currentBranch: "main",
    branches: { main: "root111" },
    commits: {
      root111: {
        id: "root111",
        parentId: null,
        parent2Id: null,
        message: "Legacy seed",
        timestamp: "2026-12-05T12:00:00Z",
        points: sub1,
        metrics: { score: 1.1, phi: 1.5, lengthM: 600, diameterM: 540, gapM: 400, valid: false, numPoints: 3 },
      },
    },
  });

  assert.equal(repo.headCommit.paths.length, 1);

  // WIP multi-subpath commit on main
  const c2 = await repo.commit([sub1, sub2], "Add second subpath");
  assert.equal(c2.paths.length, 2);

  // Fork and fast-forward test
  await repo.forkBranch("ff-branch");
  const joined = joinSubpaths([sub1, sub2], { pathIdx: 0, pointIdx: 2 }, { pathIdx: 1, pointIdx: 0 }).paths;
  const c3 = await repo.commit(joined, "Join subpaths");
  assert.equal(c3.paths.length, 1);
  const ff = await repo.mergeIntoMain("ff-branch");
  assert.equal(ff.fastForward, true);
  assert.equal(repo.currentBranch, "main");
  await repo.deleteBranch("ff-branch");

  // Divergent branch -> 2-parent merge commit
  await repo.forkBranch("exp-branch");
  await repo.commit([...joined, [[40.756, -73.886], [40.757, -73.886]]], "Exp extra subpath");
  await repo.checkoutBranch("main");
  await repo.commit([sub1, sub2], "Main tweak");
  const merged = await repo.mergeIntoMain("exp-branch");
  assert.equal(merged.fastForward, false);
  assert.ok(merged.commit.parentId && merged.commit.parent2Id);

  // Score history series
  const hBranch = repo.getScoreHistory("branch");
  const hAll = repo.getScoreHistory("all");
  assert.equal(hBranch.items.length, 5);
  assert.equal(hAll.items.length, 6);
  assert.ok(hAll.edges.some((e) => e.isMerge));

  // Backup bundle roundtrip
  const restored = new LTLGitRepo();
  await restored.importRepoBundle(repo.toJSON());
  assert.equal(Object.keys(restored.commits).length, Object.keys(repo.commits).length);
});

test("exportFastImportStream reconstructs a real Git repository with MultiLineString and LineString commits", async () => {
  const repo = new LTLGitRepo();
  await repo.initWithRoute([sub1, sub2], "WIP 2 subpaths");
  await repo.forkBranch("join-exp");
  const joined = joinSubpaths([sub1, sub2], { pathIdx: 0, pointIdx: 2 }, { pathIdx: 1, pointIdx: 0 }).paths;
  await repo.commit(joined, "Joined single path");
  await repo.checkoutBranch("main");
  await repo.commit([sub1, sub2, [[40.751, -73.889], [40.752, -73.889]]], "Main 3 subpaths");
  await repo.mergeIntoMain("join-exp");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ltl-studio-fi-"));
  try {
    const stream = repo.exportFastImportStream();
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, stdio: "pipe" });
    execFileSync("git", ["fast-import"], { cwd: tmpDir, input: stream, stdio: "pipe" });
    execFileSync("git", ["branch", "-D", "__ltl_import_tmp"], { cwd: tmpDir, stdio: "pipe" });
    execFileSync("git", ["checkout", "main"], { cwd: tmpDir, stdio: "pipe" });

    const headGeo = JSON.parse(fs.readFileSync(path.join(tmpDir, "route.geojson"), "utf8"));
    assert.equal(headGeo.features[0].geometry.type, "LineString");

    const parentGeo = JSON.parse(execFileSync("git", ["show", "HEAD~1:route.geojson"], { cwd: tmpDir, encoding: "utf8" }));
    assert.equal(parentGeo.features[0].geometry.type, "MultiLineString");
    assert.equal(parentGeo.features[0].geometry.coordinates.length, 3);

    const branches = execFileSync("git", ["branch", "--format=%(refname:short)"], { cwd: tmpDir, encoding: "utf8" })
      .trim()
      .split("\n");
    assert.ok(branches.includes("main"));
    assert.ok(branches.includes("join-exp"));

    // Roundtrip 1: Import our own exported `.fast-import` stream back into a fresh LTLGitRepo
    const imported = new LTLGitRepo();
    const res1 = await imported.importFastImportStream(stream, "my-nyc-loop.fast-import");
    assert.equal(imported.name, "my-nyc-loop");
    assert.equal(res1.commits, 4);
    assert.equal(res1.branches, 2);
    assert.ok(imported.branches.main && imported.branches["join-exp"]);
    assert.equal(imported.headCommit.paths.length, 1);
    assert.ok(imported.headCommit.parentId && imported.headCommit.parent2Id);
    assert.equal(imported.commits[imported.headCommit.parentId].paths.length, 3);

    // Roundtrip 2: Import genuine `git fast-export --all` output from a real CLI `.git` repo!
    const gitExport = execFileSync("git", ["fast-export", "--all"], { cwd: tmpDir, encoding: "utf8" });
    const fromRealGit = new LTLGitRepo();
    const res2 = await fromRealGit.importFastImportStream(gitExport, "real-git-export");
    assert.equal(res2.commits, 4);
    assert.equal(res2.branches, 2);
    assert.equal(fromRealGit.headCommit.paths.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("pullFromGitHub and pushBranchToGitHub emit live onProgress updates", async () => {
  const repo = new LTLGitRepo();
  await repo.initWithRoute([sub1], "Seed route");
  await repo.commit([sub1, sub2], "Add second subpath");

  let shaSeq = 1;
  const createdCommits = new Map();
  const createdBlobs = new Map();

  // Stub _ghFetch to simulate GitHub REST Git Data API for push & pull
  repo._ghFetch = async (url, { method = "GET", body = null } = {}) => {
    if (url.includes("/git/ref/heads/")) throw new Error("GitHub API 404: Not Found");
    if (method === "POST" && url.endsWith("/git/blobs")) {
      const sha = `blob_${shaSeq++}`;
      createdBlobs.set(sha, body.content);
      return { sha };
    }
    if (method === "POST" && url.endsWith("/git/trees")) {
      return { sha: `tree_${shaSeq++}`, blobSha: body.tree[0].sha };
    }
    if (method === "POST" && url.endsWith("/git/commits")) {
      const sha = `ghsha000${shaSeq++}`;
      createdCommits.set(sha, { sha, message: body.message, parents: body.parents });
      return { sha };
    }
    if (method === "POST" && url.endsWith("/git/refs")) {
      return { ref: body.ref, object: { sha: body.sha } };
    }
    throw new Error(`Unexpected push mock call: ${method} ${url}`);
  };

  const pushEvents = [];
  const pushRes = await repo.pushBranchToGitHub({
    owner: "tester",
    repo: "secret-ltl",
    token: "ghp_fake",
    onProgress: (ev) => pushEvents.push(ev),
  });
  assert.equal(pushRes.pushedCommits, 2);
  assert.ok(pushEvents.some((e) => e.phase === "prepare"));
  assert.ok(pushEvents.some((e) => e.phase === "blob"));
  assert.ok(pushEvents.some((e) => e.phase === "tree"));
  assert.ok(pushEvents.some((e) => e.phase === "commit"));
  assert.ok(pushEvents.some((e) => e.phase === "ref"));
  assert.ok(pushEvents.some((e) => e.phase === "saving"));

  // Now test batched pullFromGitHub progress reporting into a fresh repo
  const fresh = new LTLGitRepo();
  const gjB64 = Buffer.from(JSON.stringify(routeToGeoJSON([sub1])), "utf8").toString("base64");
  fresh._ghFetch = async (url) => {
    if (url.includes("/branches")) return [{ name: "main", commit: { sha: "c2_sha" } }];
    if (url.includes("/commits?sha=")) {
      return [
        { sha: "c2_sha", parents: [{ sha: "c1_sha" }], commit: { message: "Second", committer: { date: "2026-12-06T12:00:00Z" } } },
        { sha: "c1_sha", parents: [], commit: { message: "First", committer: { date: "2026-12-06T11:00:00Z" } } },
      ];
    }
    if (url.includes("/contents/")) return { content: gjB64 };
    throw new Error(`Unexpected pull mock call: ${url}`);
  };

  const pullEvents = [];
  const pullRes = await fresh.pullFromGitHub({
    owner: "tester",
    repo: "secret-ltl",
    token: "ghp_fake",
    onProgress: (ev) => pullEvents.push(ev),
  });
  assert.equal(pullRes.branches, 1);
  assert.equal(pullRes.commits, 2);
  assert.equal(pullRes.fetchedCount, 2);
  assert.ok(pullEvents.some((e) => e.phase === "branches"));
  assert.ok(pullEvents.some((e) => e.phase === "commits"));
  const fetchEvs = pullEvents.filter((e) => e.phase === "fetching");
  assert.equal(fetchEvs[fetchEvs.length - 1].done, 2);
  assert.equal(fetchEvs[fetchEvs.length - 1].total, 2);
  assert.ok(pullEvents.some((e) => e.phase === "saving"));
});
