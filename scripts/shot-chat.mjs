/**
 * Open the app in a headless browser, switch to the chat surface and capture a
 * screenshot, so the message page can be inspected without launching Electron.
 *
 * Run with:  node scripts/shot-chat.mjs [out.png]
 */

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 9355;
const URL_TO_OPEN = process.env.AETHER_URL ?? "http://127.0.0.1:5180/";
const out = process.argv[2] ?? "/tmp/shot/chat.png";

const profile = mkdtempSync(join(tmpdir(), "aether-shot-"));
const chrome = spawn(CHROME, [
  "--headless=new",
  `--remote-debugging-port=${PORT}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--no-sandbox",
  "--disable-gpu",
  "--hide-scrollbars",
  "--window-size=1400,900",
  `--user-data-dir=${profile}`,
  URL_TO_OPEN,
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(method, params = {}, awaitPromise = true) {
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
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timeout`)), 20_000);
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id === 1) {
        clearTimeout(timer);
        resolve(message.result);
      }
    };
    ws.onerror = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    ws.send(JSON.stringify({ id: 1, method, params: { ...params, awaitPromise } }));
  });
  ws.close();
  return result;
}

async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, returnByValue: true });
  return result?.result?.value;
}

try {
  await sleep(3500);
  // The chat surface is a panel, not a route: click the sidebar entry.
  const clicked = await evaluate(`(() => {
    const nodes = [...document.querySelectorAll('button, a, [role="button"]')];
    const target = nodes.find((n) => (n.textContent || '').trim() === '对话');
    if (!target) return 'not found';
    target.click();
    return 'clicked';
  })()`);
  console.log("sidebar 对话:", clicked);

  await sleep(2500);
  const view = await evaluate(`(() => ({
    hasThread: Boolean(document.querySelector('.message-thread')),
    hasComposer: Boolean(document.querySelector('.composer, textarea')),
    title: document.title,
    bodySample: (document.body.innerText || '').slice(0, 120),
  }))()`);
  console.log("chat surface:", JSON.stringify(view));

  const shot = await send("Page.captureScreenshot", { format: "png" }, false);
  if (shot?.data) {
    writeFileSync(out, Buffer.from(shot.data, "base64"));
    console.log("wrote", out);
  } else {
    console.error("no screenshot data");
  }
} finally {
  chrome.kill();
}
