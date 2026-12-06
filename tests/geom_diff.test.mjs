import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { diffRoutes } from "../js/diff.js";
import {
  analyzeRoute,
  clonePaths,
  computeZeroCostEnvelopeXY,
  convexHull2D,
  countTotalPoints,
  deleteEdgeSpan,
  haversineMeters,
  joinSubpaths,
  normalizePaths,
  parseGPX,
  parseGeoJSON,
  rotatingCalipers,
  routeToGPX,
  routeToGeoJSON,
  splitSubpathAt,
  subdivideEdge,
} from "../js/geom.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("haversineMeters matches ~111.195 km per degree latitude", () => {
  const d = haversineMeters([40.0, -74.0], [41.0, -74.0]);
  assert.ok(Math.abs(d - 111195) < 50, `Unexpected 1-deg lat distance: ${d}`);
});

test("normalizePaths accepts legacy flat arrays and multi-subpath arrays", () => {
  const flat = [[40.75, -73.88], [40.76, -73.88]];
  assert.deepEqual(normalizePaths(flat), [flat]);
  assert.deepEqual(normalizePaths([flat, []]), [flat]);
  assert.equal(countTotalPoints([flat, flat]), 4);
  const copy = clonePaths([flat]);
  copy[0][0][0] = 0;
  assert.equal(flat[0][0], 40.75);
});

test("convexHull2D, rotatingCalipers & Reuleaux zero-cost envelope invariants", () => {
  const square = [[0, 0], [100, 0], [100, 100], [0, 100], [50, 50]];
  const hull = convexHull2D(square);
  assert.equal(hull.length, 4);
  const { diameterXY, p1, p2 } = rotatingCalipers(hull);
  assert.ok(Math.abs(diameterXY - Math.hypot(100, 100)) < 1e-6);

  // Every point on the Reuleaux zero-cost envelope must be <= D from every hull vertex
  const env = computeZeroCostEnvelopeXY(hull, p1, p2, diameterXY, 180);
  assert.equal(env.length, 180);
  for (const pt of env) {
    for (const hv of hull) {
      const dist = Math.hypot(pt[0] - hv[0], pt[1] - hv[1]);
      assert.ok(dist <= diameterXY + 1e-5, `Envelope point exceeded D_hull: ${dist} > ${diameterXY}`);
    }
  }

  // Two-point segment produces exact sqrt(3)*D vesica piscis width
  const segHull = convexHull2D([[0, 0], [100, 0]]);
  const segCal = rotatingCalipers(segHull);
  const lens = computeZeroCostEnvelopeXY(segHull, segCal.p1, segCal.p2, segCal.diameterXY, 360);
  const maxY = Math.max(...lens.map((p) => p[1]));
  assert.ok(Math.abs(maxY - (Math.sqrt(3) / 2) * 100) < 0.2);
});

test("analyzeRoute validates open loop gap, multi-subpath metrics & true 2D crossings only", () => {
  const sub1 = [[40.750, -73.890], [40.750, -73.885], [40.752, -73.885]];
  const sub2 = [[40.755, -73.885], [40.755, -73.890], [40.753, -73.890]];

  const a1 = analyzeRoute([sub1]);
  const a2 = analyzeRoute([sub2]);
  const aBoth = analyzeRoute([sub1, sub2]);
  assert.equal(aBoth.numSubpaths, 2);
  assert.ok(Math.abs(aBoth.lengthM - (a1.lengthM + a2.lengthM)) < 1e-3);
  assert.ok(aBoth.diameterM > a1.diameterM && aBoth.diameterM > a2.diameterM);
  assert.equal(aBoth.valid, false);
  assert.ok(aBoth.violations.some((v) => v.includes("2 unjoined subpaths")));

  // Close non-crossing parallel lines are NOT flagged in manual editor
  const parallel = [[40.75008, -73.8895], [40.75008, -73.8855]];
  assert.equal(analyzeRoute([sub1, parallel]).crossingsLatLon.length, 0);

  // True 2D crossing IS detected
  const crossing = [[40.749, -73.8875], [40.751, -73.8875]];
  const aCross = analyzeRoute([sub1, crossing]);
  assert.equal(aCross.crossingsLatLon.length, 1);
  assert.equal(aCross.crossingsLatLon[0].pathA, 0);
  assert.equal(aCross.crossingsLatLon[0].pathB, 1);

  // Closed ring (gap == 0) rejected
  const closedRing = [[40.750, -73.890], [40.750, -73.888], [40.752, -73.888], [40.750, -73.890]];
  assert.equal(analyzeRoute([closedRing]).valid, false);
});

test("real NYC sample routes validate cleanly and preserve benchmark scores", () => {
  for (const [name, expected] of [
    ["jackson_heights_clean_17.27.geojson", 17.2639],
    ["brooklyn_48.79.geojson", 48.8052],
  ]) {
    const file = path.join(ROOT, "samples", name);
    const { paths } = parseGeoJSON(fs.readFileSync(file, "utf8"));
    assert.equal(paths.length, 1);
    const a = analyzeRoute(paths);
    assert.equal(a.valid, true, `${name} violations: ${a.violations}`);
    assert.ok(Math.abs(a.score - expected) < 0.01, `${name} score ${a.score} != ${expected}`);
  }
});

