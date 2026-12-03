import { useAgentOS } from "./agent-os";

/**
 * Compatibility hook for Git surfaces. The workspace Git snapshot and refresh
 * lifecycle live in the shared Agent OS store, keyed by canonical workspace
 * path, so switching views does not create parallel status requests.
 */
export function useGitStatus(cwd?: string) {
	const state = useAgentOS({ workspace: cwd });
	return {
		gitStatus: state.gitStatus,
		gitLoading: state.gitLoading,
		loadGitStatus: state.refreshGitStatus,
	};
}
