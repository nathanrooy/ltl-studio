/**
 * Pure vanilla JS LTL geometry engine:
 *   - Multi-subpath normalization, join, split, edge-delete, and edge-subdivide primitives
 *   - Exact Monotone-Chain Convex Hull + Shamos Rotating Calipers diameter (D_hull)
 *   - Exact Reuleaux zero-D_hull-cost flank envelope (intersection of radius-D hull disks)
 *   - Spatial-hash 2D self-intersection detector (intra-subpath & cross-subpath)
 *   - Standard GeoJSON (LineString / MultiLineString) & GPX 1.1 serialization
 */

const EARTH_RADIUS_M = 6371008.8;
const DEG2RAD = Math.PI / 180;

export function haversineMeters(a, b) {
  const dLat = (b[0] - a[0]) * DEG2RAD;
  const dLon = (b[1] - a[1]) * DEG2RAD;
  const lat1 = a[0] * DEG2RAD;
  const lat2 = b[0] * DEG2RAD;
  const sLat = Math.sin(dLat * 0.5);
  const sLon = Math.sin(dLon * 0.5);
  const h = sLat * sLat + Math.cos(lat1) * Math.cos(lat2) * sLon * sLon;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Normalize flat `[[lat, lon], ...]` or nested `[[[lat, lon], ...], ...]` into non-empty subpaths. */
export function normalizePaths(input) {
  if (!Array.isArray(input) || input.length === 0) return [];
  const cleanSub = (arr) =>
    arr
      .filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
      .map((p) => [Number(p[0]), Number(p[1])]);

  if (Array.isArray(input[0]) && typeof input[0][0] === "number") {
    const single = cleanSub(input);
    return single.length ? [single] : [];
  }
  const out = [];
  for (const sub of input) {
    if (!Array.isArray(sub)) continue;
    const clean = cleanSub(sub);
    if (clean.length) out.push(clean);
  }
  return out;
}

export function clonePaths(paths) {
  return normalizePaths(paths).map((sub) => sub.map(([lat, lon]) => [lat, lon]));
}

export function countTotalPoints(pathsOrPoints) {
  return normalizePaths(pathsOrPoints).reduce((sum, sub) => sum + sub.length, 0);
}

// ---------------------------------------------------------------------------
// Path Editing Primitives (Join, Split, Edge Delete, Edge Subdivide)
// ---------------------------------------------------------------------------

/** Connect endpoints of two distinct subpaths via a new edge, merging them into one path. */
export function joinSubpaths(pathsInput, selA, selB) {
  const paths = clonePaths(pathsInput);
  if (!selA || !selB) throw new Error("Select endpoints on two different subpaths to join.");
  if (selA.pathIdx === selB.pathIdx) {
    throw new Error("Cannot join a subpath to itself (LTL routes must remain an open loop).");
  }
  const subA = paths[selA.pathIdx];
  const subB = paths[selB.pathIdx];
  if (!subA || !subB) throw new Error("Invalid subpath selection.");

  const aAtStart = selA.pointIdx === 0 && subA.length > 1;
  const bAtEnd = selB.pointIdx === subB.length - 1 && subB.length > 1;

  // Orient subA so selected endpoint is at its tail; subB so selected endpoint is at its head
  const orderedA = aAtStart ? subA.slice().reverse() : subA.slice();
  const orderedB = bAtEnd ? subB.slice().reverse() : subB.slice();

  const ptA = orderedA[orderedA.length - 1];
  const ptB = orderedB[0];
  const sameCoord = haversineMeters(ptA, ptB) < 0.5;
  const merged = sameCoord ? orderedA.concat(orderedB.slice(1)) : orderedA.concat(orderedB);

  const lo = Math.min(selA.pathIdx, selB.pathIdx);
  const hi = Math.max(selA.pathIdx, selB.pathIdx);
  const nextPaths = [];
  for (let i = 0; i < paths.length; i++) {
    if (i === lo) nextPaths.push(merged);
    else if (i !== hi) nextPaths.push(paths[i]);
  }
  return { paths: nextPaths, joinedPathIdx: lo, bridge: [ptA, ptB] };
}

/** Split a subpath at an interior vertex into two separate subpaths. */
export function splitSubpathAt(pathsInput, pathIdx, pointIdx) {
  const paths = clonePaths(pathsInput);
  const sub = paths[pathIdx];
  if (!sub || sub.length < 3 || pointIdx <= 0 || pointIdx >= sub.length - 1) {
    throw new Error("Select an interior vertex to split a subpath.");
  }
  const nextPaths = [];
  for (let i = 0; i < paths.length; i++) {
    if (i === pathIdx) nextPaths.push(sub.slice(0, pointIdx + 1), sub.slice(pointIdx + 1));
    else nextPaths.push(paths[i]);
  }
  return { paths: nextPaths, firstIdx: pathIdx, secondIdx: pathIdx + 1 };
}

/** Delete edge(s) `[edgeStart .. edgeEnd]` inclusive; interior deletes split into 2 subpaths. */
export function deleteEdgeSpan(pathsInput, pathIdx, edgeStart, edgeEnd = edgeStart) {
  const paths = clonePaths(pathsInput);
  const sub = paths[pathIdx];
  if (!sub || sub.length < 2) throw new Error("Invalid subpath for edge deletion.");

  const maxEdge = sub.length - 2;
  const lo = Math.max(0, Math.min(edgeStart, edgeEnd));
  const hi = Math.min(maxEdge, Math.max(edgeStart, edgeEnd));
  if (lo > maxEdge || hi < 0) throw new Error("Edge index out of bounds.");

  const replacements = [];
  const left = sub.slice(0, lo + 1);
  const right = sub.slice(hi + 1);
  if (left.length >= 2) replacements.push(left);
  if (right.length >= 2) replacements.push(right);

  const nextPaths = [];
  for (let i = 0; i < paths.length; i++) {
    if (i === pathIdx) nextPaths.push(...replacements);
    else nextPaths.push(paths[i]);
  }
  return { paths: nextPaths, split: replacements.length === 2, removedCount: hi - lo + 1 };
}

/** Insert a vertex along `edgeIdx` of `pathIdx` (midpoint by default). */
export function subdivideEdge(pathsInput, pathIdx, edgeIdx, customLatLon = null) {
  const paths = clonePaths(pathsInput);
  const sub = paths[pathIdx];
  if (!sub || edgeIdx < 0 || edgeIdx >= sub.length - 1) {
    throw new Error("Invalid edge for subdivide.");
  }
  const a = sub[edgeIdx];
  const b = sub[edgeIdx + 1];
  const mid = customLatLon
    ? [Number(customLatLon[0]), Number(customLatLon[1])]
    : [0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1])];
  sub.splice(edgeIdx + 1, 0, mid);
  return { paths, pathIdx, newPointIdx: edgeIdx + 1 };
}

