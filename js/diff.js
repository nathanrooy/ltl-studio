/**
 * Segment-level working-tree route diff against HEAD (multi-subpath aware).
 * Preserves subpath index on unchanged & added segments so each subpath keeps its own color.
 */

import { normalizePaths } from "./geom.js";

function ptKey(p) {
  return `${Math.round(p[0] * 1e6)},${Math.round(p[1] * 1e6)}`;
}

function edgeKey(a, b) {
  const ka = ptKey(a);
  const kb = ptKey(b);
  return ka <= kb ? `${ka}|${kb}` : `${kb}|${ka}`;
}

function edgeMultiset(paths) {
  const counts = new Map();
  for (const pts of paths) {
    for (let i = 0; i < pts.length - 1; i++) {
      const k = edgeKey(pts[i], pts[i + 1]);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  return counts;
}

function stitchSegments(points, mask) {
  const polylines = [];
  let cur = null;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) {
      if (!cur) {
        cur = [points[i], points[i + 1]];
        polylines.push(cur);
      } else {
        cur.push(points[i + 1]);
      }
    } else {
      cur = null;
    }
  }
  return polylines;
}

function pathsEqual(aPaths, bPaths) {
  if (aPaths.length !== bPaths.length) return false;
  for (let p = 0; p < aPaths.length; p++) {
    const a = aPaths[p];
    const b = bPaths[p];
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (ptKey(a[i]) !== ptKey(b[i])) return false;
    }
  }
  return true;
}

export function diffRoutes(baseInput, draftInput) {
  const basePaths = normalizePaths(baseInput);
  const draftPaths = normalizePaths(draftInput);

  if (pathsEqual(basePaths, draftPaths)) {
    const unchangedGroups = draftPaths
      .map((pts, pathIdx) => ({ pathIdx, polylines: pts.length >= 2 ? [pts] : [] }))
      .filter((g) => g.polylines.length > 0);
    return { isDirty: false, unchangedGroups, addedGroups: [], removedPolylines: [], addedCount: 0, removedCount: 0 };
  }

  const baseCopy = edgeMultiset(basePaths);
  const draftCopy = edgeMultiset(draftPaths);
  const unchangedGroups = [];
  const addedGroups = [];
  let addedCount = 0;

  for (let pIdx = 0; pIdx < draftPaths.length; pIdx++) {
    const pts = draftPaths[pIdx];
    const nSeg = Math.max(0, pts.length - 1);
    const unchangedMask = new Array(nSeg).fill(false);
    const addedMask = new Array(nSeg).fill(false);
    for (let i = 0; i < nSeg; i++) {
      const k = edgeKey(pts[i], pts[i + 1]);
      const rem = baseCopy.get(k) || 0;
      if (rem > 0) {
        baseCopy.set(k, rem - 1);
        unchangedMask[i] = true;
      } else {
        addedMask[i] = true;
        addedCount++;
      }
    }
    const uPolys = stitchSegments(pts, unchangedMask);
    const aPolys = stitchSegments(pts, addedMask);
    if (uPolys.length) unchangedGroups.push({ pathIdx: pIdx, polylines: uPolys });
    if (aPolys.length) addedGroups.push({ pathIdx: pIdx, polylines: aPolys });
  }

  const removedPolylines = [];
  let removedCount = 0;
  for (const pts of basePaths) {
    const nSeg = Math.max(0, pts.length - 1);
    const removedMask = new Array(nSeg).fill(false);
    for (let i = 0; i < nSeg; i++) {
      const k = edgeKey(pts[i], pts[i + 1]);
      const rem = draftCopy.get(k) || 0;
      if (rem > 0) draftCopy.set(k, rem - 1);
      else {
        removedMask[i] = true;
        removedCount++;
      }
    }
    removedPolylines.push(...stitchSegments(pts, removedMask));
  }

  return { isDirty: true, unchangedGroups, addedGroups, removedPolylines, addedCount, removedCount };
}
