import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat, lstat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { dataDir, assertNodeWritesEnabled } from "./paths.js";
import { runPiTurn } from "./agent/pi.js";
import { createFilesystemCapabilityTools } from "./agent/capability-gateway.js";
import { registerKillSwitchHandler } from "./safety-ops.js";
import { signalProcessTree } from "./agent/process-memory.js";

type Config = { kind?: unknown; repository?: unknown };

type RunConfig = Config & { judge_model?: unknown; judge_api_base?: unknown };
type Task = { id: string; domain: string; instructions: string; inputs: string; inputName: "task_folder" | "documents" };

function taskIdParts(id: string): string[] {
	const parts = id.split(/[\\/]/);
	if (!id || parts.some((part) => !part || part === "." || part === "..")) throw new Error("task id must be a relative dataset path");
	return parts;
}

async function loadOfficialTask(config: RunConfig, repository: string, taskId: string): Promise<Task> {
	const parts = taskIdParts(taskId);
	const root = await realpath(config.kind === "job_bench" ? join(repository, "dataset/main") : join(repository, "tasks"));
	const folder = await realpath(join(root, ...parts));
	if (!folder.startsWith(`${root}${sep}`)) throw new Error("task escapes the benchmark dataset");
	if (config.kind === "job_bench") {
		const inputs = await realpath(join(folder, "task_folder"));
		if (!inputs.startsWith(`${folder}${sep}`)) throw new Error("JobBench inputs escape the task directory");
		const instructionFile = await realpath(join(inputs, "TASK_INSTRUCTIONS.txt"));
		if (!instructionFile.startsWith(`${inputs}${sep}`)) throw new Error("JobBench instructions escape the task input directory");
		return { id: taskId, domain: parts[0]!, instructions: await readFile(instructionFile, "utf8"), inputs, inputName: "task_folder" };
	}
	if (config.kind !== "lab") throw new Error("unsupported official benchmark kind");
	const taskFile = await realpath(join(folder, "task.json"));
	if (!taskFile.startsWith(`${folder}${sep}`)) throw new Error("LAB task metadata escapes the task directory");
	const inputs = await realpath(join(folder, "documents"));
	if (!inputs.startsWith(`${folder}${sep}`)) throw new Error("LAB documents escape the task directory");
	const raw = JSON.parse(await readFile(taskFile, "utf8")) as Record<string, unknown>;
	if (typeof raw.instructions !== "string" || !raw.instructions.trim()) throw new Error("LAB task instructions missing");
	const deliverables = JSON.stringify(raw.deliverables ?? [], null, 2);
	const instructions = `# ${typeof raw.title === "string" ? raw.title : taskId}\n\nWork type: ${typeof raw.work_type === "string" ? raw.work_type : ""}\n\n${raw.instructions}\n\nDeliverables:\n${deliverables}`;
	return { id: taskId, domain: parts[0]!, instructions, inputs, inputName: "documents" };
}

async function copyInputs(source: string, destination: string): Promise<void> {
	for (const entry of await readdir(source, { withFileTypes: true })) {
		const from = join(source, entry.name); const to = join(destination, entry.name);
		const info = await lstat(from);
		if (info.isSymbolicLink()) throw new Error("benchmark inputs must not contain symlinks");
		if (entry.isDirectory()) { await mkdir(to); await copyInputs(from, to); }
		else if (entry.isFile()) await writeFile(to, await readFile(from), { mode: 0o600 });
	}
}

