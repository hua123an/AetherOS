import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

const VISION_OCR_SWIFT = `import Foundation
import Vision
import AppKit

let args = CommandLine.arguments
guard args.count > 1 else { exit(0) }
let url = URL(fileURLWithPath: args[1])
guard let image = NSImage(contentsOf: url),
      let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  exit(0)
}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.usesLanguageCorrection = true
request.minimumTextHeight = 0.012
let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
  try handler.perform([request])
  let observations = request.results ?? []
  var lines: [String] = []
  for obs in observations {
    if let top = obs.topCandidates(1).first {
      let s = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
      if !s.isEmpty { lines.append(s) }
    }
  }
  print(lines.joined(separator: "\\n"))
} catch {
  exit(0)
}
`;

const SECRET_TOKEN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{20,}|sk-ant-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,})\b|\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{10,}\b/g;
const PASSWORD_LINE_RE = /^(\s*(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\s*[:=]\s*)\S+/gim;

export function cleanAndRedactOcrText(raw: string, maxChars = 1600): string {
	if (!raw) return "";
	const redacted = raw
		.replace(SECRET_TOKEN_RE, "[REDACTED_SECRET]")
		.replace(PASSWORD_LINE_RE, "$1[REDACTED]");

	const lines: string[] = [];
	const seen = new Set<string>();
	for (const rawLine of redacted.split(/\r?\n/)) {
		const line = rawLine.replace(/\s+/g, " ").trim();
		if (line.length < 2) continue;
		// Skip pure punctuation / chrome toolbar noise
		if (/^[\W_]+$/.test(line)) continue;
		if (seen.has(line)) continue;
		seen.add(line);
		lines.push(line);
		if (lines.length >= 60) break;
	}
	const joined = lines.join("\n").trim();
	return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

export function createMacVisionOcr(cacheDir: string) {
	const binDir = join(cacheDir, "bin");
	const binPath = join(binDir, "aether-vision-ocr-v2");
	const srcPath = join(binDir, "aether-vision-ocr-v2.swift");
	let compilePromise: Promise<string | null> | null = null;
	let lastCompileFailAt = 0;
	const COMPILE_RETRY_BACKOFF_MS = 60_000;

	async function ensureCompiled(): Promise<string | null> {
		if (process.platform !== "darwin") return null;
		if (existsSync(binPath)) return binPath;
		if (lastCompileFailAt > 0 && Date.now() - lastCompileFailAt < COMPILE_RETRY_BACKOFF_MS) return null;
		if (compilePromise) return compilePromise;
		compilePromise = (async () => {
			const tmpBin = `${binPath}.tmp.${randomUUID().slice(0, 8)}`;
			try {
				await mkdir(binDir, { recursive: true, mode: 0o700 });
				await writeFile(srcPath, VISION_OCR_SWIFT, { encoding: "utf8", mode: 0o600 });
				await execFile("/usr/bin/swiftc", [srcPath, "-o", tmpBin], {
					timeout: 30_000,
					maxBuffer: 512 * 1024,
				});
				await rename(tmpBin, binPath);
				lastCompileFailAt = 0;
				return existsSync(binPath) ? binPath : null;
			} catch {
				lastCompileFailAt = Date.now();
				await unlink(tmpBin).catch(() => undefined);
				return null;
			} finally {
				compilePromise = null;
			}
		})();
		return compilePromise;
	}

	return {
		warmUp(): void {
			void ensureCompiled();
		},
		async recognizeImageBuffer(imageBytes: Buffer): Promise<string> {
			if (process.platform !== "darwin" || !imageBytes.length) return "";
			const exe = await ensureCompiled();
			if (!exe) return "";
			const imgPath = join(tmpdir(), `aether-ocr-${randomUUID()}.jpg`);
			try {
				await writeFile(imgPath, imageBytes, { mode: 0o600 });
				const { stdout } = await execFile(exe, [imgPath], {
					encoding: "utf8",
					timeout: 6_500,
					maxBuffer: 256 * 1024,
				});
				return cleanAndRedactOcrText(stdout);
			} catch {
				return "";
			} finally {
				await unlink(imgPath).catch(() => undefined);
			}
		},
	};
}
