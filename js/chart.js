/**
 * Pure vanilla SVG interactive LTL Score History chart modal renderer.
 * Plots Commit Count (X-axis) vs LTL Score / Φ / Length / D_hull (Y-axis).
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const LANE_COLORS = ["#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#f472b6", "#fb7185"];

function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== null) el.textContent = text;
  return el;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function getMetricSpec(metric, fmt) {
  if (metric === "phi") {
    return {
      label: `Φ Density (${fmt.phiUnit})`,
      getValue: (m) => fmt.phiToUnit(m.phi),
      format: (v) => v.toFixed(2),
      unit: fmt.phiUnit,
    };
  }
  if (metric === "length") {
    return {
      label: `Path Length (${fmt.distUnit})`,
      getValue: (m) => fmt.metersToUnit(m.lengthM),
      format: (v) => v.toFixed(2),
      unit: ` ${fmt.distUnit}`,
    };
  }
  if (metric === "diameter") {
    return {
      label: `Convex Hull Diameter (${fmt.distUnit})`,
      getValue: (m) => fmt.metersToUnit(m.diameterM),
      format: (v) => v.toFixed(2),
      unit: ` ${fmt.distUnit}`,
    };
  }
  return {
    label: "LTL Score",
    getValue: (m) => m.score,
    format: (v) => v.toFixed(4),
    unit: "",
  };
}

export function renderScoreHistoryChart({ repo, options, draftAnalysis, isDirty, fmt, onSelectCommit }) {
  if (!repo) return;
  const $ = (id) => document.getElementById(id);
  const { scope, metric } = options;
  const spec = getMetricSpec(metric, fmt);
  const hist = repo.getScoreHistory(scope);

  $("hmetric-len-btn").textContent = `Length (${fmt.distUnit})`;
  $("hmetric-diam-btn").textContent = `D_hull (${fmt.distUnit})`;

  const hasDraft = scope === "branch" && isDirty && draftAnalysis && draftAnalysis.numPoints >= 2;
  const draftM = hasDraft
    ? {
        score: draftAnalysis.score,
        phi: draftAnalysis.phi,
        lengthM: draftAnalysis.lengthM,
        diameterM: draftAnalysis.diameterM,
        valid: draftAnalysis.valid,
        numSubpaths: draftAnalysis.numSubpaths,
      }
    : null;

  $("history-subtitle").textContent =
    scope === "branch"
      ? `First-parent history on '${repo.currentBranch}' (${hist.items.length} commit${hist.items.length === 1 ? "" : "s"})`
      : `All reachable commits across ${Object.keys(repo.branches).length} branch(es) (${hist.items.length} total)`;

  // Summary KPIs
  const vals = hist.items.map((it) => spec.getValue(it.metrics));
  const curVal = draftM ? spec.getValue(draftM) : vals.length ? vals[vals.length - 1] : 0;
  let peakVal = -Infinity;
  let peakStep = 0;
  hist.items.forEach((it) => {
    const v = spec.getValue(it.metrics);
    if (v > peakVal) {
      peakVal = v;
      peakStep = it.step;
    }
  });
  if (draftM && spec.getValue(draftM) > peakVal) {
    peakVal = spec.getValue(draftM);
    peakStep = -1;
  }
  const netGain = curVal - (vals.length ? vals[0] : 0);

  $("hk-current").textContent = `${spec.format(curVal)}${spec.unit}`;
  $("hk-peak").textContent =
    peakVal > -Infinity ? `${spec.format(peakVal)}${spec.unit} (${peakStep === -1 ? "Draft" : `#${peakStep}`})` : "—";
  $("hk-commits").textContent = `${hist.items.length}${hasDraft ? " + draft" : ""}`;
  $("hk-gain").textContent = `${netGain >= 0 ? "+" : ""}${spec.format(netGain)}${spec.unit}`;
  $("hk-gain").style.color = netGain > 1e-5 ? "#4ade80" : netGain < -1e-5 ? "#f87171" : "#94a3b8";

  const svg = $("history-chart-svg");
  const tooltip = $("history-tooltip");
  tooltip.classList.add("hidden");
  svg.innerHTML = "";

  const W = 680;
  const H = 320;
  const pad = { left: 62, right: 26, top: 22, bottom: 44 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const totalSteps = hist.items.length + (hasDraft ? 1 : 0);

  if (totalSteps === 0) {
    svg.appendChild(
      svgEl("text", { x: W / 2, y: H / 2, "text-anchor": "middle", fill: "#94a3b8", "font-size": 13 }, "Make a commit to track LTL Score history.")
    );
    return;
  }

  const allY = [...vals, ...(draftM ? [spec.getValue(draftM)] : [])];
  let yMin = Math.min(...allY);
  let yMax = Math.max(...allY);
  if (Math.abs(yMax - yMin) < 1e-4) {
    const base = Math.max(1, yMax * 0.2);
    yMin = Math.max(0, yMin - base);
    yMax += base;
  } else {
    const span = yMax - yMin;
    yMin = Math.max(0, yMin - span * 0.12);
    yMax += span * 0.14;
  }

  const xOf = (step) => (totalSteps === 1 ? pad.left + plotW * 0.5 : pad.left + ((step - 1) / (totalSteps - 1)) * plotW);
  const yOf = (val) => pad.top + plotH - ((val - yMin) / (yMax - yMin)) * plotH;
  const mono = "ui-monospace, SFMono-Regular, Menlo, monospace";

  // Gradient fill for active branch area
  const defs = svgEl("defs");
  const grad = svgEl("linearGradient", { id: "scoreAreaGrad", x1: 0, y1: 0, x2: 0, y2: 1 });
  grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": "#38bdf8", "stop-opacity": 0.28 }));
  grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": "#38bdf8", "stop-opacity": 0.01 }));
  defs.appendChild(grad);
  svg.appendChild(defs);

  // Y gridlines & labels
  for (let i = 0; i <= 5; i++) {
    const v = yMin + ((yMax - yMin) * i) / 5;
    const y = yOf(v);
    svg.appendChild(svgEl("line", { x1: pad.left, x2: W - pad.right, y1: y, y2: y, stroke: "rgba(148,163,184,0.14)", "stroke-width": 1 }));
    svg.appendChild(
      svgEl("text", { x: pad.left - 8, y: y + 3.5, "text-anchor": "end", fill: "#94a3b8", "font-size": 10.5, "font-family": mono }, v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(2) : v.toFixed(3))
    );
  }

  // X axis & integer commit ticks
  svg.appendChild(svgEl("line", { x1: pad.left, x2: W - pad.right, y1: pad.top + plotH, y2: pad.top + plotH, stroke: "rgba(148,163,184,0.32)", "stroke-width": 1 }));
  const stride = totalSteps > 16 ? Math.ceil(totalSteps / 12) : 1;
  for (let s = 1; s <= totalSteps; s++) {
    if (s !== 1 && s !== totalSteps && (s - 1) % stride !== 0) continue;
    const x = xOf(s);
    svg.appendChild(svgEl("line", { x1: x, x2: x, y1: pad.top + plotH, y2: pad.top + plotH + 5, stroke: "rgba(148,163,184,0.35)" }));
    svg.appendChild(
      svgEl(
        "text",
        { x, y: pad.top + plotH + 18, "text-anchor": "middle", fill: hasDraft && s === totalSteps ? "#fbbf24" : "#94a3b8", "font-size": 10.5, "font-family": mono },
        hasDraft && s === totalSteps ? "Draft" : String(s)
      )
    );
  }

  // Axis titles
  svg.appendChild(svgEl("text", { x: pad.left + plotW / 2, y: H - 6, "text-anchor": "middle", fill: "#94a3b8", "font-size": 11, "font-weight": 600 }, "Commit Count"));
  svg.appendChild(svgEl("text", { transform: `translate(15, ${pad.top + plotH / 2}) rotate(-90)`, "text-anchor": "middle", fill: "#94a3b8", "font-size": 11, "font-weight": 600 }, spec.label));

  // Area fill under Active Branch curve
  if (scope === "branch" && hist.items.length >= 2) {
    const pts = hist.items.map((it) => `${xOf(it.step)},${yOf(spec.getValue(it.metrics))}`);
    const baseY = pad.top + plotH;
    svg.appendChild(svgEl("path", { d: `M ${xOf(hist.items[0].step)},${baseY} L ${pts.join(" L ")} L ${xOf(hist.items[hist.items.length - 1].step)},${baseY} Z`, fill: "url(#scoreAreaGrad)" }));
  }

  // Commit edges
  for (const edge of hist.edges) {
    const a = hist.items[edge.fromIdx];
    const b = hist.items[edge.toIdx];
    const col = scope === "branch" ? "#38bdf8" : LANE_COLORS[edge.lane % LANE_COLORS.length];
    svg.appendChild(
      svgEl("line", {
        x1: xOf(a.step),
        y1: yOf(spec.getValue(a.metrics)),
        x2: xOf(b.step),
        y2: yOf(spec.getValue(b.metrics)),
        stroke: col,
        "stroke-width": scope === "branch" ? 2.6 : 2.1,
        opacity: 0.9,
        ...(edge.isMerge ? { "stroke-dasharray": "4 4" } : {}),
      })
    );
  }

  // Dashed extension to live working draft
  if (hasDraft && hist.items.length) {
    const last = hist.items[hist.items.length - 1];
    svg.appendChild(
      svgEl("line", {
        x1: xOf(last.step),
        y1: yOf(spec.getValue(last.metrics)),
        x2: xOf(totalSteps),
        y2: yOf(spec.getValue(draftM)),
        stroke: "#fbbf24",
        "stroke-width": 2.2,
        "stroke-dasharray": "5 4",
      })
    );
  }

  const showTip = (cx, cy, html) => {
    tooltip.innerHTML = html;
    tooltip.classList.remove("hidden");
    const wrapRect = $("history-chart-wrap").getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    const px = (cx / W) * svgRect.width + (svgRect.left - wrapRect.left);
    const py = (cy / H) * svgRect.height + (svgRect.top - wrapRect.top);
    tooltip.style.left = `${Math.min(Math.max(10, px + 14), wrapRect.width - 245)}px`;
    tooltip.style.top = `${Math.max(8, py - 46)}px`;
  };

  // Interactive commit dots
  hist.items.forEach((it, idx) => {
    const val = spec.getValue(it.metrics);
    const cx = xOf(it.step);
    const cy = yOf(val);
    const col = scope === "branch" ? "#38bdf8" : LANE_COLORS[it.lane % LANE_COLORS.length];

    if (it.step === peakStep && hist.items.length > 1) {
      svg.appendChild(svgEl("circle", { cx, cy, r: 9.5, fill: "none", stroke: "#4ade80", "stroke-width": 1.6, opacity: 0.85 }));
    }
    const dot = svgEl("circle", {
      class: "chart-point",
      cx,
      cy,
      r: it.isHead ? 6.2 : 4.8,
      fill: it.isHead ? "#ffffff" : col,
      stroke: col,
      "stroke-width": it.isHead ? 2.6 : 1.8,
    });

    const parent = it.parentId ? hist.items.find((x) => x.id === it.parentId) : null;
    const prevVal = parent ? spec.getValue(parent.metrics) : idx > 0 ? spec.getValue(hist.items[idx - 1].metrics) : null;
    const delta = prevVal !== null ? val - prevVal : null;
    const deltaStr = delta !== null && Math.abs(delta) > 1e-5 ? ` (${delta > 0 ? "+" : ""}${spec.format(delta)})` : "";
    const brStr = it.branches.length ? ` [${it.branches.join(", ")}]` : "";
    const stStr = it.metrics.valid ? "VALID" : (it.metrics.numSubpaths || 1) > 1 ? `${it.metrics.numSubpaths} subpaths` : "WIP";

    dot.addEventListener("mouseenter", () => {
      dot.setAttribute("r", "7.5");
      showTip(
        cx,
        cy,
        `<div class="ht-title">#${it.step} · ${escapeHtml(it.message)}</div>
         <div class="ht-meta">
           <span class="ht-score">${spec.label}: ${spec.format(val)}${spec.unit}${deltaStr}</span>
           <span>SHA ${it.id.slice(0, 7)}${escapeHtml(brStr)}</span>
           <span>Score ${it.metrics.score.toFixed(4)} · L ${fmt.formatDist(it.metrics.lengthM)} · D ${fmt.formatDist(it.metrics.diameterM)} · ${stStr}</span>
         </div>`
      );
    });
    dot.addEventListener("mouseleave", () => {
      dot.setAttribute("r", it.isHead ? "6.2" : "4.8");
      tooltip.classList.add("hidden");
    });
    dot.addEventListener("click", () => onSelectCommit(it));
    svg.appendChild(dot);

    if (scope === "all" && it.branches.length) {
      svg.appendChild(svgEl("text", { x: cx, y: cy - 10, "text-anchor": "middle", fill: col, "font-size": 9.5, "font-weight": 700, "font-family": mono }, it.branches[0]));
    }
  });

  if (hasDraft) {
    const dx = xOf(totalSteps);
    const dy = yOf(spec.getValue(draftM));
    const r = 6.5;
    const diamond = svgEl("polygon", {
      class: "chart-point",
      points: `${dx},${dy - r} ${dx + r},${dy} ${dx},${dy + r} ${dx - r},${dy}`,
      fill: "#fbbf24",
      stroke: "#ffffff",
      "stroke-width": 1.8,
    });
    diamond.addEventListener("mouseenter", () => {
      const val = spec.getValue(draftM);
      const d = val - (hist.items.length ? spec.getValue(hist.items[hist.items.length - 1].metrics) : 0);
      showTip(
        dx,
        dy,
        `<div class="ht-title">Uncommitted Working Draft</div>
         <div class="ht-meta">
           <span class="ht-score">${spec.label}: ${spec.format(val)}${spec.unit} (${d >= 0 ? "+" : ""}${spec.format(d)})</span>
           <span>Score ${draftM.score.toFixed(4)} · L ${fmt.formatDist(draftM.lengthM)} · D ${fmt.formatDist(draftM.diameterM)}</span>
         </div>`
      );
    });
    diamond.addEventListener("mouseleave", () => tooltip.classList.add("hidden"));
    svg.appendChild(diamond);
  }
}