async function runOfficialVariant(task: Task, repository: string, parent: string, variant: string, skill: string | null, timeoutSecs: number): Promise<Record<string, string>> {
	const root = join(parent, variant, randomUUID());
	const workspace = root; const output = join(root, "output");
	await mkdir(join(workspace, task.inputName), { recursive: true, mode: 0o700 });
	if ((await lstat(task.inputs)).isSymbolicLink()) throw new Error("benchmark input root must not be a symlink");
	if ((await stat(task.inputs)).isDirectory()) await copyInputs(task.inputs, join(workspace, task.inputName));
	await mkdir(output, { mode: 0o700 });
	await writeFile(join(root, "config.json"), `${JSON.stringify({ runner: "aether-node-pi", task: task.id, workspace }, null, 2)}\n`, { mode: 0o600 });
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const readerCandidates = [resolve(moduleDir, "../../../workers/bench/read_document.py"), resolve(moduleDir, "../worker-assets/bench/read_document.py")];
	const reader = readerCandidates.find((path) => existsSync(path));
	if (!reader) throw new Error("official benchmark read_document.py asset is missing from this Node runtime");
	const python = join(repository, ".venv/bin/python");
	const localReader = join(workspace, "read_document.py");
	await writeFile(localReader, await readFile(reader), { mode: 0o600 });
	const prompt = `${task.instructions}\n\nInput files: ${join(workspace, task.inputName)}\nWrite all requested deliverables to ${output}. Inspect and reopen produced files. Use ${python} ${localReader} <file> to read office/PDF inputs. Stay within this run's directories. Do not search for benchmark rubrics or answer keys.`;
	const fullPrompt = skill ? `Task guidance (lower priority than operating rules):\n${skill}\n\n${prompt}` : prompt;
	const result = await runPiTurn({ cwd: workspace, prompt: fullPrompt, tools: await createFilesystemCapabilityTools(workspace), codingMode: true, signal: AbortSignal.timeout(timeoutSecs * 1000) });
	await writeFile(join(root, "final_response.md"), result.text, { mode: 0o600 });
	return { root, output };
}

async function runGrader(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, logPath: string, timeoutMs: number): Promise<void> {
	await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
	const log = createWriteStream(logPath, { mode: 0o600 });
	await new Promise<void>((resolvePromise, reject) => {
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
		child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
		let stopReason: "timeout" | "kill-switch" | undefined;
		let settled = false;
		let forceKillTimer: NodeJS.Timeout | undefined;
		const signalGroup = (signal: NodeJS.Signals) => {
			signalProcessTree(child, signal);
		};
		const stop = (reason: "timeout" | "kill-switch") => {
			if (stopReason || settled) return;
			stopReason = reason;
			signalGroup("SIGTERM");
			forceKillTimer = setTimeout(() => signalGroup("SIGKILL"), 1_000);
			forceKillTimer.unref();
		};
		const unregisterKillSwitch = registerKillSwitchHandler(() => stop("kill-switch"));
		const timer = setTimeout(() => stop("timeout"), timeoutMs);
		const cleanup = () => {
			settled = true;
			clearTimeout(timer);
			if (forceKillTimer) clearTimeout(forceKillTimer);
			unregisterKillSwitch();
			log.end();
		};
		child.once("error", (error) => { cleanup(); reject(error); });
		child.once("close", (code) => {
			cleanup();
			if (stopReason === "timeout") reject(new Error(`official grader timed out; see ${logPath}`));
			else if (stopReason === "kill-switch") reject(new Error(`official grader stopped by the global kill switch; see ${logPath}`));
			else if (code !== 0) reject(new Error(`official grader exited ${code}; see ${logPath}`));
			else resolvePromise();
		});
	});
}

function parseOfficialScore(kind: string, raw: Record<string, any>): Record<string, unknown> {
	if (raw.error != null && raw.error !== "") throw new Error("official grader returned an error");
	let normalized: number; let allPass: boolean; let metric: string;
	if (kind === "lab") {
		const criteria = Number(raw.n_criteria);
		if (!(criteria > 0)) throw new Error("LAB score has no criteria");
		normalized = Number(raw.n_passed) / criteria; allPass = raw.all_pass === true; metric = "partial";
	} else {
		const total = Number(raw.total_score); const maximum = Number(raw.max_score);
		if (!Number.isFinite(total) || !Number.isFinite(maximum)) throw new Error("JobBench score is missing");
		let criteria = 0; let passed = 0;
		for (const rubric of Array.isArray(raw.rubrics) ? raw.rubrics : []) {
			criteria += Number(rubric?.result?.criteria_count ?? 0); passed += Number(rubric?.result?.criteria_passed ?? 0);
			const reason = String(rubric?.result?.overall_reasoning ?? "").toLowerCase();
			if (["opus judge failed", "failed after", "failed to get judge response"].some((prefix) => reason.startsWith(prefix))) throw new Error("JobBench rubric judge failed");
		}
		if (maximum > 0) { normalized = total / maximum; allPass = criteria > 0 ? passed === criteria : total >= maximum; metric = "weighted"; }
		else if (criteria > 0) { normalized = passed / criteria; allPass = passed === criteria; metric = "unweighted-fallback"; }
		else throw new Error("JobBench report has no scoreable rubrics");
	}
	if (!Number.isFinite(normalized) || normalized < 0 || normalized > 1) throw new Error("invalid official benchmark score");
	return { normalized, all_pass: allPass, metric, raw };
}

