import { describe, expect, it } from "vitest";
import {
  isSuccessfulActionResult,
  nextRefreshNonce,
  normalizeHttpProxy,
  personalMemoryPageOffset,
  clampPage,
  paginate,
  projectNameFromWorkspace,
} from "./frontend-fixes";

describe("frontend fixes", () => {
  it("paginates page switches and clamps both boundaries", () => {
    const memories = Array.from({ length: 25 }, (_, index) => `memory-${index}`);
    expect(paginate(memories, 0, 12)).toMatchObject({ page: 0, pageCount: 3, items: memories.slice(0, 12) });
    expect(paginate(memories, 1, 12)).toMatchObject({ page: 1, pageCount: 3, items: memories.slice(12, 24) });
    expect(paginate(memories, 99, 12)).toMatchObject({ page: 2, pageCount: 3, items: ["memory-24"] });
    expect(paginate(memories, -1, 12)).toMatchObject({ page: 0, pageCount: 3, items: memories.slice(0, 12) });
  });

  it("resets the effective page when a category filter leaves fewer records", () => {
    expect(paginate(["only-match"], 2, 12)).toEqual({ page: 0, pageCount: 1, items: ["only-match"] });
    expect(personalMemoryPageOffset(5)).toBe(60);
    expect(clampPage(5, 61)).toBe(5);
    expect(clampPage(5, 50)).toBe(4);
  });

  it("uses the real workspace basename and an explicit fallback", () => {
    expect(projectNameFromWorkspace("/work/AetherOS")).toBe("AetherOS");
    expect(projectNameFromWorkspace("C:\\work\\AetherOS")).toBe("AetherOS");
    expect(projectNameFromWorkspace(undefined)).toBe("未指定项目");
  });

  it("does not treat a false native action result as success", () => {
    expect(isSuccessfulActionResult(true)).toBe(true);
    expect(isSuccessfulActionResult(undefined)).toBe(true);
    expect(isSuccessfulActionResult(false)).toBe(false);
  });

  it("clears a missing or null proxy setting", () => {
    expect(normalizeHttpProxy(undefined)).toBe("");
    expect(normalizeHttpProxy(null)).toBe("");
    expect(normalizeHttpProxy("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  });

  it("changes the diff refresh nonce", () => {
    expect(nextRefreshNonce(0)).toBe(1);
    expect(nextRefreshNonce(4)).toBe(5);
  });
});
