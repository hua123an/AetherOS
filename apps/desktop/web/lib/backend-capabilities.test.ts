import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentBackendStatus } from "../api";
import {
	ASSUMED_CAPABILITIES,
	imageAttachmentGate,
	backendAcceptsImages,
	capabilitiesFor,
	capabilityChips,
	effectiveBackendId,
	effectiveCapabilities,
	loadBackendStatusOnce,
	resetBackendCapabilityCache,
	unsupportedLabels,
} from "./backend-capabilities";

const CODEX_CAPS = {
	imageAttachments: false,
	injectChannel: true,
	nativeResume: true,
	budgetEnforced: true,
};
const PI_CAPS = {
	imageAttachments: false,
	injectChannel: false,
	nativeResume: true,
	budgetEnforced: true,
};

function status(overrides: Partial<AgentBackendStatus> = {}): AgentBackendStatus {
	return {
		configured: "codex",
		envOverride: null,
		envWins: false,
		effective: "codex",
		available: { pi: true, codex: true, native: true },
		capabilities: { native: ASSUMED_CAPABILITIES, pi: PI_CAPS, codex: CODEX_CAPS },
		paths: {
			bundledDir: "/Applications/OpenPI.app/Contents/Resources/openpi/bin",
			pi: "/Applications/OpenPI.app/Contents/Resources/openpi/bin/pi",
			codex: "/Applications/OpenPI.app/Contents/Resources/openpi/bin/codex",
			piHome: "/Users/x/.openpi/backends/pi",
			codexHome: "/Users/x/.openpi/backends/codex",
		},
		...overrides,
	};
}

beforeEach(() => {
	resetBackendCapabilityCache();
});

describe("capabilitiesFor", () => {
	it("reads the reported table per backend", () => {
		expect(capabilitiesFor(status(), "codex").imageAttachments).toBe(false);
		expect(capabilitiesFor(status(), "pi").injectChannel).toBe(false);
	});

	it("assumes support when the daemon is older and sends no table", () => {
		// A missing capability must never block the user: blocking on unknown
		// hides the real problem behind a disabled button.
		const legacy = status({ capabilities: undefined });
		expect(capabilitiesFor(legacy, "codex")).toEqual(ASSUMED_CAPABILITIES);
		expect(capabilitiesFor(null, "codex")).toEqual(ASSUMED_CAPABILITIES);
	});

	it("fills in keys missing from a partial payload", () => {
		const partial = status({
			capabilities: { codex: { imageAttachments: false } as never },
		});
		expect(capabilitiesFor(partial, "codex")).toEqual({
			...ASSUMED_CAPABILITIES,
			imageAttachments: false,
		});
	});
});

describe("effectiveBackendId", () => {
	it("accepts the three real ids", () => {
		expect(effectiveBackendId(status({ effective: "pi" }))).toBe("pi");
		expect(effectiveBackendId(status({ effective: "native" }))).toBe("native");
	});

	it("falls back to native for an unknown label", () => {
		expect(effectiveBackendId(status({ effective: "gpt-9" }))).toBe("native");
		expect(effectiveBackendId(null)).toBe("native");
	});

	it("reports the effective backend's capabilities, not the configured one", () => {
		// `configured: auto` + `effective: codex` is the common case; reading the
		// configured value would show the wrong chips.
		const st = status({ configured: "auto", effective: "codex" });
		expect(effectiveCapabilities(st).imageAttachments).toBe(false);
	});
});

