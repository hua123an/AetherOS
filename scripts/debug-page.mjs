/**
 * Load a URL in a headless browser, collect console messages and page errors,
 * and optionally dump a slice of the rendered DOM. For diagnosing a page that
 * renders blank.
 *
 * Run with:  node scripts/debug-page.mjs <url>
 */

import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 9366;
const url = process.argv[2] ?? "http://127.0.0.1:5180/";

const profile = mkdtempSync(join(tmpdir(), "aether-debug-"));
const chrome = spawn(CHROME, [
  "--headless=new",
  `--remote-debugging-port=${PORT}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--no-sandbox",
  "--disable-gpu",
  "--window-size=1400,900",
  `--user-data-dir=${profile}`,
  url,
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  let target = null;
  for (let attempt = 0; attempt < 60 && !target; attempt++) {
    try {
      const list = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
      target = list.find((t) => t.type === "page" && t.url.startsWith("http")) ?? null;
    } catch {
      target = null;
    }
    if (!target) await sleep(250);
  }
  if (!target) throw new Error("no page target");

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
    setTimeout(() => reject(new Error("socket timeout")), 10_000);
  });

  const logs = [];
  let nextId = 1;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message.result);
      pending.delete(message.id);
      return;
    }
    if (message.method === "Runtime.consoleAPICalled") {
      const args = (message.params.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(" ");
      logs.push(`[${message.params.type}] ${args}`);
    }
    if (message.method === "Runtime.exceptionThrown") {
      const d = message.params.exceptionDetails;
      logs.push(`[exception] ${d.exception?.description ?? d.text}`);
    }
    if (message.method === "Log.entryAdded") {
      logs.push(`[log:${message.params.entry.level}] ${message.params.entry.text}`);
    }
  };

  const call = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });

  await call("Runtime.enable");
  await call("Log.enable");
  await call("Page.enable");
  await call("Page.reload", { ignoreCache: true });
  await sleep(5000);

  const dom = await call("Runtime.evaluate", {
    expression: `(() => {
      const root = document.getElementById('root');
      return {
        title: document.title,
        rootChildren: root ? root.children.length : -1,
        rootHtmlLength: root ? root.innerHTML.length : -1,
        bodyText: (document.body.innerText || '').slice(0, 300),
      };
    })()`,
    returnByValue: true,
  });

  console.log("DOM:", JSON.stringify(dom?.result?.value, null, 2));
  console.log("\nConsole:");
  console.log(logs.length === 0 ? "  (no messages)" : logs.slice(-40).map((l) => "  " + l).join("\n"));

  ws.close();
} finally {
  chrome.kill();
}
