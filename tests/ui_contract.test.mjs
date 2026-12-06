import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JS_DIR = path.join(ROOT, "js");

test("all JS ES modules pass node --check syntax validation", () => {
  const files = fs.readdirSync(JS_DIR).filter((f) => f.endsWith(".js"));
  assert.ok(files.length >= 5, "Expected core ES modules in js/");
  for (const f of files) {
    execFileSync(process.execPath, ["--check", path.join(JS_DIR, f)], { stdio: "pipe" });
  }
});

test("index.html has unique DOM IDs and matches every $() lookup in app.js & chart.js", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(JS_DIR, "app.js"), "utf8");
  const chartJs = fs.readFileSync(path.join(JS_DIR, "chart.js"), "utf8");

  const idList = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const htmlIds = new Set(idList);
  assert.equal(htmlIds.size, idList.length, "Duplicate id attributes found in index.html");

  const jsIds = [...new Set([...(appJs + "\n" + chartJs).matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))];
  const missing = jsIds.filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], `Missing DOM IDs in index.html: ${missing.join(", ")}`);
});

test("local stylesheet and entrypoint script referenced by index.html exist", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.ok(html.includes('href="./style.css"'));
  assert.ok(html.includes('src="./js/app.js"'));
  assert.ok(fs.existsSync(path.join(ROOT, "style.css")));
  assert.ok(fs.existsSync(path.join(JS_DIR, "app.js")));
});
