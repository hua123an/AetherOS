import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { McpSettings } from "./mcp-settings";

describe("native MCP settings", () => {
	const empty = { configured: false, loaded: false, packageSources: [], extensionPaths: [], commands: [], tools: [], servers: [] };
	it("offers visual and raw configuration before the first connection", () => {
		const html = renderToStaticMarkup(<McpSettings capabilities={empty} />);
		expect(html).toContain("配置服务");
		expect(html).toContain("新增服务");
		expect(html).toContain("尚未配置 MCP 服务");
		expect(html).not.toContain("安装 MCP 适配器");
		// Third-party app authorization lives above the raw MCP server list.
		expect(html).toContain("应用授权");
	});
	it("renders server connection state, transport/exposure metadata, actions, and diagnostics", () => {
		const html = renderToStaticMarkup(
			<McpSettings
				capabilities={{
					...empty,
					configured: true,
					servers: [
						{
							name: "fixture",
							status: "approval_required",
							toolCount: 2,
							transport: "stdio",
							exposure: "deferred",
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-memory"],
							envKeys: ["API_KEY"],
						},
						{ name: "failed", status: "error", toolCount: 0, error: "Connection closed" },
					],
					diagnostics: ["Invalid MCP server entry 3"],
				}}
			/>,
		);
		expect(html).toContain("等待授权");
		expect(html).toContain("2 个工具");
		expect(html).toContain("Stdio 本地进程");
		expect(html).toContain("按需加载 (tool_search)");
		expect(html).toContain("测试连接");
		expect(html).toContain("ENV: API_KEY");
		expect(html).toContain("Connection closed");
		expect(html).toContain("Invalid MCP server entry 3");
	});
});
