import { useEffect } from "react";

export function useDialogEscape(active: boolean, onClose: () => void, disabled = false): void {
	useEffect(() => {
		if (!active || disabled) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [active, disabled, onClose]);
}
