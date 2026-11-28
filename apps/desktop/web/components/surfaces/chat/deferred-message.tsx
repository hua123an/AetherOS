import { type ReactNode, useEffect, useRef, useState } from "react";

/** Defer old messages until they approach the viewport, retaining visited widget state. */
export function DeferredMessage({ eager, children }: { eager: boolean; children: () => ReactNode }) {
	const element = useRef<HTMLDivElement>(null);
	const [visited, setVisited] = useState(eager || typeof IntersectionObserver === "undefined");
	useEffect(() => {
		if (visited || eager || !element.current) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) {
				setVisited(true);
				observer.disconnect();
			}
		}, { rootMargin: "1200px 0px" });
		observer.observe(element.current);
		return () => observer.disconnect();
	}, [eager, visited]);
	// Search and navigation can explicitly request immediate rendering.
	return (
		<div ref={element} style={{
			contentVisibility: eager ? "visible" : "auto",
			containIntrinsicSize: "auto 240px",
			minHeight: visited || eager ? undefined : 240,
		}}>
			{visited || eager ? children() : null}
		</div>
	);
}