describe("imageAttachmentGate", () => {
	it("blocks images on codex and says why", () => {
		const gate = imageAttachmentGate(status());
		expect(gate.allowed).toBe(false);
		expect(gate.backend).toBe("codex");
		expect(gate.reason).toContain("图片");
		expect(gate.reason).toContain("codex");
		// Documents are text-inlined, so the notice must not claim they are lost.
		expect(gate.reason).toContain("文档");
	});

	it("blocks images on pi too (TurnRequest carries text only)", () => {
		expect(imageAttachmentGate(status({ effective: "pi", configured: "pi" })).allowed).toBe(
			false,
		);
	});

	it("allows images on the native loop", () => {
		expect(
			imageAttachmentGate(status({ effective: "native", configured: "native" })).allowed,
		).toBe(true);
	});

	it("fails open when the status is unknown", () => {
		expect(imageAttachmentGate(null).allowed).toBe(true);
	});

	it("blocks a text-only model even on the native loop", () => {
		// The engine sends real `image_url` parts now, so a model that never
		// declared image input would 4xx the whole turn — refusing here is the
		// difference between "not here" and a failed turn.
		const gate = imageAttachmentGate(status({ effective: "native", configured: "native" }), {
			modelSupportsImages: false,
		});
		expect(gate.allowed).toBe(false);
		expect(gate.reason).toContain("模型");
		expect(gate.reason).toContain("input: image");
		// Documents still work with a text-only model.
		expect(gate.reason).toContain("文档");
	});

	it("blocks a text-only model on a text-only backend for the backend reason", () => {
		// Most specific no wins: switching model cannot fix pi.
		const gate = imageAttachmentGate(status({ effective: "pi", configured: "pi" }), {
			modelSupportsImages: false,
		});
		expect(gate.allowed).toBe(false);
		expect(gate.reason).toContain("pi");
		expect(gate.reason).not.toContain("input: image");
	});

	it("allows images when the model's modality is unknown", () => {
		// Fail open: an unknown model row must not block a capable setup.
		const gate = imageAttachmentGate(status({ effective: "native", configured: "native" }), {});
		expect(gate.allowed).toBe(true);
	});
});

describe("capabilityChips", () => {
	it("marks codex images as unavailable instead of hiding them", () => {
		const chips = capabilityChips(CODEX_CAPS);
		const images = chips.find((chip) => chip.label === "图片");
		expect(images?.supported).toBe(false);
		expect(unsupportedLabels(CODEX_CAPS)).toContain("图片");
	});

	it("lists pi's missing developer channel", () => {
		const channel = capabilityChips(PI_CAPS).find((chip) => chip.label === "独立通道");
		expect(channel?.supported).toBe(false);
		expect(channel?.hint).toContain("--append-system-prompt");
	});

	it("has nothing unsupported for the native loop", () => {
		expect(unsupportedLabels(ASSUMED_CAPABILITIES)).toEqual([]);
	});
});

describe("backendAcceptsImages", () => {
	it("reads the daemon once and reuses the answer", async () => {
		const loader = vi.fn().mockResolvedValue(status());
		const first = await backendAcceptsImages(loader);
		const second = await backendAcceptsImages(loader);
		expect(first.allowed).toBe(false);
		expect(second.allowed).toBe(false);
		expect(loader).toHaveBeenCalledTimes(1);
	});

	it("fails open when the daemon is unreachable", async () => {
		const loader = vi.fn().mockRejectedValue(new Error("daemon offline"));
		const gate = await backendAcceptsImages(loader);
		expect(gate.allowed).toBe(true);
	});

	it("retries after an offline read instead of caching the failure", async () => {
		// A daemon restart at startup must not pin the composer to "unknown"
		// (fail-open) for the rest of the session.
		const loader = vi
			.fn()
			.mockRejectedValueOnce(new Error("daemon offline"))
			.mockResolvedValueOnce(status());
		expect((await backendAcceptsImages(loader)).allowed).toBe(true);
		expect((await backendAcceptsImages(loader)).allowed).toBe(false);
		expect(loader).toHaveBeenCalledTimes(2);
	});

	it("re-reads after the cache is reset (backend switched)", async () => {
		const loader = vi
			.fn()
			.mockResolvedValueOnce(status())
			.mockResolvedValueOnce(status({ effective: "native", configured: "native" }));
		expect((await backendAcceptsImages(loader)).allowed).toBe(false);
		resetBackendCapabilityCache();
		expect((await backendAcceptsImages(loader)).allowed).toBe(true);
		expect(loader).toHaveBeenCalledTimes(2);
	});

	it("keeps one in-flight read for concurrent callers", async () => {
		const loader = vi.fn().mockResolvedValue(status());
		const [a, b] = await Promise.all([
			backendAcceptsImages(loader),
			backendAcceptsImages(loader),
		]);
		expect(a.allowed).toBe(false);
		expect(b.allowed).toBe(false);
		expect(loader).toHaveBeenCalledTimes(1);
		expect(loadBackendStatusOnce(loader)).toBe(loadBackendStatusOnce(loader));
	});
});
