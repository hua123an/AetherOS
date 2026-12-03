import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
	root: "web",
	// Relative asset URLs. The packaged app loads index.html over file://, where a
	// root-absolute "/assets/..." resolves to the filesystem root and the page
	// renders blank with no error in the terminal.
	base: "./",
	// The old desktop installed @vitejs/plugin-react at the repo root but never
	// used it here, so every UI edit was a full page reload instead of a Fast
	// Refresh update.
	plugins: [react(), tailwindcss()],
	resolve: {
		// shadcn components (and Beautiful UI's copied source) import through "@/*".
		alias: { "@": fileURLToPath(new URL("./web", import.meta.url)) },
	},
	build: { outDir: "../dist", emptyOutDir: true, chunkSizeWarningLimit: 1200 },
	// 5179 belongs to the installed app's native OAuth callback listener; running
	// the dev server there fails whenever AetherOS.app is open.
	server: { host: "127.0.0.1", port: 5180, strictPort: true },
});
