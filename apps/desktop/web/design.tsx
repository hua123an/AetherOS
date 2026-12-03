import "@fontsource-variable/archivo";
import "@fontsource-variable/martian-mono";
import "./styles/tailwind.css";
import "./styles/notchset-bridge.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DesignSurface } from "./components/surfaces/design/design-surface";

// Same bootstrap as index.html: a reload keeps the chosen theme.
const stored = (() => {
	try {
		return localStorage.getItem("aether-theme");
	} catch {
		return null;
	}
})();
const dark = stored === "dark";
document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
document.documentElement.classList.toggle("dark", dark);
document.documentElement.classList.toggle("light", !dark);

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<DesignSurface />
	</StrictMode>,
);
