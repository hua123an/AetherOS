import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("TodayTab action-card entry point", () => {
  it("uses the atomic desktop action-card API rather than bypassing card execution", () => {
    const source = readFileSync(new URL("./today-tab.tsx", import.meta.url), "utf8");
    expect(source).toContain("desktopApi.executeActionCard(card.id)");
    expect(source).not.toContain("desktopApi.executeThroughGateway(");
    expect(source).toContain("result.success");
    expect(source).toContain("忽略失败");
  });
});