// ---------------------------------------------------------------------------
// 2D Metric Projection, Convex Hull, Rotating Calipers & Reuleaux Envelope
// ---------------------------------------------------------------------------

export function makeProjector(points) {
  if (!points.length) {
    return { toXY: () => [0, 0], toLatLon: () => [40.72, -73.92] };
  }
  let sumLat = 0;
  let sumLon = 0;
  for (const [lat, lon] of points) {
    sumLat += lat;
    sumLon += lon;
  }
  const lat0 = sumLat / points.length;
  const lon0 = sumLon / points.length;
  const mPerDegLat = EARTH_RADIUS_M * DEG2RAD;
  const mPerDegLon = mPerDegLat * Math.cos(lat0 * DEG2RAD);
  return {
    toXY: ([lat, lon]) => [(lon - lon0) * mPerDegLon, (lat - lat0) * mPerDegLat],
    toLatLon: ([x, y]) => [lat0 + y / mPerDegLat, lon0 + x / mPerDegLon],
  };
}

function cross2(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** Andrew's Monotone Chain strictly convex CCW hull in O(N log N). */
export function convexHull2D(pts) {
  if (pts.length <= 1) return pts.map((p, i) => [p[0], p[1], i]);
  const sorted = pts
    .map((p, idx) => [p[0], p[1], idx])
    .sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));

  const uniq = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = uniq[uniq.length - 1];
    if (Math.hypot(sorted[i][0] - prev[0], sorted[i][1] - prev[1]) > 1e-9) {
      uniq.push(sorted[i]);
    }
  }
  if (uniq.length <= 2) return uniq;

  const lower = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross2(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-9) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i];
    while (upper.length >= 2 && cross2(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-9) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Exact Shamos Rotating Calipers maximum pairwise diameter in O(H). */
export function rotatingCalipers(hull) {
  const m = hull.length;
  if (m === 0) return { diameterXY: 0, p1: null, p2: null };
  if (m === 1) return { diameterXY: 0, p1: hull[0], p2: hull[0] };
  if (m === 2) {
    return {
      diameterXY: Math.hypot(hull[1][0] - hull[0][0], hull[1][1] - hull[0][1]),
      p1: hull[0],
      p2: hull[1],
    };
  }

  let bestD2 = -1;
  let bestI = 0;
  let bestJ = 1;
  const consider = (a, b) => {
    const dx = hull[a][0] - hull[b][0];
    const dy = hull[a][1] - hull[b][1];
    const d2 = dx * dx + dy * dy;
    if (d2 > bestD2) {
      bestD2 = d2;
      bestI = a;
      bestJ = b;
    }
  };

  let j = 1;
  for (let i = 0; i < m; i++) {
    const ni = (i + 1) % m;
    for (let steps = 0; steps < m; steps++) {
      const nj = (j + 1) % m;
      if (cross2(hull[i], hull[ni], hull[nj]) > cross2(hull[i], hull[ni], hull[j]) + 1e-9) {
        j = nj;
      } else {
        break;
      }
    }
    consider(i, j);
    consider(ni, j);
    const nj = (j + 1) % m;
    if (Math.abs(cross2(hull[i], hull[ni], hull[nj]) - cross2(hull[i], hull[ni], hull[j])) <= 1e-6) {
      consider(i, nj);
      consider(ni, nj);
    }
  }
  return { diameterXY: Math.sqrt(Math.max(0, bestD2)), p1: hull[bestI], p2: hull[bestJ] };
}

/** Exact Reuleaux zero-D_hull-cost envelope: intersection of radius-D disks around every hull vertex. */
export function computeZeroCostEnvelopeXY(hull, c1, c2, D, samples = 180) {
  if (!hull || hull.length < 2 || !c1 || !c2 || D <= 1e-3) return [];
  const cx = 0.5 * (c1[0] + c2[0]);
  const cy = 0.5 * (c1[1] + c2[1]);
  const D2 = D * D;
  const ring = [];

  for (let s = 0; s < samples; s++) {
    const ang = (2 * Math.PI * s) / samples;
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    let tMin = Infinity;
    for (let k = 0; k < hull.length; k++) {
      const ox = cx - hull[k][0];
      const oy = cy - hull[k][1];
      const b = ox * dx + oy * dy;
      const disc = b * b - (ox * ox + oy * oy - D2);
      if (disc < 0) {
        tMin = 0;
        break;
      }
      const t = -b + Math.sqrt(disc);
      if (t < tMin) tMin = t;
    }
    if (tMin > 0 && Number.isFinite(tMin)) ring.push([cx + tMin * dx, cy + tMin * dy]);
  }
  return ring;
}

// ---------------------------------------------------------------------------
// Fast Spatial-Hash 2D Segment Self-Intersection Detector
// ---------------------------------------------------------------------------

function segSegIntersection(a1, a2, b1, b2) {
  const x1 = a1[0], y1 = a1[1];
  const x2 = a2[0], y2 = a2[1];
  const x3 = b1[0], y3 = b1[1];
  const x4 = b2[0], y4 = b2[1];
  const den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(den) < 1e-10) {
    // Check collinear overlapping segments
    if (Math.abs(cross2(a1, a2, b1)) > 1e-3) return null;
    const ox = Math.max(Math.min(x1, x2), Math.min(x3, x4));
    const ux = Math.min(Math.max(x1, x2), Math.max(x3, x4));
    const oy = Math.max(Math.min(y1, y2), Math.min(y3, y4));
    const uy = Math.min(Math.max(y1, y2), Math.max(y3, y4));
    if (ox <= ux + 1e-6 && oy <= uy + 1e-6) return [0.5 * (ox + ux), 0.5 * (oy + uy)];
    return null;
  }
  const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den;
  const u = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / den;
  if (t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) {
    return [x1 + t * (x2 - x1), y1 + t * (y2 - y1)];
  }
  return null;
}

