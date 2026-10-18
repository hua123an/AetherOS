// Browser-only regression against the real workspace + ComposerPredictions.
// Open composer-focus-regression.html on Vite. Native browser automation calls
// prepare(width), clicks the textarea, Shift+Tabs to Predictions, Tabs back to
// the textarea, Tabs to the toolbar, then clicks outside; verify each phase.
// Synthetic focus()/KeyboardEvents alone deliberately cannot pass this suite.
const frame = document.querySelector<HTMLIFrameElement>("#viewport")!;
const results = document.querySelector<HTMLPreElement>("#results")!;
const widths = [800, 320] as const;
const phases = ["normal", "mouse", "tab-predictions", "keyboard", "tab-control", "blurred"] as const;
type Phase = typeof phases[number];
const records: { width: number; phase: Phase; passed: boolean; border: string; shadow: string; focusVisible: boolean; active: string; composerWidth: number }[] = [];
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 260));
function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function report(error?: unknown) {
  const passed = !error && widths.every(width => phases.every(phase => records.some(r => r.width === width && r.phase === phase)));
  document.documentElement.dataset.composerFocusRegression = error ? "failed" : passed ? "passed" : "awaiting-native-input";
  results.textContent = JSON.stringify({ passed, error: error ? String(error) : undefined, checks: records }, null, 2);
}
async function initialize() {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (frame.contentDocument?.querySelector(".reference-composer textarea")) break;
    await settle();
  }
  const doc = frame.contentDocument!;
  const win = frame.contentWindow!;
  const composer = doc.querySelector<HTMLElement>(".reference-composer")!;
  const input = composer?.querySelector<HTMLTextAreaElement>("textarea");
  assert(Boolean(composer && input), "真实聊天组件未挂载");
  const wrapper = input!.parentElement!;
  assert(wrapper.classList.contains("composer-predictions"), "必须覆盖实际 Predictions 包装层");
  let modality = "none";
  let tabTarget: EventTarget | null = null;
  let pointerTarget: EventTarget | null = null;
  doc.addEventListener("pointerdown", event => {
    if (event.isTrusted) { modality = "pointer"; pointerTarget = event.target; }
  }, true);
  doc.addEventListener("keydown", event => {
    if (event.isTrusted && event.key === "Tab") { modality = "keyboard"; tabTarget = event.target; }
  }, true);
  // Resolve tokens to browser colors/shadows, including rgba theme values.
  const probe = doc.createElement("span");
  composer.append(probe);
  const color = (token: string) => {
    probe.style.color = `var(${token})`;
    return win.getComputedStyle(probe).color;
  };
  probe.style.boxShadow = "var(--shadow)";
  async function verify(phase: Phase) {
    try {
      await settle(); // Production border/shadow transition is 160ms.
      const width = Number.parseInt(frame.style.width);
      const outer = win.getComputedStyle(composer);
      const rect = composer.getBoundingClientRect();
      const innerRect = input!.getBoundingClientRect();
      const active = doc.activeElement as HTMLElement;
      const focusVisible = input!.matches(":focus-visible");
      assert(doc.documentElement.scrollWidth <= width, `${width}/${phase}: 页面横向溢出`);
      assert(rect.left >= 0 && rect.right <= width, `${width}/${phase}: composer 横向溢出`);
      assert(rect.top >= 0 && rect.bottom <= win.innerHeight, `${width}/${phase}: composer 纵向溢出`);
      assert(innerRect.left >= rect.left && innerRect.right <= rect.right, `${width}/${phase}: 输入控件溢出`);
      for (const element of [wrapper, input!]) {
        const style = win.getComputedStyle(element);
        assert([style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].every(v => v === "0px"), `${width}/${phase}: 内部重复边框`);
        assert(style.outlineStyle === "none" || style.outlineWidth === "0px", `${width}/${phase}: 内部重复 outline`);
        assert(style.boxShadow === "none", `${width}/${phase}: 内部重复 box-shadow`);
      }
      assert([outer.borderTopWidth, outer.borderRightWidth, outer.borderBottomWidth, outer.borderLeftWidth].every(v => v === "1px"), `${width}/${phase}: 外框应只有 1px`);
      assert(outer.outlineStyle === "none", `${width}/${phase}: 外框不应叠加 outline`);
      assert(outer.borderTopColor === color(focusVisible ? "--text-secondary" : "--border"), `${width}/${phase}: 中性色焦点边框错误`);
      assert(outer.boxShadow === win.getComputedStyle(probe).boxShadow, `${width}/${phase}: 不应出现额外蓝色阴影`);
      if (phase === "mouse") {
        assert(modality === "pointer" && pointerTarget === input && active === input, "必须真实鼠标点击输入框");
      } else if (phase === "keyboard") {
        assert(modality === "keyboard" && tabTarget !== input && active === input && focusVisible, "必须由真实 Tab 进入输入框且显示焦点");
        assert(outer.borderTopColor !== color("--border"), "键盘焦点不能与普通状态相同");
      } else if (phase === "tab-control" || phase === "tab-predictions") {
        assert(modality === "keyboard" && active.tagName === "BUTTON" && composer.contains(active) && active.matches(":focus-visible"), "Tab 必须进入可见的真实按钮");
        assert(phase === "tab-predictions" ? wrapper.contains(active) : !wrapper.contains(active), "Tab 顺序错误");
        const style = win.getComputedStyle(active);
        assert(style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0, "按钮键盘焦点不可见");
      } else {
        assert(!composer.contains(active), `${phase}: 应失焦`);
      }
      records.push({ width, phase, passed: true, border: outer.border, shadow: outer.boxShadow, focusVisible, active: active.tagName, composerWidth: rect.width });
      report();
      return records.at(-1);
    } catch (error) { report(error); throw error; }
  }
  const api = {
    async prepare(width: number) {
      assert(widths.includes(width as 800 | 320), "仅覆盖约定的 800 / 320px 视口");
      frame.style.width = `${width}px`;
      (doc.activeElement as HTMLElement)?.blur();
      modality = "none";
      return verify("normal");
    },
    verify,
  };
  Object.assign(window, { composerFocusRegression: api });
  // DOM bridge also works with browser tools running in an isolated JS world.
  // It does not synthesize input: verify still requires trusted pointer/Tab events.
  document.addEventListener("composer-focus-prepare", () => {
    void api.prepare(Number(document.documentElement.dataset.requestWidth)).catch(report);
  });
  document.addEventListener("composer-focus-verify", () => {
    const phase = document.documentElement.dataset.requestPhase as Phase;
    if (phases.includes(phase)) void verify(phase).catch(report);
  });
  report();
}
initialize().catch(report);
export {};