test("joinSubpaths handles all 4 endpoint orientations, coincident dedup, and self-join guard", () => {
  const sub1 = [[40.750, -73.890], [40.750, -73.885], [40.752, -73.885]];
  const sub2 = [[40.755, -73.885], [40.755, -73.890], [40.753, -73.890]];

  const jES = joinSubpaths([sub1, sub2], { pathIdx: 0, pointIdx: 2 }, { pathIdx: 1, pointIdx: 0 });
  assert.equal(jES.paths.length, 1);
  assert.deepEqual(jES.paths[0], [...sub1, ...sub2]);

  const jEE = joinSubpaths([sub1, sub2], { pathIdx: 0, pointIdx: 2 }, { pathIdx: 1, pointIdx: 2 });
  assert.deepEqual(jEE.paths[0], [...sub1, ...sub2.slice().reverse()]);

  const jSS = joinSubpaths([sub1, sub2], { pathIdx: 0, pointIdx: 0 }, { pathIdx: 1, pointIdx: 0 });
  assert.deepEqual(jSS.paths[0], [...sub1.slice().reverse(), ...sub2]);

  const jSE = joinSubpaths([sub1, sub2], { pathIdx: 0, pointIdx: 0 }, { pathIdx: 1, pointIdx: 2 });
  assert.deepEqual(jSE.paths[0], [...sub1.slice().reverse(), ...sub2.slice().reverse()]);

  // Coincident endpoints deduplicated (< 0.5m)
  const touching = [[40.752, -73.885], [40.754, -73.885]];
  const jTouch = joinSubpaths([sub1, touching], { pathIdx: 0, pointIdx: 2 }, { pathIdx: 1, pointIdx: 0 });
  assert.equal(jTouch.paths[0].length, 4);

  // Self-join throws
  assert.throws(() => joinSubpaths([sub1, sub2], { pathIdx: 0, pointIdx: 0 }, { pathIdx: 0, pointIdx: 2 }));
});

test("splitSubpathAt, deleteEdgeSpan & subdivideEdge preserve topology cleanly", () => {
  const p = [
    [40.750, -73.890],
    [40.750, -73.888],
    [40.750, -73.886],
    [40.750, -73.884],
    [40.750, -73.882],
  ];

  // Split interior vertex
  const sp = splitSubpathAt([p], 0, 2);
  assert.equal(sp.paths.length, 2);
  assert.equal(sp.paths[0].length, 3);
  assert.equal(sp.paths[1].length, 2);

  // Interior edge delete splits into 2 paths
  const dMid = deleteEdgeSpan([p], 0, 1, 1);
  assert.equal(dMid.split, true);
  assert.equal(dMid.paths.length, 2);
  assert.deepEqual(joinSubpaths(dMid.paths, { pathIdx: 0, pointIdx: 1 }, { pathIdx: 1, pointIdx: 0 }).paths[0], p);

  // Multi-edge span delete carves gap cleanly
  const dSpan = deleteEdgeSpan([p], 0, 1, 2);
  assert.equal(dSpan.removedCount, 2);
  assert.equal(dSpan.paths.length, 2);

  // Outer edge delete trims without orphaned 1-point subpath
  const dOuter = deleteEdgeSpan([p], 0, 0, 0);
  assert.equal(dOuter.paths.length, 1);
  assert.equal(dOuter.paths[0].length, 4);

  // Deleting single edge of 2-point path removes subpath
  assert.equal(deleteEdgeSpan([[p[0], p[1]]], 0, 0, 0).paths.length, 0);

  // Subdivide midpoint & custom click point
  const sdMid = subdivideEdge([p], 0, 0);
  assert.equal(sdMid.paths[0].length, 6);
  assert.ok(Math.abs(sdMid.paths[0][1][1] - -73.889) < 1e-9);

  const sdCustom = subdivideEdge([p], 0, 1, [40.7502, -73.8871]);
  assert.deepEqual(sdCustom.paths[0][2], [40.7502, -73.8871]);
});

test("GeoJSON, GPX & diffRoutes roundtrip single and multi-subpath routes", () => {
  const sub1 = [[40.750, -73.890], [40.750, -73.885]];
  const sub2 = [[40.755, -73.885], [40.755, -73.890]];

  const gjMulti = routeToGeoJSON([sub1, sub2]);
  assert.equal(gjMulti.features[0].geometry.type, "MultiLineString");
  assert.equal(parseGeoJSON(gjMulti).paths.length, 2);

  const gjSingle = routeToGeoJSON([sub1]);
  assert.equal(gjSingle.features[0].geometry.type, "LineString");
  assert.equal(parseGeoJSON(gjSingle).paths.length, 1);

  const gpx = routeToGPX([sub1, sub2]);
  assert.equal(parseGPX(gpx).paths.length, 2);

  const clean = diffRoutes([sub1], [sub1]);
  assert.equal(clean.isDirty, false);

  const dirty = diffRoutes([sub1], [sub1, sub2]);
  assert.equal(dirty.isDirty, true);
  assert.equal(dirty.unchangedGroups[0].pathIdx, 0);
  assert.equal(dirty.addedGroups[0].pathIdx, 1);
  assert.equal(dirty.removedPolylines.length, 0);
});