function findCrossingsXY(subpathXYs) {
  const segs = [];
  for (let pIdx = 0; pIdx < subpathXYs.length; pIdx++) {
    const xy = subpathXYs[pIdx];
    for (let sIdx = 0; sIdx < xy.length - 1; sIdx++) {
      segs.push({ pIdx, sIdx, p0: xy[sIdx], p1: xy[sIdx + 1] });
    }
  }
  const crossings = [];
  if (segs.length < 2) return crossings;

  const cellSize = 120.0;
  const grid = new Map();
  for (let idx = 0; idx < segs.length; idx++) {
    const { p0, p1 } = segs[idx];
    const minX = Math.floor(Math.min(p0[0], p1[0]) / cellSize);
    const maxX = Math.floor(Math.max(p0[0], p1[0]) / cellSize);
    const minY = Math.floor(Math.min(p0[1], p1[1]) / cellSize);
    const maxY = Math.floor(Math.max(p0[1], p1[1]) / cellSize);
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cy = minY; cy <= maxY; cy++) {
        const key = `${cx},${cy}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(idx);
      }
    }
  }

  const seen = new Set();
  for (const bucket of grid.values()) {
    for (let a = 0; a < bucket.length; a++) {
      const iA = bucket[a];
      const sA = segs[iA];
      const aMinX = Math.min(sA.p0[0], sA.p1[0]);
      const aMaxX = Math.max(sA.p0[0], sA.p1[0]);
      const aMinY = Math.min(sA.p0[1], sA.p1[1]);
      const aMaxY = Math.max(sA.p0[1], sA.p1[1]);

      for (let b = a + 1; b < bucket.length; b++) {
        const iB = bucket[b];
        const lo = iA < iB ? iA : iB;
        const hi = iA < iB ? iB : iA;
        const sLo = segs[lo];
        const sHi = segs[hi];
        if (sLo.pIdx === sHi.pIdx && sHi.sIdx <= sLo.sIdx + 1) continue;

        const pairKey = lo * 200000 + hi;
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);

        if (
          Math.max(sHi.p0[0], sHi.p1[0]) < aMinX ||
          Math.min(sHi.p0[0], sHi.p1[0]) > aMaxX ||
          Math.max(sHi.p0[1], sHi.p1[1]) < aMinY ||
          Math.min(sHi.p0[1], sHi.p1[1]) > aMaxY
        ) {
          continue;
        }
        const hit = segSegIntersection(sLo.p0, sLo.p1, sHi.p0, sHi.p1);
        if (hit) {
          crossings.push({ i: sLo.sIdx, j: sHi.sIdx, pathA: sLo.pIdx, pathB: sHi.pIdx, xy: hit });
        }
      }
    }
  }
  return crossings;
}

// ---------------------------------------------------------------------------
// Full Multi-Subpath Route Analysis
// ---------------------------------------------------------------------------

export function analyzeRoute(pathsOrPoints, { maxGapM = 100.0 } = {}) {
  const paths = normalizePaths(pathsOrPoints);
  const allPoints = paths.flat();
  const n = allPoints.length;
  const numSubpaths = paths.length;

  if (n < 2) {
    return {
      valid: false,
      score: 0,
      phi: 0,
      lengthM: 0,
      diameterM: 0,
      gapM: 0,
      hasOpenGap: numSubpaths === 1,
      numPoints: n,
      numSubpaths,
      subpathLengthsM: paths.map(() => 0),
      hullLatLon: [],
      caliperLatLon: null,
      zeroCostEnvelopeLatLon: [],
      crossingsLatLon: [],
      violations: n === 0 ? ["Empty route"] : ["Need at least 2 points"],
    };
  }

  const proj = makeProjector(allPoints);
  const allXY = new Array(n);
  const subpathXYs = [];
  const subpathLengthsM = [];
  let lengthM = 0;
  let globalIdx = 0;

  for (const sub of paths) {
    const xy = new Array(sub.length);
    let subLen = 0;
    xy[0] = proj.toXY(sub[0]);
    allXY[globalIdx++] = xy[0];
    for (let i = 1; i < sub.length; i++) {
      xy[i] = proj.toXY(sub[i]);
      allXY[globalIdx++] = xy[i];
      subLen += haversineMeters(sub[i - 1], sub[i]);
    }
    subpathXYs.push(xy);
    subpathLengthsM.push(subLen);
    lengthM += subLen;
  }

  const hullXY = convexHull2D(allXY);
  const { diameterXY, p1, p2 } = rotatingCalipers(hullXY);

  const c1LatLon = p1 ? allPoints[p1[2]] : allPoints[0];
  const c2LatLon = p2 ? allPoints[p2[2]] : allPoints[n - 1];
  const diameterM = p1 && p2 ? haversineMeters(c1LatLon, c2LatLon) : 0;

  const score = diameterM > 1e-3 ? lengthM / diameterM : 0;
  const dKm = diameterM / 1000;
  const phi = dKm > 1e-6 ? lengthM / 1000 / (dKm * dKm) : 0;

  const hullLatLon = hullXY.map((p) => allPoints[p[2]]);
  const zeroCostEnvelopeLatLon = computeZeroCostEnvelopeXY(hullXY, p1, p2, diameterXY, 180).map((p) =>
    proj.toLatLon(p)
  );
  const crossingsLatLon = findCrossingsXY(subpathXYs).map((c) => ({
    ...c,
    latLon: proj.toLatLon(c.xy),
  }));

  const gapM =
    numSubpaths === 1 && paths[0].length >= 2
      ? haversineMeters(paths[0][0], paths[0][paths[0].length - 1])
      : null;

  const violations = [];
  if (numSubpaths > 1) {
    violations.push(`${numSubpaths} unjoined subpaths`);
  } else if (gapM !== null) {
    if (gapM <= 1e-3) violations.push("Start & finish touch (must be open loop)");
    else if (gapM > maxGapM) violations.push(`Gap ${gapM.toFixed(1)}m > ${maxGapM}m`);
  }
  if (crossingsLatLon.length > 0) {
    violations.push(`${crossingsLatLon.length} self-intersection(s)`);
  }

  return {
    valid: violations.length === 0 && numSubpaths === 1 && n >= 3,
    score,
    phi,
    lengthM,
    diameterM,
    gapM: gapM ?? 0,
    hasOpenGap: numSubpaths === 1,
    numPoints: n,
    numSubpaths,
    subpathLengthsM,
    hullLatLon,
    caliperLatLon: [c1LatLon, c2LatLon],
    zeroCostEnvelopeLatLon,
    crossingsLatLon,
    violations,
  };
}

// ---------------------------------------------------------------------------
// GeoJSON & GPX Serialization
// ---------------------------------------------------------------------------

export function routeToGeoJSON(pathsOrPoints, meta = {}) {
  const paths = normalizePaths(pathsOrPoints);
  const analysis = meta._analysis || analyzeRoute(paths);
  const toLonLat = (pts) => pts.map(([lat, lon]) => [Number(lon.toFixed(6)), Number(lat.toFixed(6))]);

  const geometry =
    paths.length <= 1
      ? { type: "LineString", coordinates: paths[0] ? toLonLat(paths[0]) : [] }
      : { type: "MultiLineString", coordinates: paths.map(toLonLat) };

  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {
          name: meta.name || "Long Tiny Loop Route",
          score: Number(analysis.score.toFixed(4)),
          phi: Number(analysis.phi.toFixed(3)),
          length_m: Number(analysis.lengthM.toFixed(1)),
          diameter_m: Number(analysis.diameterM.toFixed(1)),
          gap_m: analysis.hasOpenGap ? Number(analysis.gapM.toFixed(1)) : null,
          num_points: analysis.numPoints,
          num_subpaths: paths.length,
          valid: analysis.valid,
          ...(meta.message ? { commit_message: meta.message } : {}),
          ...(meta.branch ? { branch: meta.branch } : {}),
          ...(meta.timestamp ? { timestamp: meta.timestamp } : {}),
        },
        geometry,
      },
    ],
  };
}

export function parseGeoJSON(obj) {
  const data = typeof obj === "string" ? JSON.parse(obj) : obj;
  const rawLines = [];
  let props = {};

  const extract = (geom) => {
    if (!geom) return;
    if (geom.type === "LineString" && Array.isArray(geom.coordinates)) rawLines.push(geom.coordinates);
    else if (geom.type === "MultiLineString" && Array.isArray(geom.coordinates)) {
      for (const line of geom.coordinates) if (Array.isArray(line) && line.length) rawLines.push(line);
    }
  };

  if (data.type === "FeatureCollection" && Array.isArray(data.features)) {
    for (const f of data.features) {
      if (f?.geometry && (f.geometry.type === "LineString" || f.geometry.type === "MultiLineString")) {
        if (!Object.keys(props).length && f.properties) props = f.properties;
        extract(f.geometry);
      }
    }
  } else if (data.type === "Feature" && data.geometry) {
    props = data.properties || {};
    extract(data.geometry);
  } else if (data.type === "LineString" || data.type === "MultiLineString") {
    extract(data);
  }

  const paths = rawLines
    .map((line) =>
      line
        .filter((c) => Array.isArray(c) && c.length >= 2)
        .map((c) => [Number(c[1]), Number(c[0])])
        .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
    )
    .filter((p) => p.length > 0);

  if (!paths.length) throw new Error("GeoJSON contains no LineString or MultiLineString coordinates");
  return { paths, properties: props };
}

export function routeToGPX(pathsOrPoints, meta = {}) {
  const paths = normalizePaths(pathsOrPoints);
  const name = (meta.name || "LTL Route").replace(/[<>&"']/g, "");
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="LTL Studio" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${name}</name></metadata>`,
    `  <trk><name>${name}</name>`,
  ];
  for (const sub of paths) {
    lines.push("    <trkseg>");
    for (const [lat, lon] of sub) {
      lines.push(`      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"></trkpt>`);
    }
    lines.push("    </trkseg>");
  }
  lines.push("  </trk>", "</gpx>");
  return lines.join("\n") + "\n";
}

