/** Controllers shared by daemon dispatch and Pi task-control tools. */
export const activeTaskRuns = new Map<string, AbortController>();
