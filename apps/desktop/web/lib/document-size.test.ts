import { describe, expect, it } from "vitest";
import { utf8ByteLength } from "./document-size";

describe("utf8ByteLength", () => {
  it("counts ASCII as one byte per character", () => {
    expect(utf8ByteLength("AetherOS".repeat(4))).toBe("AetherOS".length * 4);
  });

  it("counts Chinese characters by their UTF-8 byte length", () => {
    expect(utf8ByteLength("中文")).toBe(6);
  });

  it("counts emoji as four UTF-8 bytes", () => {
    expect(utf8ByteLength("🙂")).toBe(4);
  });

  it("preserves the exact 4 MiB boundary and rejects one byte over it", () => {
    const limit = 4 * 1024 * 1024;
    const ascii = "a".repeat(limit - 4);
    expect(utf8ByteLength(`${ascii}🙂`)).toBe(limit);
    expect(utf8ByteLength(`${ascii}🙂a`)).toBe(limit + 1);
  });
});