export function parseGPX(xmlText) {
  const ptRegex =
    /<(?:trkpt|rtept)\b[^>]*\blat=["']([^"']+)["'][^>]*\blon=["']([^"']+)["']|<(?:trkpt|rtept)\b[^>]*\blon=["']([^"']+)["'][^>]*\blat=["']([^"']+)["']/gi;

  const extractPts = (chunk) => {
    const pts = [];
    ptRegex.lastIndex = 0;
    let m;
    while ((m = ptRegex.exec(chunk)) !== null) {
      const lat = Number(m[1] !== undefined ? m[1] : m[4]);
      const lon = Number(m[2] !== undefined ? m[2] : m[3]);
      if (Number.isFinite(lat) && Number.isFinite(lon)) pts.push([lat, lon]);
    }
    return pts;
  };

  const paths = [];
  const segRegex = /<trkseg\b[^>]*>([\s\S]*?)<\/trkseg>/gi;
  let sm;
  while ((sm = segRegex.exec(xmlText)) !== null) {
    const pts = extractPts(sm[1]);
    if (pts.length) paths.push(pts);
  }
  if (!paths.length) {
    const pts = extractPts(xmlText);
    if (pts.length) paths.push(pts);
  }
  if (!paths.length) throw new Error("No <trkpt> or <rtept> coordinates found in GPX");
  return { paths, properties: {} };
}
