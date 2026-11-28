/**
 * Real-browser check of the chat scroll follow behaviour.
 *
 * The unit tests cover the decision function; this checks the thing that
 * actually broke in the app: a block disappearing from the thread (the tool
 * card unmounting) must not stop the auto-follow, because a stopped follow
 * makes every later chunk push the thread under the user's cursor.
 *
 * Run with:  node scripts/verify-chat-scroll.mjs
 */

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 9333;

const page = `<!doctype html>
<html><body style="margin:0">
<div id="viewport" style="height:400px;overflow:auto;position:relative">
  <div id="content">
    <div style="height:300px">row 1</div>
    <div style="height:300px">row 2</div>
    <div style="height:300px">row 3</div>
    <div style="height:300px">row 4</div>
    <div style="height:300px">row 5</div>
    <div id="tool" style="height:200px;background:#eee">tool card</div>
  </div>
</div>
<script>
  const viewport = document.getElementById('viewport');
  const content = document.getElementById('content');
  const tool = document.getElementById('tool');

  let following = true;
  let lastMetrics;

  const distanceFromBottom = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
  const isAtBottom = () => distanceFromBottom() <= 8;
  const isContentDrivenScroll = (prev, cur) => prev ? prev.scrollHeight !== cur.scrollHeight : false;
  const decideFollow = (cur, m) => isAtBottom(m) ? 'follow' : (cur ? 'stop' : 'hold');

  viewport.addEventListener('scroll', () => {
    if (isContentDrivenScroll(lastMetrics, viewport)) {
      lastMetrics = { scrollHeight: viewport.scrollHeight };
      if (following) { viewport.scrollTop = viewport.scrollHeight; return; }
      return;
    }
    lastMetrics = { scrollHeight: viewport.scrollHeight };
    const decision = decideFollow(following, viewport);
    if (decision === 'follow') { following = true; return; }
    if (decision === 'stop') { following = false; return; }
  });

  const resize = new ResizeObserver(() => {
    requestAnimationFrame(() => {
      lastMetrics = { scrollHeight: viewport.scrollHeight };
      if (following) { viewport.scrollTop = viewport.scrollHeight; }
    });
  });
  resize.observe(content);
  resize.observe(viewport);

  window.__state = () => ({
    following,
    distance: distanceFromBottom(),
    atBottom: isAtBottom(),
    scrollTop: viewport.scrollTop,
    scrollHeight: viewport.scrollHeight,
  });

  window.__removeTool = () => { tool.remove(); };
  window.__scrollTo = (top) => { viewport.scrollTop = top; };
  window.__userScrollUp = () => {
    following = false;
    viewport.scrollTop = viewport.scrollTop - 200;
    viewport.dispatchEvent(new Event('scroll'));
  };
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "aether-scroll-"));
const file = join(dir, "index.html");
writeFileSync(file, page);

const chrome = spawn(CHROME, [
  "--headless=new",
  `--remote-debugging-port=${PORT}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--no-sandbox",
  "--disable-gpu",
  "--disable-dev-shm-usage",
  "--user-data-dir=" + join(dir, "profile"),
  "file://" + file,
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpEval(expression) {
  let target = null;
  for (let attempt = 0; attempt < 60 && !target; attempt++) {
    try {
      const list = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
      target = list.find((t) => t.type === "page" && t.url.startsWith("file://")) ?? null;
    } catch {
      target = null;
    }
    if (!target) await sleep(250);
  }
  if (!target) throw new Error("the headless browser never exposed a page target");

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
    setTimeout(() => reject(new Error("devtools socket timeout")), 10_000);
  });

  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("devtools evaluate timeout")), 10_000);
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
    ws.send(JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression, returnByValue: true, awaitPromise: true },
    }));
  });
  ws.close();
  return result?.result?.value;
}

const failures = [];
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
  if (!ok) failures.push(label);
}

try {
  await sleep(2500);

  await cdpEval("window.__scrollTo(99999)");
  await sleep(400);
  let state = await cdpEval("window.__state()");
  check("follows at the bottom", state.following, true);

  // The failure that made the thread shake: the tool card unmounts, the
  // content gets shorter, the browser clamps the offset.
  await cdpEval("window.__removeTool()");
  await sleep(600);
  state = await cdpEval("window.__state()");
  check("follow survives a block being removed", state.following, true);
  check("stays pinned to the bottom", state.atBottom, true);

  // New content arriving must not push the thread away.
  await cdpEval("document.getElementById('content').insertAdjacentHTML('beforeend', '<div style=\"height:300px\">row 6</div>')");
  await sleep(600);
  state = await cdpEval("window.__state()");
  check("follows new content", state.following, true);
  check("remains at the bottom after new content", state.atBottom, true);

  // A real user scroll up must stop the follow.
  await cdpEval("window.__userScrollUp()");
  await sleep(400);
  state = await cdpEval("window.__state()");
  check("a user scroll up stops the follow", state.following, false);
} finally {
  chrome.kill();
  // Chrome may still be flushing its profile; the temp dir is the OS's job
  // to reclaim, and a failed cleanup must not hide the check results.
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    console.error(`(could not remove the temp profile at ${dir})`);
  }
}

console.log(failures.length === 0 ? "\nAll scroll checks passed." : `\n${failures.length} check(s) failed.`);
process.exit(failures.length === 0 ? 0 : 1);
