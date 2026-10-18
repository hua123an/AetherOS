import { useCallback, useEffect, useRef, useState } from "react";
import { desktopApi } from "../api";
import type { GitStatusResult } from "../types";

/** Each workspace visit has its own identity, including A → B → A. */
export function useGitStatus(cwd?: string) {
	const scope = useRef({ cwd, generation: 0 });
	if (scope.current.cwd !== cwd) {
		scope.current = { cwd, generation: scope.current.generation + 1 };
	}
	const currentScope = scope.current;
	const requestId = useRef(0);
	const [state, setState] = useState<{
		scope: typeof currentScope;
		status: GitStatusResult | null;
		loading: boolean;
	}>({ scope: currentScope, status: null, loading: false });

	const loadGitStatus = useCallback(async (requestedCwd?: string) => {
		const targetCwd = requestedCwd ?? cwd;
		// Old event handlers must not start a refresh for a previous workspace.
		if (scope.current !== currentScope || targetCwd !== cwd) return;
		const id = ++requestId.current;
		const isCurrent = () => scope.current === currentScope && requestId.current === id;
		if (!targetCwd) {
			setState({ scope: currentScope, status: null, loading: false });
			return;
		}
		setState((previous) => ({
			scope: currentScope,
			status: previous.scope === currentScope ? previous.status : null,
			loading: true,
		}));
		try {
			const status = await desktopApi.getGitStatus(targetCwd);
			if (isCurrent()) setState({ scope: currentScope, status, loading: false });
		} catch {
			if (isCurrent()) setState({ scope: currentScope, status: null, loading: false });
		}
	}, [cwd, currentScope]);

	useEffect(() => {
		void loadGitStatus();
		return () => { ++requestId.current; };
	}, [loadGitStatus]);

	// Hide A synchronously on B's first render, before the loading effect runs.
	return {
		gitStatus: state.scope === currentScope ? state.status : null,
		gitLoading: state.scope === currentScope ? state.loading : Boolean(cwd),
		loadGitStatus,
	};
}
