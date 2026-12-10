/**
 * LTL Studio — Pure Vanilla JS Manual Node/Edge Route Editor & Git Workspace.
 *
 * Blender-inspired Vertex / Edge editing model:
 *   - Vertex mode (1 / Tab): click any outermost endpoint to extend by default;
 *     click any other subpath's endpoint to snap-join automatically; drag any node to move.
 *   - Edge mode (2 / Tab): click any edge (Shift+Click for span) to delete/split,
 *     subdivide (S / double-click), or drag its midpoint diamond to bend live.
 *   - Dual-mode HUD delta: vs HEAD when idle; switches to live EDIT/SNAP delta +
 *     live Convex Hull & Rotating Calipers preview during any drag or placement.
 */

import { renderScoreHistoryChart } from "./chart.js";
import { diffRoutes } from "./diff.js";
import {
  analyzeRoute,
  clonePaths,
  countTotalPoints,
  deleteEdgeSpan,
  haversineMeters,
  joinSubpaths,
  normalizePaths,
  parseGPX,
  parseGeoJSON,
  routeToGPX,
  routeToGeoJSON,
  splitSubpathAt,
  subdivideEdge,
} from "./geom.js";
import { LTLGitRepo } from "./git.js";

const DEFAULT_SEED_PATHS = [
  [
    [40.75175, -73.88842],
    [40.75198, -73.88556],
    [40.75223, -73.88266],
    [40.75241, -73.88072],
    [40.75567, -73.88122],
    [40.75548, -73.88316],
    [40.75522, -73.88606],
    [40.75498, -73.88894],
    [40.75232, -73.88852],
  ],
];

const SUBPATH_COLORS = ["#3b82f6", "#f97316", "#e879f9", "#facc15", "#14b8a6", "#fb7185", "#a78bfa", "#84cc16"];
const LANE_COLORS = ["#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#f472b6", "#fb7185"];
const GH_STORAGE_KEY = "ltl_studio_gh_config_v1";
const UNITS_STORAGE_KEY = "ltl_studio_units_v1";

const M_PER_MI = 1609.344;
const FT_PER_M = 3.280839895;
const KM_PER_MI = 1.609344;
const SVG_NS = "http://www.w3.org/2000/svg";

const $ = (id) => document.getElementById(id);
const subpathColor = (pIdx) => SUBPATH_COLORS[pIdx % SUBPATH_COLORS.length];

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function loadSavedUnits() {
  try {
    return localStorage.getItem(UNITS_STORAGE_KEY) === "mi" ? "mi" : "km";
  } catch {
    return "km";
  }
}

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------

const state = {
  repo: null,
  draftPaths: [],
  undoStack: [],
  redoStack: [],
  mode: "vertex", // 'vertex' | 'edge'
  units: loadSavedUnits(), // 'km' | 'mi'
  selectedVertex: null, // { pathIdx, pointIdx }
  selectedEdge: null, // { pathIdx, startEdge, endEdge }
  hoverEdge: null, // { pathIdx, edgeIdx }
  snapEndpoint: null, // { pathIdx, pointIdx }
  pendingNewSubpath: false,
  streetViewPick: false,
  contextLatLng: null,
  dragBaseAnalysis: null,
  dragLatLng: null,
  editPeak: null, // { score, delta, latLon, prevScore, trend }
  showHints: true,
  showDiff: true,
  basemap: "satellite",
  compareCommitId: null,
  historyChart: { scope: "branch", metric: "score" },
  hoverLatLng: null,
  forkTargetCommitId: null,
  lastAnalysis: null,
};

// ---------------------------------------------------------------------------
// Formatting, External Links & UI Helpers
// ---------------------------------------------------------------------------

let toastTimer = null;
function showToast(msg, ms = 2500) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
}

function downloadText(filename, text, mime = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const isImperial = () => state.units === "mi";
const distUnitLabel = () => (isImperial() ? "mi" : "km");
const phiUnitLabel = () => (isImperial() ? "/mi" : "/km");
const metersToUnit = (m) => (isImperial() ? m / M_PER_MI : m / 1000);
const phiToUnit = (phiKm) => (isImperial() ? phiKm * KM_PER_MI : phiKm);
const formatDist = (m, d = 2) => `${metersToUnit(m).toFixed(d)} ${distUnitLabel()}`;

function formatGap(meters) {
  if (isImperial()) {
    const ft = meters * FT_PER_M;
    return ft < 528 ? `${ft.toFixed(0)} ft` : `${(meters / M_PER_MI).toFixed(2)} mi`;
  }
  return `${meters.toFixed(0)} m`;
}

function formatDelta(val, digits = 3, unit = "", { withArrow = false } = {}) {
  if (!Number.isFinite(val) || Math.abs(val) < Math.pow(10, -digits) * 0.5) {
    return { text: "", cls: "delta-neu" };
  }
  const arrow = withArrow ? (val > 0 ? "▲ " : "▼ ") : "";
  return {
    text: `${arrow}${val > 0 ? "+" : ""}${val.toFixed(digits)}${unit}`,
    cls: val > 0 ? "delta-pos" : "delta-neg",
  };
}

function openStreetView(lat, lng) {
  window.open(`https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lng.toFixed(6)}`, "_blank", "noopener,noreferrer");
  showToast(`Opened Street View (${lat.toFixed(5)}, ${lng.toFixed(5)})`);
}

function openGoogleMaps(lat, lng) {
  window.open(`https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`, "_blank", "noopener,noreferrer");
  showToast(`Opened Google Maps (${lat.toFixed(5)}, ${lng.toFixed(5)})`);
}

function hideContextMenu() {
  $("map-context-menu").classList.add("hidden");
  state.contextLatLng = null;
}

function showContextMenu(clientX, clientY, latlng) {
  const menu = $("map-context-menu");
  state.contextLatLng = latlng;
  menu.classList.remove("hidden");
  menu.style.left = `${Math.max(8, Math.min(clientX, window.innerWidth - (menu.offsetWidth || 190) - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(clientY, window.innerHeight - (menu.offsetHeight || 110) - 8))}px`;
}

function getSelectedEndpointInfo() {
  if (state.mode !== "vertex" || !state.selectedVertex) return null;
  const { pathIdx, pointIdx } = state.selectedVertex;
  const sub = state.draftPaths[pathIdx];
  if (!sub || pointIdx < 0 || pointIdx >= sub.length) return null;
  if (sub.length === 1) return { pathIdx, pointIdx: 0, end: "finish" };
  if (pointIdx === 0) return { pathIdx, pointIdx: 0, end: "start" };
  if (pointIdx === sub.length - 1) return { pathIdx, pointIdx: sub.length - 1, end: "finish" };
  return null;
}

const getHeadPaths = () => (state.repo?.headCommit ? normalizePaths(state.repo.headCommit.paths) : []);
const getBaselineCommit = () =>
  state.compareCommitId && state.repo.commits[state.compareCommitId]
    ? state.repo.commits[state.compareCommitId]
    : state.repo?.headCommit || null;

function loadDraftFromHead({ clearHistory = true, fit = false } = {}) {
  const head = state.repo.headCommit;
  state.draftPaths = head ? clonePaths(head.paths) : [];
  state.selectedVertex = null;
  state.selectedEdge = null;
  state.snapEndpoint = null;
  state.pendingNewSubpath = false;
  state.compareCommitId = null;
  hideCursorHUD({ resetPeak: true });
  if (clearHistory) {
    state.undoStack = [];
    state.redoStack = [];
  }
  renderAll();
  if (fit) fitRouteBounds();
}

// ---------------------------------------------------------------------------
// Leaflet Map Setup
// ---------------------------------------------------------------------------

const map = L.map("map", {
  center: [40.7536, -73.8848],
  zoom: 16,
  zoomControl: false,
  doubleClickZoom: false,
  preferCanvas: true,
});

L.control.zoom({ position: "bottomright" }).addTo(map);
let scaleControl = null;
function rebuildScaleControl() {
  if (scaleControl) map.removeControl(scaleControl);
  scaleControl = L.control.scale({ position: "bottomright", metric: !isImperial(), imperial: isImperial(), maxWidth: 160 }).addTo(map);
}
rebuildScaleControl();

const layers = {
  satellite: L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 21,
    maxNativeZoom: 19,
    attribution: "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics",
  }),
  streets: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 21,
    maxNativeZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }),
};
layers.satellite.addTo(map);

const hintLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const previewLayer = L.layerGroup().addTo(map);
const markerLayer = L.layerGroup().addTo(map);
const vertexLayer = L.layerGroup().addTo(map);

// ---------------------------------------------------------------------------
// Undo / Redo & Screen-Space Hit Testing
// ---------------------------------------------------------------------------

const snapshotDraft = () => ({
  paths: clonePaths(state.draftPaths),
  selectedVertex: state.selectedVertex ? { ...state.selectedVertex } : null,
});

function pushUndo() {
  state.undoStack.push(snapshotDraft());
  if (state.undoStack.length > 80) state.undoStack.shift();
  state.redoStack = [];
  updateUndoButtons();
}

function applySnapshot(fromStack, toStack) {
  if (!fromStack.length) return;
  toStack.push(snapshotDraft());
  const snap = fromStack.pop();
  state.draftPaths = snap.paths;
  state.selectedVertex = snap.selectedVertex;
  state.selectedEdge = null;
  state.hoverEdge = null;
  state.snapEndpoint = null;
  state.pendingNewSubpath = false;
  state.dragBaseAnalysis = null;
  state.dragLatLng = null;
  hideCursorHUD({ resetPeak: true });
  renderAll();
}

const undo = () => applySnapshot(state.undoStack, state.redoStack);
const redo = () => applySnapshot(state.redoStack, state.undoStack);
const updateUndoButtons = () => {
  $("btn-undo").disabled = state.undoStack.length === 0;
  $("btn-redo").disabled = state.redoStack.length === 0;
};

function sanitizeSelection() {
  if (state.selectedVertex) {
    const sub = state.draftPaths[state.selectedVertex.pathIdx];
    if (!sub || state.selectedVertex.pointIdx < 0 || state.selectedVertex.pointIdx >= sub.length) {
      state.selectedVertex = null;
    }
  }
  if (state.selectedEdge) {
    const sub = state.draftPaths[state.selectedEdge.pathIdx];
    const maxE = sub ? sub.length - 2 : -1;
    if (maxE < 0 || state.selectedEdge.startEdge > maxE || state.selectedEdge.endEdge > maxE) {
      state.selectedEdge = null;
    }
  }
}