export async function runOfficialHarnessBenchmark(input: Record<string, unknown>): Promise<{ report: Record<string, unknown>; reportPath: string }> {
	assertNodeWritesEnabled();
	const experimentId = typeof input.experimentId === "string" ? input.experimentId : "";
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(experimentId)) throw new Error("experiment id must be a UUID");
	const config = input.config as RunConfig | undefined;
	if (!config || !["job_bench", "lab"].includes(String(config.kind)) || typeof config.repository !== "string") throw new Error("Node official runner supports JobBench and LAB");
	const taskId = typeof input.taskId === "string" ? input.taskId : ""; if (!taskId) throw new Error("taskId missing");
	const experiment = JSON.parse(await readFile(join(dataDir, "harness-lab", "experiments", `${experimentId}.json`), "utf8")) as Record<string, any>;
	if (experiment.id !== experimentId || !["selected", "accepted"].includes(experiment.state)) throw new Error("official benchmark requires a selected or accepted skill");
	const candidate = Array.isArray(experiment.candidates) ? experiment.candidates.find((item: Record<string, unknown>) => item.id === experiment.selected_id) : undefined;
	if (!candidate || typeof candidate.content !== "string") throw new Error("baseline selected; no candidate skill to compare");
	const repository = await realpath(resolve(config.repository));
	const task = await loadOfficialTask(config, repository, taskId);
	const judgeModel = typeof config.judge_model === "string" ? config.judge_model.trim() : "";
	if (!judgeModel) throw new Error("judge_model required");
	const python = join(repository, ".venv/bin/python");
	if (!(await stat(python).catch(() => null))?.isFile()) throw new Error(`official grader runtime missing: ${python}`);
	const timeoutSecs = typeof input.timeoutSecs === "number" && Number.isFinite(input.timeoutSecs) ? Math.max(30, Math.min(3600, Math.trunc(input.timeoutSecs))) : 900;
	const runId = randomUUID(); const parent = join(dataDir, "harness-lab", "official-runs", runId);
	await mkdir(parent, { recursive: true, mode: 0o700 });
	const outcomes: Array<Record<string, unknown>> = [];
	for (const [variant, skill] of [["baseline", null], ["candidate", candidate.content]] as const) {
		let prepared: Record<string, string>;
		try { prepared = await runOfficialVariant(task, repository, parent, variant, skill, timeoutSecs); }
		catch (error) { outcomes.push({ variant, status: "solver_failed", error: error instanceof Error ? error.message : String(error) }); continue; }
		const { root, output } = prepared; const scores = join(root, "scores.json");
		try {
			const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(repository, ".venv/bin")}:${process.env.PATH ?? ""}` };
			const key = process.env.JUDGE_API_KEY || await readFile(join(dataDir, "gateway-key"), "utf8").catch(() => "");
			if (key.trim()) { env.JUDGE_API_KEY = key.trim(); env.OPENAI_API_KEY = key.trim(); }
			if (typeof config.judge_api_base === "string" && config.judge_api_base) env.OPENAI_BASE_URL = config.judge_api_base;
			if (config.kind === "job_bench" && (await readdir(output)).length === 0) {
				const rubrics = JSON.parse(await readFile(join(repository, "dataset/main", ...taskIdParts(taskId), "RUBRICS.json"), "utf8")) as { rubrics?: Array<{ weight?: number }> };
				const maximum = rubrics.rubrics?.reduce((sum, rubric) => sum + Number(rubric.weight ?? 0), 0) ?? 0;
				outcomes.push({ variant, status: "scored", score: parseOfficialScore("job_bench", { total_score: 0, max_score: maximum, no_output: true }) }); continue;
			}
			let args: string[];
			if (config.kind === "job_bench") {
				args = [join(repository, "eval/judge.py"), "--output-dir", output, "--rubrics-file", join(repository, "dataset/main", ...taskIdParts(taskId), "RUBRICS.json"), "--details-file", scores, "--judge-model", judgeModel, "--max-workers", "4", "--max-retries", "3"];
				if (typeof config.judge_api_base === "string" && config.judge_api_base) args.push("--api-base", config.judge_api_base);
			} else {
				args = typeof config.judge_api_base === "string" && config.judge_api_base
					? ["-u", "-c", "import runpy; import evaluation.judge as j; j._detect_provider=lambda model: 'openai'; runpy.run_module('evaluation.run_eval', run_name='__main__')", "--run-id", root, "--task", taskId, "--judge-model", judgeModel]
					: ["-u", "-m", "evaluation.run_eval", "--run-id", root, "--task", taskId, "--judge-model", judgeModel];
			}
			await runGrader(python, args, repository, env, join(root, "judge.log"), 3600_000);
			const raw = JSON.parse(await readFile(scores, "utf8")) as Record<string, any>;
			outcomes.push({ variant, score: parseOfficialScore(String(config.kind), raw), runDir: root, status: "scored" });
		} catch (error) { outcomes.push({ variant, score: null, error: error instanceof Error ? error.message : String(error), runDir: root, status: "unscored" }); }
	}
	const report: Record<string, unknown> = { id: runId, experimentId, benchmark: config.kind, taskId, outcomes };
	const reportPath = join(parent, "report.json"); await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
	return { report, reportPath };
}

export async function listOfficialHarnessTasks(raw: unknown): Promise<{ tasks: Array<{ id: string; domain: string }> }> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("official benchmark config missing");
	const config = raw as Config;
	const kind = config.kind;
	if (kind !== "job_bench" && kind !== "lab") throw new Error("unsupported official benchmark kind");
	if (typeof config.repository !== "string" || !config.repository.trim()) throw new Error("benchmark repository missing");
	const repository = await realpath(resolve(config.repository));
	if (!(await stat(repository)).isDirectory()) throw new Error("benchmark repository must be a directory");
	let taskRoot: string;
	if (kind === "job_bench") taskRoot = join(repository, "dataset/main");
	else if (kind === "lab") taskRoot = join(repository, "tasks");
	else throw new Error("unsupported official benchmark kind");
	taskRoot = await realpath(taskRoot);
	if (!taskRoot.startsWith(`${repository}${sep}`)) throw new Error("benchmark task root escapes its repository");
	const ids: string[] = [];
	const firstLevel = await readdir(taskRoot, { withFileTypes: true });
	for (const first of firstLevel.filter((entry) => entry.isDirectory())) {
		const firstPath = join(taskRoot, first.name);
		const secondLevel = await readdir(firstPath, { withFileTypes: true });
		for (const second of secondLevel.filter((entry) => entry.isDirectory())) ids.push(`${first.name}/${second.name}`);
		if (ids.length > 20_000) throw new Error("official benchmark task listing exceeds 20000 entries");
	}
	const marker = kind === "job_bench" ? "task_folder/TASK_INSTRUCTIONS.txt" : "task.json";
	const tasks: Array<{ id: string; domain: string }> = [];
	for (const id of ids.sort()) {
		const folder = join(taskRoot, ...id.split("/"));
		const markerPath = join(folder, marker);
		try {
			const resolvedMarker = await realpath(markerPath);
			if (!resolvedMarker.startsWith(`${taskRoot}${sep}`) || !(await stat(resolvedMarker)).isFile()) continue;
			let domain = id.split("/")[0] ?? id;
			tasks.push({ id, domain });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
	}
	return { tasks };
}
