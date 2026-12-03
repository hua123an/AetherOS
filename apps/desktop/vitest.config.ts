import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		// Same alias as vite.config.ts: shadcn/Beautiful UI sources import via "@/*".
		alias: { "@": fileURLToPath(new URL("./web", import.meta.url)) },
	},
	test: { environment: "node", include: ["{web,electron,test}/**/*.test.{ts,tsx}"] },
});