function findSnapEndpoint(latlng, excludePathIdx, maxPx = 24) {
  if (!latlng) return null;
  const clickPt = map.latLngToContainerPoint(latlng);
  let best = null;
  let bestDist = maxPx;
  for (let pIdx = 0; pIdx < state.draftPaths.length; pIdx++) {
    if (pIdx === excludePathIdx) continue;
    const sub = state.draftPaths[pIdx];
    if (!sub.length) continue;
    const epIdxs = sub.length === 1 ? [0] : [0, sub.length - 1];
    for (const pointIdx of epIdxs) {
      const pt = map.latLngToContainerPoint(sub[pointIdx]);
      const d = Math.hypot(pt.x - clickPt.x, pt.y - clickPt.y);
      if (d < bestDist) {
        bestDist = d;
        best = { pathIdx: pIdx, pointIdx };
      }
    }
  }
  return best;
}

function pointSegDist2Px(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const wx = px - ax, wy = py - ay;
  const c1 = wx * vx + wy * vy;
  if (c1 <= 0) return wx * wx + wy * wy;
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) return (px - bx) ** 2 + (py - by) ** 2;
  const t = c1 / c2;
  return (px - (ax + t * vx)) ** 2 + (py - (ay + t * vy)) ** 2;
}

function hitTestEdge(latlng, maxPx = 12) {
  if (!latlng || !state.draftPaths.length) return null;
  const clickPt = map.latLngToContainerPoint(latlng);
  const b = map.getBounds().pad(0.05);
  const south = b.getSouth(), north = b.getNorth();
  const west = b.getWest(), east = b.getEast();
  let best = null;
  let bestD2 = maxPx * maxPx;

  for (let pIdx = 0; pIdx < state.draftPaths.length; pIdx++) {
    const sub = state.draftPaths[pIdx];
    for (let i = 0; i < sub.length - 1; i++) {
      const a = sub[i];
      const c = sub[i + 1];
      // Segment bbox vs viewport bbox (handles long zoomed-in segments whose endpoints are off-screen!)
      if (
        Math.max(a[0], c[0]) < south ||
        Math.min(a[0], c[0]) > north ||
        Math.max(a[1], c[1]) < west ||
        Math.min(a[1], c[1]) > east
      ) {
        continue;
      }
      const pa = map.latLngToContainerPoint(a);
      const pb = map.latLngToContainerPoint(c);
      if (
        clickPt.x < Math.min(pa.x, pb.x) - maxPx ||
        clickPt.x > Math.max(pa.x, pb.x) + maxPx ||
        clickPt.y < Math.min(pa.y, pb.y) - maxPx ||
        clickPt.y > Math.max(pa.y, pb.y) + maxPx
      ) {
        continue;
      }
      const d2 = pointSegDist2Px(clickPt.x, clickPt.y, pa.x, pa.y, pb.x, pb.y);
      if (d2 < bestD2) {
        bestD2 = d2;
        best = { pathIdx: pIdx, edgeIdx: i };
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Direct Path Operations
// ---------------------------------------------------------------------------

function executeSnapJoin(fromEp, targetEp) {
  try {
    const res = joinSubpaths(state.draftPaths, fromEp, targetEp);
    const bridgeM = haversineMeters(res.bridge[0], res.bridge[1]);
    pushUndo();
    state.draftPaths = res.paths;
    state.selectedVertex = null;
    state.snapEndpoint = null;
    state.pendingNewSubpath = false;
    hideCursorHUD({ resetPeak: true });
    renderAll();
    showToast(`Connected paths (+${formatGap(bridgeM)}) → ${state.draftPaths.length} path${state.draftPaths.length === 1 ? "" : "s"}`);
  } catch (err) {
    showToast(err.message);
  }
}

function deleteVertexAt(pathIdx, pointIdx) {
  const sub = state.draftPaths[pathIdx];
  if (!sub || pointIdx < 0 || pointIdx >= sub.length) return;
  if (state.draftPaths.length === 1 && sub.length <= 2) {
    showToast("Keep at least 2 vertices (use Clear to start blank)");
    return;
  }
  const wasEp = pointIdx === 0 || pointIdx === sub.length - 1;
  pushUndo();
  sub.splice(pointIdx, 1);
  if (sub.length === 0) {
    state.draftPaths.splice(pathIdx, 1);
    state.selectedVertex = null;
  } else if (wasEp && state.selectedVertex?.pathIdx === pathIdx) {
    state.selectedVertex = { pathIdx, pointIdx: pointIdx === 0 ? 0 : sub.length - 1 };
  } else {
    state.selectedVertex = null;
  }
  state.snapEndpoint = null;
  renderAll();
}

function splitSelectedVertex() {
  if (!state.selectedVertex) return;
  try {
    const res = splitSubpathAt(state.draftPaths, state.selectedVertex.pathIdx, state.selectedVertex.pointIdx);
    pushUndo();
    state.draftPaths = res.paths;
    state.selectedVertex = null;
    renderAll();
    showToast(`Split into ${state.draftPaths.length} subpaths`);
  } catch (err) {
    showToast(err.message);
  }
}

function deleteSelectedEdges() {
  if (!state.selectedEdge) return;
  const { pathIdx, startEdge, endEdge } = state.selectedEdge;
  try {
    const res = deleteEdgeSpan(state.draftPaths, pathIdx, startEdge, endEdge);
    pushUndo();
    state.draftPaths = res.paths;
    state.selectedEdge = null;
    state.hoverEdge = null;
    renderAll();
    showToast(
      res.split
        ? `Deleted ${res.removedCount} edge${res.removedCount === 1 ? "" : "s"} → split into ${state.draftPaths.length} subpaths`
        : `Deleted ${res.removedCount} edge${res.removedCount === 1 ? "" : "s"}`
    );
  } catch (err) {
    showToast(err.message);
  }
}

function subdivideSelectedEdge(customLatLon = null) {
  if (!state.selectedEdge) return;
  const { pathIdx, startEdge, endEdge } = state.selectedEdge;
  if (startEdge !== endEdge) return showToast("Select a single edge to subdivide");
  try {
    const res = subdivideEdge(state.draftPaths, pathIdx, startEdge, customLatLon);
    pushUndo();
    state.draftPaths = res.paths;
    state.selectedEdge = { pathIdx, startEdge, endEdge: startEdge };
    renderAll();
    showToast("Subdivided edge");
  } catch (err) {
    showToast(err.message);
  }
}

function startNewSubpath(atLatLng = null) {
  state.streetViewPick = false;
  if (state.mode !== "vertex") setMode("vertex");
  if (atLatLng) {
    pushUndo();
    state.draftPaths.push([[atLatLng.lat, atLatLng.lng]]);
    state.selectedVertex = { pathIdx: state.draftPaths.length - 1, pointIdx: 0 };
    state.pendingNewSubpath = false;
    renderAll();
    showToast(`Started subpath P${state.draftPaths.length} — click to extend`);
    return;
  }
  state.pendingNewSubpath = true;
  state.selectedVertex = null;
  state.snapEndpoint = null;
  updateCursorAndRail();
  renderPreviewOverlay();
  updateToolBanner();
  showToast(`Click anywhere on map to start subpath P${state.draftPaths.length + 1}`);
}

// ---------------------------------------------------------------------------
// Live Hints Engine (Convex Hull, Rotating Calipers & Reuleaux ΔD=0 Envelope)
// ---------------------------------------------------------------------------

let rafRender = false;
function scheduleRender(includeVertices = false) {
  if (rafRender) return;
  rafRender = true;
  requestAnimationFrame(() => {
    rafRender = false;
    renderMapAndHUD({ rebuildVertices: includeVertices });
  });
}

let rafPreview = false;
function schedulePreview() {
  if (rafPreview) return;
  rafPreview = true;
  requestAnimationFrame(() => {
    rafPreview = false;
    renderPreviewOverlay();
  });
}

function compareHullAndCalipers(prev, next) {
  if (!prev || !next) return { hullChanged: false, calipersChanged: false, deltaDiamM: 0 };
  const deltaDiamM = (next.diameterM || 0) - (prev.diameterM || 0);

  let calipersChanged = Math.abs(deltaDiamM) > 0.35;
  if (!calipersChanged && prev.caliperLatLon && next.caliperLatLon) {
    const [p1, p2] = prev.caliperLatLon;
    const [n1, n2] = next.caliperLatLon;
    const same = haversineMeters(p1, n1) <= 0.5 && haversineMeters(p2, n2) <= 0.5;
    const swap = haversineMeters(p1, n2) <= 0.5 && haversineMeters(p2, n1) <= 0.5;
    calipersChanged = !(same || swap);
  } else if (Boolean(prev.caliperLatLon) !== Boolean(next.caliperLatLon)) {
    calipersChanged = true;
  }

  const ph = prev.hullLatLon || [];
  const nh = next.hullLatLon || [];
  let hullChanged = ph.length !== nh.length;
  if (!hullChanged) {
    for (let i = 0; i < ph.length; i++) {
      if (haversineMeters(ph[i], nh[i]) > 0.35) {
        hullChanged = true;
        break;
      }
    }
  }
  return { hullChanged, calipersChanged, deltaDiamM };
}

function renderHints(analysis, prevAnalysis = null) {
  hintLayer.clearLayers();
  if (!state.showHints || !analysis) return null;

  const diffInfo = prevAnalysis
    ? compareHullAndCalipers(prevAnalysis, analysis)
    : { hullChanged: false, calipersChanged: false, deltaDiamM: 0 };
  const { hullChanged, calipersChanged, deltaDiamM } = diffInfo;
  const grew = calipersChanged && deltaDiamM > 0.35;
  const shrank = calipersChanged && deltaDiamM < -0.35;

  // Faint ghost of pre-edit hull / calipers when mid-edit changes them
  if (prevAnalysis && hullChanged && prevAnalysis.hullLatLon.length >= 3) {
    L.polyline([...prevAnalysis.hullLatLon, prevAnalysis.hullLatLon[0]], {
      color: "#ef4444",
      weight: 1.5,
      dashArray: "4 5",
      opacity: 0.32,
      interactive: false,
    }).addTo(hintLayer);
  }
  if (prevAnalysis && calipersChanged && prevAnalysis.caliperLatLon) {
    L.polyline(prevAnalysis.caliperLatLon, {
      color: "#ef4444",
      weight: 1.6,
      dashArray: "4 4",
      opacity: 0.3,
      interactive: false,
    }).addTo(hintLayer);
  }

  // Exact Reuleaux zero-D_hull-cost green flank zone (outside hull, inside radius-D hull disk intersection)
  if (analysis.zeroCostEnvelopeLatLon.length >= 3) {
    const rings =
      analysis.hullLatLon.length >= 3
        ? [analysis.zeroCostEnvelopeLatLon, analysis.hullLatLon]
        : [analysis.zeroCostEnvelopeLatLon];
    L.polygon(rings, {
      color: "#22c55e",
      weight: 1.4,
      dashArray: "4 5",
      opacity: 0.72,
      fillColor: "#22c55e",
      fillOpacity: 0.22,
      interactive: false,
    }).addTo(hintLayer);
  }

  // Convex Hull polygon
  if (analysis.hullLatLon.length >= 3) {
    L.polyline([...analysis.hullLatLon, analysis.hullLatLon[0]], {
      color: hullChanged ? (shrank ? "#4ade80" : "#f59e0b") : "#ef4444",
      weight: hullChanged ? 2.4 : 1.9,
      dashArray: "6 4",
      opacity: hullChanged ? 0.98 : 0.88,
      interactive: false,
    }).addTo(hintLayer);
  }

  // Rotating Calipers chord + minimalist 8px endpoint dots
  if (analysis.caliperLatLon && analysis.numPoints >= 2) {
    const calColor = grew ? "#fb923c" : shrank ? "#4ade80" : "#ef4444";
    L.polyline(analysis.caliperLatLon, {
      color: calColor,
      weight: calipersChanged ? 2.8 : 2.2,
      opacity: calipersChanged ? 1.0 : 0.88,
      interactive: false,
    }).addTo(hintLayer);

    for (const ll of analysis.caliperLatLon) {
      L.marker(ll, {
        icon: L.divIcon({
          className: "",
          html: `<div class="cal-dot" style="background:${calColor}"></div>`,
          iconSize: [8, 8],
          iconAnchor: [4, 4],
        }),
        interactive: false,
        zIndexOffset: 480,
      }).addTo(hintLayer);
    }
  }

  return diffInfo;
}

function showMidEditGeomNote(diffInfo) {
  const parts = [];
  if (diffInfo.hullChanged) parts.push("Convex hull changed");
  if (diffInfo.calipersChanged) {
    const dM = diffInfo.deltaDiamM;
    parts.push(Math.abs(dM) > 0.35 ? `Rotating calipers ${dM > 0 ? "+" : "-"}${formatGap(Math.abs(dM))}` : "Rotating calipers shifted");
  }
  if (parts.length) $("tool-hint-text").textContent = `Live preview: ${parts.join(" · ")}`;
}

// ---------------------------------------------------------------------------
// Floating Cursor In-Edit Delta, Trend & Peak-Capture HUD
// ---------------------------------------------------------------------------

let peakGhostMarker = null;

function clearPeakGhost() {
  if (peakGhostMarker) {
    map.removeLayer(peakGhostMarker);
    peakGhostMarker = null;
  }
}

function hideCursorHUD({ resetPeak = true } = {}) {
  $("cursor-hud").classList.add("hidden");
  clearPeakGhost();
  if (resetPeak) state.editPeak = null;
}

function updateCursorHUD(liveAnalysis, baseAnalysis, anchorLatLon, { snap = false, diffInfo = null } = {}) {
  if (!liveAnalysis || !baseAnalysis || !anchorLatLon) {
    hideCursorHUD({ resetPeak: false });
    return;
  }

  const delta = liveAnalysis.score - baseAnalysis.score;
  const hasNewCrossing = liveAnalysis.crossingsLatLon.length > baseAnalysis.crossingsLatLon.length;

  if (!state.editPeak) {
    state.editPeak = {
      score: baseAnalysis.score,
      delta: 0,
      latLon: [anchorLatLon[0], anchorLatLon[1]],
      prevScore: liveAnalysis.score,
      trend: 0,
    };
  }

  const stepDiff = liveAnalysis.score - state.editPeak.prevScore;
  if (stepDiff > 1e-6) state.editPeak.trend = 1;
  else if (stepDiff < -1e-6) state.editPeak.trend = -1;
  state.editPeak.prevScore = liveAnalysis.score;

  if (!hasNewCrossing && liveAnalysis.score > state.editPeak.score) {
    state.editPeak.score = liveAnalysis.score;
    state.editPeak.delta = delta;
    state.editPeak.latLon = [anchorLatLon[0], anchorLatLon[1]];
  }

  const offMax = liveAnalysis.score - state.editPeak.score;
  const hasPositivePeak = state.editPeak.delta > 1e-5;
  const isAtPeak = !hasNewCrossing && hasPositivePeak && offMax >= -5e-5;

  const hud = $("cursor-hud");
  hud.classList.remove("hidden");
  hud.classList.toggle("is-peak", isAtPeak);
  hud.classList.toggle("is-crossing", hasNewCrossing);

  // Row 1: live edit delta + instantaneous direction trend + peak/snap/crossing badge
  const dEl = $("ch-delta");
  const dSign = delta > 0 ? "+" : "";
  dEl.textContent = `${dSign}${delta.toFixed(4)}`;
  dEl.className = `ch-delta ${delta > 5e-5 ? "delta-pos" : delta < -5e-5 ? "delta-neg" : "delta-neu"}`;

  const tEl = $("ch-trend");
  if (state.editPeak.trend > 0) {
    tEl.textContent = "↗";
    tEl.className = "ch-trend ch-trend-up";
  } else if (state.editPeak.trend < 0) {
    tEl.textContent = "↘";
    tEl.className = "ch-trend ch-trend-down";
  } else {
    tEl.textContent = "·";
    tEl.className = "ch-trend ch-trend-flat";
  }

  const bEl = $("ch-badge");
  if (hasNewCrossing) {
    bEl.textContent = "✕ CROSS";
    bEl.className = "ch-badge ch-badge-cross";
  } else if (snap) {
    bEl.textContent = "⛓ SNAP";
    bEl.className = "ch-badge ch-badge-snap";
  } else if (isAtPeak) {
    bEl.textContent = "★ MAX";
    bEl.className = "ch-badge ch-badge-peak";
  } else {
    bEl.className = "ch-badge hidden";
  }

  // Row 2: in-edit max value, delta off max, and caliper change if any
  const subParts = [];
  if (hasPositivePeak) {
    subParts.push(`<span>max +${state.editPeak.delta.toFixed(4)}</span>`);
    if (!isAtPeak && offMax < -5e-5) {
      subParts.push(`<span class="ch-off-peak">${offMax.toFixed(4)} off max</span>`);
    }
  } else {
    subParts.push(`<span>vs current path</span>`);
  }
  if (diffInfo?.calipersChanged && Math.abs(diffInfo.deltaDiamM) > 0.35) {
    const grew = diffInfo.deltaDiamM > 0;
    subParts.push(
      `<span class="${grew ? "ch-cal-grow" : "ch-cal-shrink"}">D ${grew ? "+" : "-"}${formatGap(Math.abs(diffInfo.deltaDiamM))}</span>`
    );
  }
  $("ch-sub").innerHTML = subParts.join(" · ");

  // Position cleanly beside edited node/cursor inside #map bounds
  const pt = map.latLngToContainerPoint(anchorLatLon);
  const mapRect = $("map").getBoundingClientRect();
  const boxW = hud.offsetWidth || 165;
  const boxH = hud.offsetHeight || 44;
  let left = pt.x + 18;
  let top = pt.y - boxH - 14;
  if (left + boxW > mapRect.width - 12) left = pt.x - boxW - 18;
  if (top < 12) top = pt.y + 18;
  hud.style.left = `${Math.max(12, left)}px`;
  hud.style.top = `${Math.max(12, Math.min(top, mapRect.height - boxH - 12))}px`;

  // Plant subtle golden ghost ring at the exact spatial peak coordinate when moving off peak!
  if (hasPositivePeak && !isAtPeak && state.editPeak.latLon) {
    const peakPt = map.latLngToContainerPoint(state.editPeak.latLon);
    if (Math.hypot(peakPt.x - pt.x, peakPt.y - pt.y) > 7) {
      if (!peakGhostMarker) {
        peakGhostMarker = L.marker(state.editPeak.latLon, {
          icon: L.divIcon({ className: "", html: `<div class="peak-ghost-dot"></div>`, iconSize: [11, 11], iconAnchor: [5.5, 5.5] }),
          interactive: false,
          zIndexOffset: 880,
        }).addTo(map);
      } else {
        peakGhostMarker.setLatLng(state.editPeak.latLon);
      }
      return;
    }
  }
  clearPeakGhost();
}

// ---------------------------------------------------------------------------
// Core Map, Node, Edge, Preview & HUD Renderers
// ---------------------------------------------------------------------------

function renderAll() {
  sanitizeSelection();
  renderMapAndHUD({ rebuildVertices: true });
  renderGitSidebar();
  updateToolBanner();
  updateUndoButtons();
  if (!$("modal-history").classList.contains("hidden")) renderHistoryModal();
}

function updateCursorAndRail() {
  $("btn-new-subpath").classList.toggle("active-pending", state.pendingNewSubpath);
  $("btn-streetview").classList.toggle("active-sv", state.streetViewPick);
  const extending = state.mode === "vertex" && (state.pendingNewSubpath || getSelectedEndpointInfo() !== null);
  $("map").classList.toggle("cursor-crosshair", state.streetViewPick || extending);
}

function renderSubpathBar(analysis) {
  const bar = $("subpath-bar");
  const n = state.draftPaths.length;
  if (n <= 1) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  bar.classList.remove("hidden");
  bar.innerHTML = "";

  for (let pIdx = 0; pIdx < n; pIdx++) {
    const col = subpathColor(pIdx);
    const lenStr = formatDist(analysis.subpathLengthsM?.[pIdx] || 0, 2);
    const active =
      (state.mode === "vertex" && state.selectedVertex?.pathIdx === pIdx) ||
      (state.mode === "edge" && state.selectedEdge?.pathIdx === pIdx);

    const chip = document.createElement("div");
    chip.className = `subpath-chip${active ? " is-active" : ""}`;
    chip.innerHTML = `<span class="sp-swatch" style="background:${col}"></span><span>P${pIdx + 1} · ${lenStr}</span><button type="button" class="sp-del" title="Delete Path ${pIdx + 1}">✕</button>`;
    chip.addEventListener("click", (ev) => {
      if (ev.target.closest(".sp-del")) {
        ev.stopPropagation();
        pushUndo();
        state.draftPaths.splice(pIdx, 1);
        state.selectedVertex = null;
        state.selectedEdge = null;
        renderAll();
        showToast(`Deleted Path P${pIdx + 1}`);
        return;
      }
      const sub = state.draftPaths[pIdx];
      if (state.mode === "vertex" && sub.length) {
        state.selectedVertex = { pathIdx: pIdx, pointIdx: sub.length - 1 };
        state.pendingNewSubpath = false;
      }
      renderMapAndHUD({ rebuildVertices: true });
      updateToolBanner();
      if (sub.length >= 2) map.panInsideBounds(L.latLngBounds(sub), { animate: true });
      else if (sub.length === 1) map.panTo(sub[0], { animate: true });
    });
    bar.appendChild(chip);
  }

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "subpath-chip subpath-chip-add";
  addBtn.textContent = "+ Subpath";
  addBtn.addEventListener("click", () => startNewSubpath());
  bar.appendChild(addBtn);
}

function renderMapAndHUD({ rebuildVertices = false } = {}) {
  const paths = state.draftPaths;
  const baseCommit = getBaselineCommit();
  const basePaths = baseCommit ? normalizePaths(baseCommit.paths) : [];
  const analysis = analyzeRoute(paths);
  state.lastAnalysis = analysis;

  const diff = diffRoutes(basePaths, paths);
  const headDiff = diffRoutes(getHeadPaths(), paths);

  // 1. Header Telemetry (ALWAYS live LTL Score + commit-level running delta vs HEAD)
  updateHUD(analysis, baseCommit?.metrics || null, headDiff.isDirty);
  updateCursorAndRail();
  renderSubpathBar(analysis);

  // 2. Geometric Hints (Convex Hull, Rotating Calipers & Green ΔD=0 Reuleaux Zone)
  const hintDiff = renderHints(analysis, state.dragBaseAnalysis);
  if (state.dragBaseAnalysis) {
    updateCursorHUD(analysis, state.dragBaseAnalysis, state.dragLatLng, { diffInfo: hintDiff });
    if (hintDiff && (hintDiff.hullChanged || hintDiff.calipersChanged)) showMidEditGeomNote(hintDiff);
    else updateToolBanner();
  }

  // 3. Solid Route Polylines (no edge casing)
  routeLayer.clearLayers();
  const multi = paths.length > 1;
  if (state.showDiff && diff.isDirty) {
    for (const seg of diff.removedPolylines) {
      L.polyline(seg, { color: "#f87171", weight: 3.2, dashArray: "6 5", opacity: 0.82, interactive: false }).addTo(routeLayer);
    }
    for (const grp of diff.unchangedGroups) {
      for (const seg of grp.polylines) {
        L.polyline(seg, { color: subpathColor(grp.pathIdx), weight: 3.6, opacity: multi ? 0.68 : 0.92, interactive: false }).addTo(routeLayer);
      }
    }
    for (const grp of diff.addedGroups) {
      const col = multi ? subpathColor(grp.pathIdx) : "#22d3ee";
      for (const seg of grp.polylines) {
        L.polyline(seg, { color: col, weight: 4.0, opacity: 1.0, interactive: false }).addTo(routeLayer);
      }
    }
  } else {
    for (let pIdx = 0; pIdx < paths.length; pIdx++) {
      if (paths[pIdx].length < 2) continue;
      L.polyline(paths[pIdx], { color: subpathColor(pIdx), weight: 3.8, opacity: 0.96, interactive: false }).addTo(routeLayer);
    }
  }

  // Open-loop gap dashed connector when consolidated into 1 path
  if (paths.length === 1 && paths[0].length >= 2) {
    const gapOk = analysis.gapM > 1e-3 && analysis.gapM <= 100.0;
    L.polyline([paths[0][0], paths[0][paths[0].length - 1]], {
      color: gapOk ? "#4ade80" : "#ef4444",
      weight: 2.2,
      dashArray: "4 5",
      opacity: 0.9,
      interactive: false,
    }).addTo(routeLayer);
  }

  // 4. True 2D Self-Intersection Markers (only actual path crossings)
  markerLayer.clearLayers();
  for (const c of analysis.crossingsLatLon.slice(0, 30)) {
    const label = c.pathA === c.pathB ? `Self-intersection on P${c.pathA + 1}` : `Intersection (P${c.pathA + 1} × P${c.pathB + 1})`;
    L.marker(c.latLon, {
      icon: L.divIcon({ className: "", html: `<div class="violation-dot" title="${escapeHtml(label)}"></div>`, iconSize: [12, 12], iconAnchor: [6, 6] }),
      zIndexOffset: 900,
    }).addTo(markerLayer);
  }

  // 5. Working-Tree Sidebar Controls
  const dirty = headDiff.isDirty;
  $("hud-dirty").textContent = dirty ? "UNCOMMITTED" : "CLEAN";
  $("hud-dirty").className = dirty ? "badge-dirty" : "badge-clean";
  $("btn-commit").disabled = !dirty && countTotalPoints(paths) > 0 && state.repo.headCommit !== null;
  $("btn-discard").disabled = !dirty;

  const diffChip = $("diff-summary");
  if (state.compareCommitId) {
    diffChip.textContent = `Diff vs ${state.compareCommitId.slice(0, 7)}: +${diff.addedCount} / -${diff.removedCount}`;
    diffChip.className = "diff-chip dirty";
  } else if (dirty) {
    diffChip.textContent = `+${headDiff.addedCount} added / -${headDiff.removedCount} removed`;
    diffChip.className = "diff-chip dirty";
  } else {
    diffChip.textContent = "Clean (matches HEAD)";
    diffChip.className = "diff-chip";
  }

  if (rebuildVertices) renderInteractiveNodes();
}

function bindVertexMarker(marker, pIdx, idx, isEndpoint) {
  let didDrag = false;
  marker.on("dragstart", (ev) => {
    didDrag = false;
    previewLayer.clearLayers();
    pushUndo();
    const ll = ev.target.getLatLng();
    state.dragBaseAnalysis = state.lastAnalysis;
    state.dragLatLng = [ll.lat, ll.lng];
    state.editPeak = null;
  });
  marker.on("drag", (ev) => {
    didDrag = true;
    const ll = ev.target.getLatLng();
    state.draftPaths[pIdx][idx] = [ll.lat, ll.lng];
    state.dragLatLng = [ll.lat, ll.lng];
    scheduleRender(false);
  });
  marker.on("dragend", (ev) => {
    const ll = ev.target.getLatLng();
    state.draftPaths[pIdx][idx] = [ll.lat, ll.lng];
    state.dragBaseAnalysis = null;
    state.dragLatLng = null;
    hideCursorHUD({ resetPeak: true });
    renderMapAndHUD({ rebuildVertices: true });
    if (isEndpoint) renderPreviewOverlay();
    updateToolBanner();
    setTimeout(() => { didDrag = false; }, 40);
  });
  marker.on("click", (ev) => {
    L.DomEvent.stopPropagation(ev);
    hideContextMenu();
    if (didDrag) return;
    const ll = state.draftPaths[pIdx]?.[idx];
    if (state.streetViewPick || ev.originalEvent?.altKey) {
      state.streetViewPick = false;
      updateCursorAndRail();
      if (ll) openStreetView(ll[0], ll[1]);
      return;
    }
    if (isEndpoint) {
      const curEp = getSelectedEndpointInfo();
      if (curEp && curEp.pathIdx !== pIdx) {
        executeSnapJoin(curEp, { pathIdx: pIdx, pointIdx: idx });
        return;
      }
    }
    const alreadySel = state.selectedVertex?.pathIdx === pIdx && state.selectedVertex?.pointIdx === idx;
    state.selectedVertex = alreadySel ? null : { pathIdx: pIdx, pointIdx: idx };
    state.pendingNewSubpath = false;
    state.snapEndpoint = null;
    hideCursorHUD({ resetPeak: true });
    renderMapAndHUD({ rebuildVertices: true });
    renderPreviewOverlay();
    updateToolBanner();
  });
  marker.on("contextmenu", (ev) => {
    L.DomEvent.stopPropagation(ev);
    L.DomEvent.preventDefault(ev);
    deleteVertexAt(pIdx, idx);
  });
}

function renderInteractiveNodes() {
  vertexLayer.clearLayers();
  if (!state.draftPaths.length) return;
  if (state.mode === "edge") return renderEdgeModeOverlay();

  const activeEp = getSelectedEndpointInfo();
  const bounds = map.getBounds().pad(0.08);

  // 1. Endpoint nodes (always visible for every subpath)
  for (let pIdx = 0; pIdx < state.draftPaths.length; pIdx++) {
    const sub = state.draftPaths[pIdx];
    if (!sub.length) continue;
    const col = subpathColor(pIdx);
    const epIdxs = sub.length === 1 ? [0] : [0, sub.length - 1];
    for (const idx of epIdxs) {
      const isActive = activeEp?.pathIdx === pIdx && activeEp?.pointIdx === idx;
      const isSnap = state.snapEndpoint?.pathIdx === pIdx && state.snapEndpoint?.pointIdx === idx;
      const cls = `ep-node${isActive ? " ep-active" : ""}${isSnap ? " ep-snap-target" : ""}`;
      const m = L.marker(sub[idx], {
        draggable: true,
        icon: L.divIcon({ className: "", html: `<div class="${cls}" style="background:${col}"></div>`, iconSize: [14, 14], iconAnchor: [7, 7] }),
        zIndexOffset: isActive || isSnap ? 850 : 760,
      }).addTo(vertexLayer);
      bindVertexMarker(m, pIdx, idx, true);
    }
  }

  // 2. Viewport-culled interior vertex handles
  const visible = [];
  for (let pIdx = 0; pIdx < state.draftPaths.length; pIdx++) {
    const sub = state.draftPaths[pIdx];
    for (let i = 1; i < sub.length - 1; i++) {
      if (bounds.contains(sub[i])) visible.push({ pIdx, idx: i });
    }
  }
  const step = visible.length > 160 ? Math.ceil(visible.length / 160) : 1;
  for (let k = 0; k < visible.length; k += step) {
    const { pIdx, idx } = visible[k];
    const isSel = state.selectedVertex?.pathIdx === pIdx && state.selectedVertex?.pointIdx === idx;
    const m = L.marker(state.draftPaths[pIdx][idx], {
      draggable: true,
      icon: L.divIcon({
        className: "",
        html: `<div class="vtx-handle${isSel ? " vtx-selected" : ""}" style="${isSel ? "" : `border-color:${subpathColor(pIdx)};`}"></div>`,
        iconSize: [10, 10],
        iconAnchor: [5, 5],
      }),
      zIndexOffset: isSel ? 750 : 680,
    }).addTo(vertexLayer);
    bindVertexMarker(m, pIdx, idx, false);
  }
}

function renderEdgeModeOverlay() {
  if (!state.selectedEdge) return;
  const { pathIdx, startEdge, endEdge } = state.selectedEdge;
  const sub = state.draftPaths[pathIdx];
  if (!sub || sub.length < 2) return;

  const lo = Math.min(startEdge, endEdge);
  const hi = Math.max(startEdge, endEdge);
  const segPts = sub.slice(lo, hi + 2);
  if (segPts.length < 2) return;

  const selLine = L.polyline(segPts, { color: "#fbbf24", weight: 5.2, opacity: 1.0, interactive: false }).addTo(vertexLayer);
  for (const pt of [segPts[0], segPts[segPts.length - 1]]) {
    L.circleMarker(pt, { radius: 4.5, color: "#ffffff", weight: 2, fillColor: "#fbbf24", fillOpacity: 1, interactive: false }).addTo(vertexLayer);
  }

  if (lo !== hi) return;
  const a = sub[lo];
  const b = sub[lo + 1];
  const mid = [0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1])];
  const mm = L.marker(mid, {
    draggable: true,
    icon: L.divIcon({ className: "", html: `<div class="edge-mid-handle" title="Drag to bend edge | Click to subdivide"></div>`, iconSize: [12, 12], iconAnchor: [6, 6] }),
    zIndexOffset: 820,
  }).addTo(vertexLayer);

  let insertedIdx = null;
  let didDrag = false;
  mm.on("dragstart", () => {
    didDrag = false;
    previewLayer.clearLayers();
    pushUndo();
    state.dragBaseAnalysis = state.lastAnalysis;
    state.dragLatLng = [mid[0], mid[1]];
    state.editPeak = null;
    insertedIdx = lo + 1;
    state.draftPaths[pathIdx].splice(insertedIdx, 0, [mid[0], mid[1]]);
  });
  mm.on("drag", (ev) => {
    didDrag = true;
    if (insertedIdx === null) return;
    const ll = ev.target.getLatLng();
    state.draftPaths[pathIdx][insertedIdx] = [ll.lat, ll.lng];
    state.dragLatLng = [ll.lat, ll.lng];
    selLine.setLatLngs([a, [ll.lat, ll.lng], b]);
    scheduleRender(false);
  });
  mm.on("dragend", (ev) => {
    if (insertedIdx !== null) {
      const ll = ev.target.getLatLng();
      state.draftPaths[pathIdx][insertedIdx] = [ll.lat, ll.lng];
    }
    insertedIdx = null;
    state.dragBaseAnalysis = null;
    state.dragLatLng = null;
    state.selectedEdge = null;
    hideCursorHUD({ resetPeak: true });
    renderMapAndHUD({ rebuildVertices: true });
    updateToolBanner();
    setTimeout(() => { didDrag = false; }, 40);
  });
  mm.on("click", (ev) => {
    L.DomEvent.stopPropagation(ev);
    if (!didDrag) subdivideSelectedEdge();
  });
}

function renderPreviewOverlay() {
  previewLayer.clearLayers();
  if (state.dragBaseAnalysis) return;

  if (state.mode === "edge") {
    hideCursorHUD({ resetPeak: true });
    if (state.hoverEdge) {
      const sub = state.draftPaths[state.hoverEdge.pathIdx];
      const i = state.hoverEdge.edgeIdx;
      if (sub?.[i] && sub?.[i + 1]) {
        L.polyline([sub[i], sub[i + 1]], { color: "#ffffff", weight: 5.0, opacity: 0.72, interactive: false }).addTo(previewLayer);
      }
    }
    if (state.lastAnalysis) {
      renderHints(state.lastAnalysis, null);
      updateHUD(state.lastAnalysis, getBaselineCommit()?.metrics || null, diffRoutes(getHeadPaths(), state.draftPaths).isDirty);
    }
    return;
  }

  const ep = getSelectedEndpointInfo();
  if ((ep || state.pendingNewSubpath) && state.hoverLatLng && !state.streetViewPick) {
    let previewPaths = null;
    let snap = null;
    let anchorPt = [state.hoverLatLng.lat, state.hoverLatLng.lng];

    if (ep) {
      const anchor = state.draftPaths[ep.pathIdx][ep.pointIdx];
      snap = findSnapEndpoint(state.hoverLatLng, ep.pathIdx, 24);
      const snapChanged =
        (snap?.pathIdx ?? -1) !== (state.snapEndpoint?.pathIdx ?? -1) ||
        (snap?.pointIdx ?? -1) !== (state.snapEndpoint?.pointIdx ?? -1);
      state.snapEndpoint = snap;
      if (snapChanged) renderInteractiveNodes();

      if (snap) {
        const targetPt = state.draftPaths[snap.pathIdx][snap.pointIdx];
        anchorPt = targetPt;
        L.polyline([anchor, targetPt], { color: "#4ade80", weight: 4.0, dashArray: "7 4", opacity: 1.0, interactive: false }).addTo(previewLayer);
        try {
          previewPaths = joinSubpaths(state.draftPaths, ep, snap).paths;
        } catch {
          previewPaths = null;
        }
      } else {
        L.polyline([anchor, anchorPt], { color: "#fbbf24", weight: 2.8, dashArray: "6 5", opacity: 0.95, interactive: false }).addTo(previewLayer);
        previewPaths = clonePaths(state.draftPaths);
        if (ep.end === "finish") previewPaths[ep.pathIdx].push(anchorPt);
        else previewPaths[ep.pathIdx].unshift(anchorPt);
      }
    } else if (state.pendingNewSubpath && state.draftPaths.length) {
      previewPaths = clonePaths(state.draftPaths);
      previewPaths.push([anchorPt]);
    }

    if (previewPaths && countTotalPoints(previewPaths) >= 2 && state.lastAnalysis) {
      const previewAnalysis = analyzeRoute(previewPaths);
      const diffInfo = renderHints(previewAnalysis, state.lastAnalysis);
      // Keep top header showing live Score + commit-level running delta vs HEAD
      updateHUD(previewAnalysis, getBaselineCommit()?.metrics || null, true);
      // Show in-edit delta + peak capture right beside the cursor!
      updateCursorHUD(previewAnalysis, state.lastAnalysis, anchorPt, { snap: Boolean(snap), diffInfo });
      if (diffInfo && (diffInfo.hullChanged || diffInfo.calipersChanged)) showMidEditGeomNote(diffInfo);
      else updateToolBanner();
      return;
    }
  } else if (state.snapEndpoint) {
    state.snapEndpoint = null;
    renderInteractiveNodes();
  }

  hideCursorHUD({ resetPeak: true });
  if (state.lastAnalysis) {
    renderHints(state.lastAnalysis, null);
    updateHUD(state.lastAnalysis, getBaselineCommit()?.metrics || null, diffRoutes(getHeadPaths(), state.draftPaths).isDirty);
    updateToolBanner();
  }
}

function updateHUD(analysis, compareMetrics, showDelta) {
  $("m-score").textContent = analysis.score.toFixed(4);
  $("m-len").textContent = metersToUnit(analysis.lengthM).toFixed(2);
  $("btn-unit-toggle").textContent = distUnitLabel();

  if (analysis.numSubpaths > 1) {
    $("m-gap-label").textContent = "SUBPATHS";
    $("m-gap").textContent = `${analysis.numSubpaths} parts`;
    $("m-gap").style.color = "#fbbf24";
  } else {
    $("m-gap-label").textContent = "OPEN GAP";
    $("m-gap").textContent = formatGap(analysis.gapM);
    $("m-gap").style.color = "";
  }

  const applyDelta = (id, d) => {
    const el = $(id);
    el.textContent = d.text;
    el.className = `m-delta ${d.cls}`;
  };

  if (compareMetrics && (showDelta || state.compareCommitId)) {
    applyDelta("m-score-delta", formatDelta(analysis.score - compareMetrics.score, 4, "", { withArrow: true }));
    applyDelta("m-len-delta", formatDelta(metersToUnit(analysis.lengthM - compareMetrics.lengthM), 2, distUnitLabel()));
  } else {
    applyDelta("m-score-delta", { text: "", cls: "delta-neu" });
    applyDelta("m-len-delta", { text: "", cls: "delta-neu" });
  }

  const stEl = $("m-valid");
  if (analysis.valid) {
    stEl.textContent = "VALID";
    stEl.className = "m-status status-ok";
    stEl.title = "Valid open LTL loop";
  } else if (analysis.numSubpaths > 1 && analysis.crossingsLatLon.length === 0) {
    stEl.textContent = `${analysis.numSubpaths} SUBPATHS`;
    stEl.className = "m-status status-warn";
    stEl.title = "Click any subpath endpoint in Vertex mode, then click another subpath's endpoint to snap-join";
  } else {
    stEl.textContent = analysis.violations[0] || "INVALID";
    stEl.className = "m-status status-bad";
    stEl.title = analysis.violations.join(" | ") + " (click to focus)";
  }
}

// ---------------------------------------------------------------------------
// Score History Modal Bridge & Git Commit Graph Sidebar
// ---------------------------------------------------------------------------

function renderHistoryModal() {
  renderScoreHistoryChart({
    repo: state.repo,
    options: state.historyChart,
    draftAnalysis: state.lastAnalysis,
    isDirty: diffRoutes(getHeadPaths(), state.draftPaths).isDirty,
    fmt: {
      distUnit: distUnitLabel(),
      phiUnit: phiUnitLabel(),
      metersToUnit,
      phiToUnit,
      formatDist,
    },
    onSelectCommit: (it) => {
      state.compareCommitId = it.isHead ? null : it.id;
      $("modal-history").classList.add("hidden");
      renderAll();
      showToast(it.isHead ? `Showing HEAD (${it.id.slice(0, 7)})` : `Diffing against Commit #${it.step} (${it.id.slice(0, 7)})`);
    },
  });
}

function renderGitSidebar() {
  const repo = state.repo;
  if (!repo) return;

  $("hud-branch").textContent = repo.currentBranch;
  $("btn-commit-branch").textContent = repo.currentBranch;

  const sel = $("branch-select");
  sel.innerHTML = "";
  const branchNames = Object.keys(repo.branches).sort((a, b) => (a === "main" ? -1 : b === "main" ? 1 : a.localeCompare(b)));
  for (const bName of branchNames) {
    const tip = repo.commits[repo.branches[bName]];
    const opt = document.createElement("option");
    opt.value = bName;
    opt.textContent = `${bName}  (S=${tip ? tip.metrics.score.toFixed(3) : "0.000"})`;
    opt.selected = bName === repo.currentBranch;
    sel.appendChild(opt);
  }

  const onMain = repo.currentBranch === "main";
  $("btn-merge-main").classList.toggle("hidden", onMain);
  $("btn-delete-branch").classList.toggle("hidden", onMain);
  $("gh-status-pill").textContent = repo.github ? `${repo.github.owner}/${repo.github.repo}` : "Local IndexedDB";

  const layout = repo.getGraphLayout();
  $("commit-count").textContent = `${layout.commits.length} commit${layout.commits.length === 1 ? "" : "s"}`;

  const container = $("commit-graph-container");
  container.innerHTML = "";

  const ROW_H = 58, LANE_W = 14, PAD_X = 14;
  const graphW = Math.max(44, PAD_X * 2 + (layout.maxLane + 1) * LANE_W);
  const svg = svgEl("svg", { class: "graph-svg", width: graphW, height: Math.max(ROW_H, layout.commits.length * ROW_H) });
  const rowIdxOf = new Map(layout.commits.map((c, idx) => [c.id, idx]));

  layout.commits.forEach((c, idx) => {
    const x1 = PAD_X + layout.laneOf.get(c.id) * LANE_W;
    const y1 = idx * ROW_H + ROW_H / 2;
    [c.parentId, c.parent2Id]
      .filter((pid) => pid && rowIdxOf.has(pid))
      .forEach((pid, pIdx) => {
        const x2 = PAD_X + layout.laneOf.get(pid) * LANE_W;
        const y2 = rowIdxOf.get(pid) * ROW_H + ROW_H / 2;
        const col = LANE_COLORS[(pIdx === 1 ? layout.laneOf.get(pid) : layout.laneOf.get(c.id)) % LANE_COLORS.length];
        const midY = (y1 + y2) * 0.5;
        const d = x1 === x2 ? `M ${x1} ${y1} L ${x2} ${y2}` : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
        svg.appendChild(svgEl("path", { d, fill: "none", stroke: col, "stroke-width": 2, opacity: 0.8 }));
      });
  });

  layout.commits.forEach((c, idx) => {
    const lane = layout.laneOf.get(c.id);
    const col = LANE_COLORS[lane % LANE_COLORS.length];
    const isHead = c.id === repo.headCommitId;
    svg.appendChild(
      svgEl("circle", {
        cx: PAD_X + lane * LANE_W,
        cy: idx * ROW_H + ROW_H / 2,
        r: isHead ? 5.5 : 4.2,
        fill: isHead ? "#ffffff" : col,
        stroke: col,
        "stroke-width": isHead ? 2.8 : 1.6,
      })
    );
  });
  container.appendChild(svg);

  layout.commits.forEach((c) => {
    const isHead = c.id === repo.headCommitId;
    const isComp = c.id === state.compareCommitId;
    const bList = layout.branchesByCommit.get(c.id) || [];
    const row = document.createElement("div");
    row.className = `commit-row${isHead ? " is-head" : ""}${isComp ? " is-comparing" : ""}`;
    row.style.paddingLeft = `${graphW + 6}px`;

    const badges = bList.map((b) => `<span class="c-branch-tag ${b === "main" ? "c-branch-main" : "c-branch-other"}">${escapeHtml(b)}</span>`).join("");
    const subTag = (c.metrics.numSubpaths || 1) > 1 ? ` · ${c.metrics.numSubpaths}P` : "";
    row.innerHTML = `
      <div class="c-top">${badges}<span class="c-msg" title="${escapeHtml(c.message)}">${escapeHtml(c.message)}</span></div>
      <div class="c-meta">
        <span>${c.id.slice(0, 7)}${c.remoteSha ? " ☁" : ""}${subTag}</span>
        <span><span class="c-score">S ${c.metrics.score.toFixed(3)}</span> · ${metersToUnit(c.metrics.lengthM).toFixed(1)}${distUnitLabel()} / ${metersToUnit(c.metrics.diameterM).toFixed(2)}${distUnitLabel()}</span>
      </div>
      <div class="c-actions">
        <button class="c-act-btn" data-act="diff">${isComp ? "Clear Diff" : "Diff"}</button>
        <button class="c-act-btn" data-act="fork">+Fork</button>
        <button class="c-act-btn" data-act="geojson">GeoJSON</button>
      </div>`;

    row.addEventListener("click", async (ev) => {
      const btn = ev.target.closest(".c-act-btn");
      if (btn) {
        ev.stopPropagation();
        if (btn.dataset.act === "diff") {
          state.compareCommitId = state.compareCommitId === c.id ? null : c.id;
          renderAll();
        } else if (btn.dataset.act === "fork") {
          openForkModal(c.id);
        } else if (btn.dataset.act === "geojson") {
          const gj = routeToGeoJSON(c.paths, { name: `${repo.name}-${c.id.slice(0, 7)}`, message: c.message, timestamp: c.timestamp });
          downloadText(`ltl-${c.id.slice(0, 7)}.geojson`, JSON.stringify(gj, null, 2) + "\n", "application/geo+json");
          showToast(`Exported commit ${c.id.slice(0, 7)} as GeoJSON`);
        }
        return;
      }
      if (bList.length && !bList.includes(repo.currentBranch)) await switchBranchSafe(bList[0]);
      else if (!isHead) {
        state.compareCommitId = state.compareCommitId === c.id ? null : c.id;
        renderAll();
      }
    });
    container.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// Mode Switch, Banner & Map Events
// ---------------------------------------------------------------------------

function setMode(mode) {
  if (mode !== "vertex" && mode !== "edge") return;
  state.mode = mode;
  state.pendingNewSubpath = false;
  state.snapEndpoint = null;
  state.hoverEdge = null;
  if (mode === "vertex") state.selectedEdge = null;
  else state.selectedVertex = null;
  document.querySelectorAll("#mode-switch .mode-opt").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  previewLayer.clearLayers();
  hideCursorHUD({ resetPeak: true });
  renderMapAndHUD({ rebuildVertices: true });
  updateToolBanner();
}

function updateToolBanner() {
  const hint = $("tool-hint-text");
  $("vertex-actions").classList.add("hidden");
  $("edge-actions").classList.add("hidden");

  if (state.streetViewPick) {
    hint.textContent = "Street View pick: Click anywhere on the map to open Google Maps Street View (Esc to cancel).";
    return;
  }
  if (state.mode === "vertex") {
    if (state.pendingNewSubpath) {
      hint.textContent = `New subpath P${state.draftPaths.length + 1}: Click anywhere on the map to drop its starting node (Esc to cancel).`;
      return;
    }
    const ep = getSelectedEndpointInfo();
    if (ep) {
      hint.textContent =
        state.draftPaths.length > 1
          ? `Extending Path ${ep.pathIdx + 1}: Click map to add nodes, click another path's endpoint to snap-join, Backspace pops last, Esc finishes.`
          : "Extending path: Click map to add corners, Backspace pops last point, Esc finishes. Press N for a new subpath.";
      $("btn-vtx-split").classList.add("hidden");
      $("vertex-actions").classList.remove("hidden");
      return;
    }
    if (state.selectedVertex) {
      hint.textContent = `Selected node (P${state.selectedVertex.pathIdx + 1} #${state.selectedVertex.pointIdx}): Drag to move, Split, or Delete.`;
      $("btn-vtx-split").classList.remove("hidden");
      $("vertex-actions").classList.remove("hidden");
      return;
    }
    hint.textContent = "Vertex mode (Tab→Edge): Click endpoint to extend/snap-join · Double-click edge to add node · Drag any node to move.";
  } else if (state.selectedEdge) {
    const count = Math.abs(state.selectedEdge.endEdge - state.selectedEdge.startEdge) + 1;
    $("btn-edge-subdivide").classList.toggle("hidden", count > 1);
    $("btn-edge-delete").textContent = count > 1 ? `Delete ${count} Edges (Del)` : "Delete Edge (Del)";
    hint.textContent =
      count > 1
        ? `Selected ${count} edges: Press Del to delete span (opens a clean gap).`
        : "Selected edge: Drag amber diamond to bend, press S to subdivide, Del to delete/split, or Shift+Click another edge for span.";
    $("edge-actions").classList.remove("hidden");
  } else {
    hint.textContent = "Edge mode (Tab→Vertex): Click any segment to select (Shift+Click for span) · Del deletes/splits · Double-click subdivides.";
  }
}

map.on("click", (ev) => {
  hideContextMenu();
  if (state.streetViewPick || ev.originalEvent?.altKey) {
    state.streetViewPick = false;
    updateCursorAndRail();
    updateToolBanner();
    return openStreetView(ev.latlng.lat, ev.latlng.lng);
  }

  if (state.mode === "vertex") {
    if (state.pendingNewSubpath || state.draftPaths.length === 0) {
      pushUndo();
      state.draftPaths.push([[ev.latlng.lat, ev.latlng.lng]]);
      state.selectedVertex = { pathIdx: state.draftPaths.length - 1, pointIdx: 0 };
      state.pendingNewSubpath = false;
      renderMapAndHUD({ rebuildVertices: true });
      renderPreviewOverlay();
      return updateToolBanner();
    }
    const ep = getSelectedEndpointInfo();
    if (ep) {
      const snap = findSnapEndpoint(ev.latlng, ep.pathIdx, 24);
      if (snap) return executeSnapJoin(ep, snap);
      pushUndo();
      const sub = state.draftPaths[ep.pathIdx];
      const pt = [ev.latlng.lat, ev.latlng.lng];
      if (ep.end === "finish") {
        sub.push(pt);
        state.selectedVertex = { pathIdx: ep.pathIdx, pointIdx: sub.length - 1 };
      } else {
        sub.unshift(pt);
        state.selectedVertex = { pathIdx: ep.pathIdx, pointIdx: 0 };
      }
      hideCursorHUD({ resetPeak: true });
      renderMapAndHUD({ rebuildVertices: true });
      renderPreviewOverlay();
      return updateToolBanner();
    }
    if (state.selectedVertex) {
      state.selectedVertex = null;
      renderMapAndHUD({ rebuildVertices: true });
      updateToolBanner();
    }
    return;
  }

  const hit = hitTestEdge(ev.latlng, 12);
  if (!hit) {
    if (state.selectedEdge) {
      state.selectedEdge = null;
      renderInteractiveNodes();
      updateToolBanner();
    }
    return;
  }
  state.selectedEdge =
    ev.originalEvent?.shiftKey && state.selectedEdge?.pathIdx === hit.pathIdx
      ? { pathIdx: hit.pathIdx, startEdge: state.selectedEdge.startEdge, endEdge: hit.edgeIdx }
      : { pathIdx: hit.pathIdx, startEdge: hit.edgeIdx, endEdge: hit.edgeIdx };
  renderInteractiveNodes();
  updateToolBanner();
});

map.on("dblclick", (ev) => {
  const hit = hitTestEdge(ev.latlng, 16);
  if (!hit) return;

  if (state.mode === "edge") {
    L.DomEvent.stop(ev);
    state.selectedEdge = { pathIdx: hit.pathIdx, startEdge: hit.edgeIdx, endEdge: hit.edgeIdx };
    subdivideSelectedEdge([ev.latlng.lat, ev.latlng.lng]);
  } else if (state.mode === "vertex" && !getSelectedEndpointInfo() && !state.pendingNewSubpath) {
    L.DomEvent.stop(ev);
    try {
      const res = subdivideEdge(state.draftPaths, hit.pathIdx, hit.edgeIdx, [ev.latlng.lat, ev.latlng.lng]);
      pushUndo();
      state.draftPaths = res.paths;
      state.selectedVertex = { pathIdx: res.pathIdx, pointIdx: res.newPointIdx };
      renderAll();
      showToast("Added node on edge");
    } catch (err) {
      showToast(err.message);
    }
  }
});

map.on("contextmenu", (ev) => {
  L.DomEvent.preventDefault(ev.originalEvent);
  if (state.mode === "edge") {
    const hit = hitTestEdge(ev.latlng, 10);
    if (hit) {
      state.selectedEdge = { pathIdx: hit.pathIdx, startEdge: hit.edgeIdx, endEdge: hit.edgeIdx };
      return deleteSelectedEdges();
    }
  }
  showContextMenu(ev.originalEvent.clientX, ev.originalEvent.clientY, ev.latlng);
});

map.on("mousemove", (ev) => {
  state.hoverLatLng = ev.latlng;
  if (state.mode === "edge") {
    const hit = hitTestEdge(ev.latlng, 11);
    const changed =
      (hit?.pathIdx ?? -1) !== (state.hoverEdge?.pathIdx ?? -1) ||
      (hit?.edgeIdx ?? -1) !== (state.hoverEdge?.edgeIdx ?? -1);
    state.hoverEdge = hit;
    if (changed) {
      $("map").style.cursor = hit ? "pointer" : "";
      renderPreviewOverlay();
    }
    return;
  }
  $("map").style.cursor = "";
  if (getSelectedEndpointInfo() !== null || state.pendingNewSubpath) schedulePreview();
});

map.on("mouseout", () => {
  state.hoverLatLng = null;
  state.hoverEdge = null;
  $("map").style.cursor = "";
  renderPreviewOverlay();
});

map.on("moveend zoomend", () => {
  hideContextMenu();
  renderInteractiveNodes();
});

// ---------------------------------------------------------------------------
// Git Operations, Modals & UI Bindings
// ---------------------------------------------------------------------------

async function switchBranchSafe(targetBranch) {
  if (diffRoutes(getHeadPaths(), state.draftPaths).isDirty) {
    if (!confirm(`Discard uncommitted edits on '${state.repo.currentBranch}' and switch to '${targetBranch}'?`)) {
      return renderGitSidebar();
    }
  }
  await state.repo.checkoutBranch(targetBranch);
  loadDraftFromHead();
  showToast(`Switched to branch '${targetBranch}'`);
}

function openForkModal(fromCommitId = null) {
  const baseId = fromCommitId || state.repo.headCommitId;
  if (!baseId) return showToast("Create at least one commit before forking");
  state.forkTargetCommitId = baseId;
  $("fork-base-sha").textContent = baseId.slice(0, 7);
  const input = $("fork-name-input");
  input.value = `exp-${Object.keys(state.repo.branches).length}`;
  $("modal-fork").classList.remove("hidden");
  input.focus();
  input.select();
}

function fitRouteBounds() {
  const pts = state.draftPaths.flat();
  if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.18));
}

function loadGHConfig() {
  try {
    return JSON.parse(localStorage.getItem(GH_STORAGE_KEY) || "{}");
  } catch {
    return {};
  }
}

function readAndSaveGHConfig() {
  const cfg = {
    owner: $("gh-owner").value.trim(),
    repo: $("gh-repo").value.trim(),
    filePath: $("gh-path").value.trim() || "route.geojson",
    token: $("gh-token").value.trim(),
  };
  try {
    localStorage.setItem(GH_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // Non-fatal
  }
  return cfg;
}

function setGHFeedback(msg, ok) {
  const el = $("gh-feedback");
  el.textContent = msg;
  el.className = `gh-feedback ${ok ? "ok" : "err"}`;
  el.classList.remove("hidden");
}

function bindUI() {
  // Clickable LTL Score -> Score History modal
  $("btn-score-history").addEventListener("click", () => {
    $("modal-history").classList.remove("hidden");
    renderHistoryModal();
  });
  document.querySelectorAll("#history-scope-group .seg-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.historyChart.scope = btn.dataset.hscope;
      document.querySelectorAll("#history-scope-group .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderHistoryModal();
    })
  );
  document.querySelectorAll("#history-metric-group .seg-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.historyChart.metric = btn.dataset.hmetric;
      document.querySelectorAll("#history-metric-group .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderHistoryModal();
    })
  );

  // Mode Switch & Left Rail
  document.querySelectorAll("#mode-switch .mode-opt").forEach((btn) =>
    btn.addEventListener("click", () => setMode(btn.dataset.mode))
  );
  $("btn-new-subpath").addEventListener("click", () => startNewSubpath());
  $("btn-streetview").addEventListener("click", () => {
    state.streetViewPick = !state.streetViewPick;
    if (state.streetViewPick) state.pendingNewSubpath = false;
    updateCursorAndRail();
    renderPreviewOverlay();
    updateToolBanner();
  });
  $("btn-undo").addEventListener("click", undo);
  $("btn-redo").addEventListener("click", redo);
  $("btn-fit").addEventListener("click", fitRouteBounds);
  $("btn-clear").addEventListener("click", () => {
    if (countTotalPoints(state.draftPaths) > 0 && !confirm("Clear the working draft to start blank? (Committed history stays intact.)")) return;
    pushUndo();
    state.draftPaths = [];
    setMode("vertex");
    state.pendingNewSubpath = true;
    renderAll();
    showToast("Working draft cleared — click map to start drawing");
  });

  // Right-click map context menu
  $("ctx-streetview").addEventListener("click", () => { const ll = state.contextLatLng; hideContextMenu(); if (ll) openStreetView(ll.lat, ll.lng); });
  $("ctx-gmaps").addEventListener("click", () => { const ll = state.contextLatLng; hideContextMenu(); if (ll) openGoogleMaps(ll.lat, ll.lng); });
  $("ctx-new-subpath").addEventListener("click", () => { const ll = state.contextLatLng; hideContextMenu(); if (ll) startNewSubpath(ll); });
  document.addEventListener("click", (ev) => { if (!ev.target.closest("#map-context-menu")) hideContextMenu(); });

  // Banner actions
  $("btn-vtx-split").addEventListener("click", splitSelectedVertex);
  $("btn-vtx-delete").addEventListener("click", () => state.selectedVertex && deleteVertexAt(state.selectedVertex.pathIdx, state.selectedVertex.pointIdx));
  $("btn-vtx-sv").addEventListener("click", () => {
    const pt = state.selectedVertex && state.draftPaths[state.selectedVertex.pathIdx]?.[state.selectedVertex.pointIdx];
    if (pt) openStreetView(pt[0], pt[1]);
  });
  $("btn-vtx-done").addEventListener("click", () => {
    state.selectedVertex = null;
    state.snapEndpoint = null;
    renderMapAndHUD({ rebuildVertices: true });
    renderPreviewOverlay();
    updateToolBanner();
  });
  $("btn-edge-subdivide").addEventListener("click", () => subdivideSelectedEdge());
  $("btn-edge-delete").addEventListener("click", deleteSelectedEdges);
  $("btn-edge-clear").addEventListener("click", () => { state.selectedEdge = null; renderInteractiveNodes(); updateToolBanner(); });

  // Basemap switch in left tool rail (Satellite <-> OpenStreetMap) & clickable km/mi unit next to LENGTH
  const setBasemap = (bm) => {
    if (bm === state.basemap) return;
    state.basemap = bm;
    document.querySelectorAll("#basemap-switch .mode-opt").forEach((b) =>
      b.classList.toggle("active", b.dataset.basemap === bm)
    );
    map.removeLayer(bm === "satellite" ? layers.streets : layers.satellite);
    (bm === "satellite" ? layers.satellite : layers.streets).addTo(map);
  };
  document.querySelectorAll("#basemap-switch .mode-opt").forEach((btn) =>
    btn.addEventListener("click", () => setBasemap(btn.dataset.basemap))
  );

  $("btn-unit-toggle").addEventListener("click", () => {
    state.units = state.units === "km" ? "mi" : "km";
    try { localStorage.setItem(UNITS_STORAGE_KEY, state.units); } catch {}
    rebuildScaleControl();
    renderAll();
  });
  $("btn-hints").addEventListener("click", (ev) => {
    state.showHints = !state.showHints;
    ev.currentTarget.classList.toggle("active", state.showHints);
    renderMapAndHUD({ rebuildVertices: false });
  });
  $("btn-diff").addEventListener("click", (ev) => {
    state.showDiff = !state.showDiff;
    ev.currentTarget.classList.toggle("active", state.showDiff);
    renderMapAndHUD({ rebuildVertices: false });
  });
  $("btn-toggle-sidebar").addEventListener("click", (ev) => {
    const sb = $("git-sidebar");
    sb.classList.toggle("collapsed");
    ev.currentTarget.textContent = sb.classList.contains("collapsed") ? "Git ◂" : "Git ▸";
    setTimeout(() => map.invalidateSize(), 120);
  });

  // Status badge click focuses first crossing or gap
  $("m-valid").addEventListener("click", () => {
    const a = state.lastAnalysis;
    if (!a || a.valid) return;
    if (a.crossingsLatLon.length) {
      map.setView(a.crossingsLatLon[0].latLon, Math.max(map.getZoom(), 17));
      showToast("Focused on 2D self-intersection");
    } else if (a.numSubpaths > 1) {
      setMode("vertex");
      showToast("Click any subpath endpoint, then click another subpath's endpoint to snap-join");
    } else if (state.draftPaths[0]?.length >= 2) {
      const p0 = state.draftPaths[0];
      map.setView(p0[p0.length - 1], Math.max(map.getZoom(), 17));
      showToast(`Open-loop gap is ${formatGap(a.gapM)} (must be <= 100 m)`);
    }
  });

  // Git Commit, Discard, Branches
  $("btn-commit").addEventListener("click", async () => {
    if (countTotalPoints(state.draftPaths) < 2) return showToast("Need at least 2 points to commit");
    const msgInput = $("commit-msg");
    const a = analyzeRoute(state.draftPaths);
    const subTag = a.numSubpaths > 1 ? `, ${a.numSubpaths} subpaths` : "";
    const msg = msgInput.value.trim() || `Score ${a.score.toFixed(4)} (L=${formatDist(a.lengthM)}, D=${formatDist(a.diameterM)}${subTag})`;
    const c = await state.repo.commit(state.draftPaths, msg);
    msgInput.value = "";
    state.compareCommitId = null;
    state.undoStack = [];
    state.redoStack = [];
    renderAll();
    showToast(`Committed ${c.id.slice(0, 7)} to '${state.repo.currentBranch}'`);
  });
  $("commit-msg").addEventListener("keydown", (ev) => ev.key === "Enter" && !$("btn-commit").disabled && $("btn-commit").click());
  $("btn-discard").addEventListener("click", () => {
    if (!state.repo.headCommit) return;
    pushUndo();
    loadDraftFromHead({ clearHistory: false });
    showToast(`Reverted working tree to HEAD (${state.repo.headCommit.id.slice(0, 7)})`);
  });
  $("branch-select").addEventListener("change", (ev) => switchBranchSafe(ev.target.value));
  $("btn-fork").addEventListener("click", () => openForkModal());
  $("btn-fork-confirm").addEventListener("click", async () => {
    try {
      const bName = await state.repo.forkBranch($("fork-name-input").value, state.forkTargetCommitId);
      $("modal-fork").classList.add("hidden");
      loadDraftFromHead();
      showToast(`Forked & switched to '${bName}'`);
    } catch (err) {
      showToast(err.message);
    }
  });
  $("fork-name-input").addEventListener("keydown", (ev) => ev.key === "Enter" && $("btn-fork-confirm").click());
  $("btn-merge-main").addEventListener("click", async () => {
    const src = state.repo.currentBranch;
    if (diffRoutes(getHeadPaths(), state.draftPaths).isDirty) {
      return showToast("Commit or discard draft edits before merging into main");
    }
    try {
      const res = await state.repo.mergeIntoMain(src);
      loadDraftFromHead();
      showToast(res.fastForward ? `Fast-forwarded 'main' to '${src}'` : `Merged '${src}' into 'main'`);
    } catch (err) {
      showToast(err.message);
    }
  });
  $("btn-delete-branch").addEventListener("click", async () => {
    const b = state.repo.currentBranch;
    if (b === "main" || !confirm(`Delete branch '${b}' and return to 'main'?`)) return;
    await state.repo.checkoutBranch("main");
    await state.repo.deleteBranch(b);
    loadDraftFromHead();
    showToast(`Deleted branch '${b}'`);
  });

  // Exports & Imports
  $("btn-exp-geojson").addEventListener("click", () => {
    const gj = routeToGeoJSON(state.draftPaths, { name: `${state.repo.name}-${state.repo.currentBranch}`, branch: state.repo.currentBranch });
    downloadText(`ltl-${state.repo.currentBranch}.geojson`, JSON.stringify(gj, null, 2) + "\n", "application/geo+json");
    showToast("Downloaded route GeoJSON");
  });
  $("btn-exp-gpx").addEventListener("click", () => {
    downloadText(`ltl-${state.repo.currentBranch}.gpx`, routeToGPX(state.draftPaths, { name: `${state.repo.name}-${state.repo.currentBranch}` }), "application/gpx+xml");
    showToast("Downloaded GPX");
  });
  $("btn-exp-fastimport").addEventListener("click", () => {
    const safeName = state.repo.name.replace(/[^a-zA-Z0-9._-]/g, "-");
    const fname = `${safeName}.fast-import`;
    downloadText(fname, state.repo.exportFastImportStream(), "text/plain");
    $("fi-filename").textContent = fname;
    $("fi-commands").textContent = [
      `mkdir ${safeName} && cd ${safeName} && git init -b main`,
      `git fast-import < ~/Downloads/${fname}`,
      `git branch -D __ltl_import_tmp 2>/dev/null || true`,
      `git checkout main`,
      `# Push all branches & full history to GitHub:`,
      `git remote add origin git@github.com:<your-user>/${safeName}.git`,
      `git push --all origin`,
    ].join("\n");
    $("modal-fastimport").classList.remove("hidden");
  });
  $("btn-copy-fi").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("fi-commands").textContent); showToast("Copied git commands!"); }
    catch { showToast("Select & copy commands manually"); }
  });
  $("btn-exp-bundle").addEventListener("click", () => {
    const safeName = state.repo.name.replace(/[^a-zA-Z0-9._-]/g, "-");
    downloadText(`${safeName}.ltl-repo.json`, JSON.stringify(state.repo.toJSON(), null, 2) + "\n", "application/json");
    showToast("Downloaded local repo backup");
  });

  $("btn-import").addEventListener("click", () => $("file-import").click());
  $("file-import").addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    ev.target.value = "";
    try {
      const text = await file.text();
      const lowerName = file.name.toLowerCase();
      const looksLikeFastImport =
        lowerName.endsWith(".fast-import") ||
        /^(?:reset|commit|blob)\b/.test(text.trimStart());

      if (looksLikeFastImport) {
        const res = await state.repo.importFastImportStream(text, file.name);
        loadDraftFromHead({ fit: true });
        showToast(
          `Imported Git repo '${state.repo.name}' (${res.commits} commit${res.commits === 1 ? "" : "s"}, ${res.branches} branch${res.branches === 1 ? "" : "es"})`
        );
      } else if (lowerName.endsWith(".gpx")) {
        const { paths } = parseGPX(text);
        pushUndo();
        state.draftPaths = paths;
        state.selectedVertex = state.selectedEdge = null;
        state.pendingNewSubpath = false;
        renderAll();
        fitRouteBounds();
        showToast(`Imported ${countTotalPoints(paths)} pts (${paths.length} subpath${paths.length === 1 ? "" : "s"}) from GPX`);
      } else {
        const obj = JSON.parse(text);
        if (obj?.format === "ltl-git-repo-v1") {
          await state.repo.importRepoBundle(obj);
          loadDraftFromHead({ fit: true });
          showToast(`Restored repo '${state.repo.name}' (${Object.keys(state.repo.commits).length} commits)`);
        } else {
          const { paths } = parseGeoJSON(obj);
          pushUndo();
          state.draftPaths = paths;
          state.selectedVertex = state.selectedEdge = null;
          state.pendingNewSubpath = false;
          renderAll();
          fitRouteBounds();
          showToast(`Imported ${countTotalPoints(paths)} pts (${paths.length} subpath${paths.length === 1 ? "" : "s"}) from GeoJSON`);
        }
      }
    } catch (err) {
      showToast(`Import failed: ${err.message}`, 4000);
    }
  });

  // GitHub Direct Sync Modal
  const setGHSyncBusy = (busy, mode = null) => {
    $("btn-gh-pull").disabled = busy;
    $("btn-gh-push").disabled = busy;
    for (const id of ["gh-owner", "gh-repo", "gh-path", "gh-token"]) $(id).disabled = busy;
    $("btn-gh-pull").textContent = busy && mode === "pull" ? "Pulling…" : "Pull All Branches";
    $("btn-gh-push").textContent = busy && mode === "push" ? "Pushing…" : "Push Active Branch";
  };

  const updateGHProgress = ({ message = "Working…", done = 0, total = 0 } = {}) => {
    $("gh-feedback").classList.add("hidden");
    $("gh-progress-wrap").classList.remove("hidden");
    $("gh-progress-text").textContent = message;
    const fill = $("gh-progress-fill");
    if (total > 0) {
      const pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
      fill.classList.remove("is-indeterminate");
      fill.style.width = `${pct}%`;
      $("gh-progress-pct").textContent = `${pct}%`;
    } else {
      fill.classList.add("is-indeterminate");
      fill.style.width = "";
      $("gh-progress-pct").textContent = "";
    }
  };

  const hideGHProgress = () => {
    $("gh-progress-wrap").classList.add("hidden");
    $("gh-progress-fill").classList.remove("is-indeterminate");
    $("gh-progress-fill").style.width = "0%";
  };

  $("btn-github-modal").addEventListener("click", () => {
    const saved = loadGHConfig();
    $("gh-owner").value = saved.owner || state.repo.github?.owner || "";
    $("gh-repo").value = saved.repo || state.repo.github?.repo || "";
    $("gh-path").value = saved.filePath || state.repo.github?.filePath || "route.geojson";
    $("gh-token").value = saved.token || "";
    hideGHProgress();
    $("gh-feedback").classList.add("hidden");
    $("modal-github").classList.remove("hidden");
  });
  $("btn-gh-pull").addEventListener("click", async () => {
    const cfg = readAndSaveGHConfig();
    if (!cfg.owner || !cfg.repo) return setGHFeedback("Enter both Owner and Repository Name.", false);
    setGHSyncBusy(true, "pull");
    updateGHProgress({ message: `Connecting to ${cfg.owner}/${cfg.repo}…`, done: 0, total: 0 });
    try {
      const res = await state.repo.pullFromGitHub({ ...cfg, onProgress: updateGHProgress });
      loadDraftFromHead({ fit: true });
      setGHFeedback(`Pulled ${res.branches} branch(es), ${res.commits} commit(s) (${res.fetchedCount} fetched).`, true);
    } catch (err) {
      setGHFeedback(err.message, false);
    } finally {
      hideGHProgress();
      setGHSyncBusy(false);
    }
  });
  $("btn-gh-push").addEventListener("click", async () => {
    const cfg = readAndSaveGHConfig();
    if (!cfg.owner || !cfg.repo) return setGHFeedback("Enter both Owner and Repository Name.", false);
    if (diffRoutes(getHeadPaths(), state.draftPaths).isDirty) {
      return setGHFeedback("Commit your draft changes locally before pushing to GitHub.", false);
    }
    setGHSyncBusy(true, "push");
    updateGHProgress({ message: `Preparing push for '${state.repo.currentBranch}'…`, done: 0, total: 0 });
    try {
      const res = await state.repo.pushBranchToGitHub({
        ...cfg,
        branch: state.repo.currentBranch,
        onProgress: updateGHProgress,
      });
      renderGitSidebar();
      setGHFeedback(`Pushed ${res.pushedCommits} commit(s) to ${cfg.owner}/${cfg.repo}@${res.branch} (${res.sha.slice(0, 7)})!`, true);
    } catch (err) {
      setGHFeedback(err.message, false);
    } finally {
      hideGHProgress();
      setGHSyncBusy(false);
    }
  });

  // Modal close handlers
  document.querySelectorAll("[data-close]").forEach((btn) =>
    btn.addEventListener("click", () => $(btn.dataset.close).classList.add("hidden"))
  );
  document.querySelectorAll(".modal-backdrop").forEach((bd) =>
    bd.addEventListener("click", (ev) => ev.target === bd && bd.classList.add("hidden"))
  );

  // Keyboard shortcuts
  window.addEventListener("keydown", (ev) => {
    const tag = (ev.target?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z") {
      ev.preventDefault();
      return ev.shiftKey ? redo() : undo();
    }
    if (ev.key === "Tab") {
      ev.preventDefault();
      return setMode(state.mode === "vertex" ? "edge" : "vertex");
    }
    const k = ev.key.toLowerCase();
    if (k === "1") setMode("vertex");
    else if (k === "2") setMode("edge");
    else if (k === "n") startNewSubpath();
    else if (k === "g") {
      state.streetViewPick = !state.streetViewPick;
      if (state.streetViewPick) state.pendingNewSubpath = false;
      updateCursorAndRail();
      renderPreviewOverlay();
      updateToolBanner();
    } else if (k === "f") {
      fitRouteBounds();
    } else if (k === "m") {
      setBasemap(state.basemap === "satellite" ? "streets" : "satellite");
    } else if (k === "s" && state.mode === "edge" && state.selectedEdge) {
      ev.preventDefault();
      subdivideSelectedEdge();
    } else if (ev.key === "Escape") {
      hideContextMenu();
      state.pendingNewSubpath = false;
      state.streetViewPick = false;
      state.selectedVertex = null;
      state.selectedEdge = null;
      state.snapEndpoint = null;
      renderMapAndHUD({ rebuildVertices: true });
      renderPreviewOverlay();
      updateToolBanner();
      document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
    } else if (ev.key === "Backspace" || ev.key === "Delete") {
      if (state.mode === "vertex" && state.selectedVertex) {
        ev.preventDefault();
        deleteVertexAt(state.selectedVertex.pathIdx, state.selectedVertex.pointIdx);
      } else if (state.mode === "edge" && state.selectedEdge) {
        ev.preventDefault();
        deleteSelectedEdges();
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function boot() {
  bindUI();
  state.repo = await LTLGitRepo.loadOrCreate(DEFAULT_SEED_PATHS, "Initial Jackson Heights loop");
  loadDraftFromHead({ fit: true });
  setMode("vertex");
}

boot();
