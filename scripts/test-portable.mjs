import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const root = resolve(process.argv[2] ?? ".");
const nodes = [
  ["start", "start", {}],
  ["navigate", "navigate", { url: "data:text/html,<input id='name'><button onclick=\"document.querySelector('h1').textContent=document.querySelector('input').value\">OK</button><h1></h1>" }],
  ["fill", "fill", { locator: { strategy: "css", value: "#name" }, value: "portable smoke" }],
  ["click", "click", { locator: { strategy: "css", value: "button" } }],
  ["assert", "assertText", { locator: { strategy: "css", value: "h1" }, expected: "portable smoke" }],
  ["end", "end", {}],
].map(([id, type, config], i) => ({ id, type, config, label: id, position: { x: i * 100, y: 0 } }));
const scenario = {
  schemaVersion: "1.0",
  metadata: { id: "portable-smoke", name: "portable smoke", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  settings: { browser: "chromium", headless: true, timeoutMs: 10000, viewport: { width: 800, height: 600 } },
  variables: {}, nodes,
  edges: nodes.slice(1).map((n, i) => ({ id: "e" + i, source: nodes[i].id, target: n.id })),
};
const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: resolve(root, "browsers") };
for (const key of Object.keys(env)) {
  if (["NODE_PATH", "NODE_OPTIONS", "SCENARIO_CHROMIUM_PATH"].includes(key.toUpperCase())) delete env[key];
}
const child = spawn(resolve(root, "node.exe"), ["--import", "tsx", "sidecar/main.ts", "--stdin"], {
  cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
});
let stderr = "";
let timedOut = false;
const events = [];
child.stderr.on("data", chunk => { stderr += chunk; });
const lines = createInterface({ input: child.stdout });
let parseError;
lines.on("line", line => {
  try { events.push(JSON.parse(line)); } catch (error) { parseError = error; }
});
child.stdin.on("error", error => { stderr += String(error); });
const timer = setTimeout(() => {
  timedOut = true;
  const kill = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  kill.on("error", () => child.kill());
  kill.on("exit", () => child.kill());
}, 60000);
try {
  const exit = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  child.stdin.write(JSON.stringify(scenario) + "\n");
  const result = await exit;
  assert.equal(timedOut, false, "Portable runner timed out");
  assert.equal(result.code, 0, stderr);
  assert.equal(result.signal, null);
  assert.ifError(parseError);
  assert.equal(events.filter(e => e.type === "run.finished").length, 1);
  assert.equal(events.find(e => e.type === "run.finished")?.status, "completed");
  assert.deepEqual(events.filter(e => e.type === "node.completed").map(e => e.nodeId), nodes.map(n => n.id));
  console.log("Portable smoke test passed: bundled Chromium, navigation, fill, click, assertion.");
} finally {
  clearTimeout(timer);
  child.stdin.destroy();
  lines.close();
}
