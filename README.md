# LTL Studio

A zero-build, pure vanilla JS visual route editor and local Git workspace for designing [Long Tiny Loop (LTL)](https://longtinyloop.com) routes directly on satellite and OpenStreetMap tiles.

## Features
- **Blender-style Vertex / Edge editing (`Tab`):**
  - **Vertex mode (`1`):** Click any outermost endpoint to extend by default; hover/click another subpath’s endpoint to snap-join automatically; double-click any edge to insert a new node; drag any node to move; right-click or `Del` to delete.
  - **Edge mode (`2`):** Click any edge (`Shift+Click` for contiguous spans) to delete/split into subpaths, `S`/double-click to subdivide, or drag the midpoint diamond to bend live.
- **Multi-subpath editing:** Start disconnected sections anywhere (`N`), compute unified global Convex Hull, Rotating Calipers (`D_hull`), Reuleaux zero-cost (`ΔD = 0`) green flank zone, and combined length/score across all subpaths.
- **Live floating cursor peak-capture HUD:** Shows real-time in-edit `ΔScore`, `↗`/`↘` trend, `★ MAX` capture, drop-off-max delta, caliper shifts, and a golden ghost peak marker while keeping the top header steady on commit-level progress.
- **Built-in Git DAG + Export/Sync:** Local IndexedDB commits, branches, forks, merges, visual commit graph, clickable Commit Count vs. LTL Score history chart, GeoJSON (`LineString` / `MultiLineString`), GPX, native `git fast-import` full-repo export, and direct `api.github.com` Pull/Push (no proxy/backend).
- **Quick utilities:** Inline clickable `km`/`mi` toggle next to Length, `Sat | OSM` switcher (`M`), and one-click Google Maps Street View (`G`, `Alt+Click`, or right-click map).

## Run Locally
Serve the static directory with any HTTP server (no build step or `npm install`):

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

Then open **http://127.0.0.1:8765/**.

## Tests (Zero Dependencies)
Requires Node 20+:

```bash
node --test tests/*.test.mjs
```