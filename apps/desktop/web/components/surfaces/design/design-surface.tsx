/*
 * Notchset harness — a dev-only gallery of the Beautiful UI components installed
 * under components/ui/notchset. Open http://127.0.0.1:5180/design.html.
 *
 * This file is not part of the app bundle: design.html is only an extra Vite
 * dev entry, and the production build only uses index.html.
 */

import { useState, type ReactNode } from "react";
import { Accordion } from "@/components/ui/notchset/accordion";
import { Alert, AlertAction, AlertDescription, AlertKicker, AlertTitle } from "@/components/ui/notchset/alert";
import { AnimatedCounter } from "@/components/ui/notchset/animated-counter";
import { Avatar, AvatarGroup, AvatarGroupCount } from "@/components/ui/notchset/avatar";
import { Badge } from "@/components/ui/notchset/badge";
import { BarChart } from "@/components/ui/notchset/bar-chart";
import { Button } from "@/components/ui/notchset/button";
import { CodeBlock } from "@/components/ui/notchset/code-block";
import { Combobox } from "@/components/ui/notchset/combobox";
import { CopyButton } from "@/components/ui/notchset/copy-button";
import {
	Dialog,
	DialogConfirm,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogKicker,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/notchset/dialog";
import { DonutChart } from "@/components/ui/notchset/donut-chart";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/notchset/dropdown-menu";
import { EmptyState } from "@/components/ui/notchset/empty-state";
import { ExpandableCard } from "@/components/ui/notchset/expandable-card";
import { Input, InputField } from "@/components/ui/notchset/input";
import { MetricCard } from "@/components/ui/notchset/metric-card";
import { Progress } from "@/components/ui/notchset/progress";
import { SegmentedControl } from "@/components/ui/notchset/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/notchset/select";
import { SkeletonRoot, SkeletonSlot } from "@/components/ui/notchset/skeleton";
import { Sparkline } from "@/components/ui/notchset/sparkline";
import { Stepper } from "@/components/ui/notchset/stepper";
import { TextShimmer } from "@/components/ui/notchset/text-shimmer";
import { TextReveal } from "@/components/ui/notchset/text-reveal";
import { Textarea } from "@/components/ui/notchset/textarea";
import { ThemeSwitch } from "@/components/ui/notchset/theme-switch";
import { Toaster, toast } from "@/components/ui/notchset/toast";
import { Toggle } from "@/components/ui/notchset/toggle";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/notchset/tooltip";
import { UsageMeter } from "@/components/ui/notchset/usage-meter";

const series = [12, 18, 14, 22, 19, 26, 24, 31, 29, 36, 33, 41];

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
	return (
		<section className="border-t border-border pt-6">
			<div className="mb-5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<h2 className="font-mono text-[12px] font-medium tracking-[0.14em] uppercase">{title}</h2>
				{note && <p className="font-mono text-[10px] tracking-[0.06em] text-muted-foreground">{note}</p>}
			</div>
			<div className="flex flex-wrap items-start gap-x-5 gap-y-5">{children}</div>
		</section>
	);
}

export function DesignSurface() {
	const [theme, setTheme] = useState<"light" | "dark">(() =>
		document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light",
	);
	const [mode, setMode] = useState("focus");
	const [model, setModel] = useState("flash");
	const [combo, setCombo] = useState<string | null>("maya");
	const [latched, setLatched] = useState(false);
	const [loading, setLoading] = useState(true);

	const applyTheme = (next: "light" | "dark") => {
		setTheme(next);
		const root = document.documentElement;
		root.setAttribute("data-theme", next);
		root.classList.toggle("dark", next === "dark");
		root.classList.toggle("light", next !== "dark");
	};

	return (
		<div data-notchset className="min-h-screen w-full bg-background px-8 py-10 font-sans text-foreground">
			<header className="mb-10 flex flex-wrap items-end justify-between gap-6">
				<div>
					<p className="font-mono text-[10px] tracking-[0.16em] text-muted-foreground uppercase">BEAUTIFUL UI · NOTCHSET · FREE SET</p>
					<h1 className="mt-2 text-[34px] leading-none font-extrabold tracking-tight uppercase">AetherOS design harness</h1>
					<p className="mt-3 max-w-[620px] text-[13px] leading-relaxed text-muted-foreground">
						这些是从 beautiful-ui.dev 免费注册表装进来的原语，源码在 components/ui/notchset。此页只在 vite dev
						下存在（/design.html），不会进生产包。
					</p>
				</div>
				<div className="flex items-center gap-4">
					<Badge tone="tag">{theme.toUpperCase()}</Badge>
					<ThemeSwitch theme={theme} onThemeChange={(next) => applyTheme(next)} />
				</div>
			</header>

			<div className="flex flex-col gap-8">
				<Section title="Actions" note="BUTTON · VARIANTS AND STATES">
					<div className="flex flex-wrap items-center gap-2">
						<Button>RUN TASK</Button>
						<Button variant="outline">OUTLINE</Button>
						<Button variant="secondary">SECONDARY</Button>
						<Button variant="signal">SIGNAL</Button>
						<Button variant="destructive">DELETE</Button>
						<Button variant="ghost">GHOST</Button>
						<Button variant="link">LINK</Button>
						<Button loading loadingLabel="WORKING">RUN</Button>
						<Button success successLabel="DONE">RUN</Button>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<Button size="xs">XS</Button>
						<Button size="sm">SM</Button>
						<Button size="lg">LG</Button>
						<Button size="icon" aria-label="ADD">+</Button>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<Badge>READY</Badge>
						<Badge variant="outline">OUTLINE</Badge>
						<Badge variant="secondary">SECONDARY</Badge>
						<Badge variant="destructive">FAILED</Badge>
						<Badge tone="running">RUNNING</Badge>
						<Badge tone="review">REVIEW</Badge>
						<Badge tone="attention">ATTENTION</Badge>
						<Badge tone="tag">TAG</Badge>
						<Badge tone="count" count={7}>ITEMS</Badge>
					</div>
					<div className="flex items-center gap-3">
						<Avatar name="Maya Kerr" size="l" presence="on" />
						<Avatar name="Kumo Creamery" size="m" kind="agent" />
						<AvatarGroup>
							<Avatar name="Maya Kerr" presence="on" />
							<Avatar name="Ren Ito" presence="away" />
							<Avatar name="Ada Chen" presence="off" />
							<AvatarGroupCount>+3</AvatarGroupCount>
						</AvatarGroup>
					</div>
					<CopyButton value="yarn --cwd apps/node-daemon start" />
				</Section>

				<Section title="Inputs" note="INPUT · TEXTAREA · SELECT · COMBOBOX · SEGMENTED · TOGGLE">
					<div className="flex w-[300px] flex-col gap-4">
						<InputField label="WORKSPACE" defaultValue="/Users/huaan/aether-next" helper="A local directory the agent can read." />
						<InputField label="TASK BUDGET" inputMode="numeric" defaultValue="24" helper="Tool calls per turn." />
						<Input placeholder="A plain shadcn-style input" />
						<Textarea rows={3} placeholder="今天想推进什么？" />
					</div>
					<div className="flex w-[260px] flex-col gap-4">
						<Select items={{ flash: "Atlas 3 Flash", pro: "Atlas 3 Pro", local: "Local · Ollama" }} value={model} onValueChange={setModel}>
							<SelectTrigger>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="flash">Atlas 3 Flash</SelectItem>
								<SelectItem value="pro">Atlas 3 Pro</SelectItem>
								<SelectItem value="local">Local · Ollama</SelectItem>
							</SelectContent>
						</Select>
						<SegmentedControl
							aria-label="Mode"
							options={[
								{ value: "ask", label: "ASK" },
								{ value: "focus", label: "FOCUS" },
								{ value: "auto", label: "AUTO" },
							]}
							value={mode}
							onValueChange={setMode}
							fill
						/>
						<div className="flex items-center gap-4">
							<Toggle variant="latch" pressed={latched} onPressedChange={setLatched} description="LOGS">
								TRACE
							</Toggle>
							<Toggle aria-label="Bold">B</Toggle>
						</div>
					</div>
					<div className="w-[300px]">
						<Combobox
							label="ASSIGNEE"
							items={[
								{ value: "maya", label: "Maya Kerr", initials: "MK", meta: "PLANNER", presence: "online", load: 3 },
								{ value: "ren", label: "Ren Ito", initials: "RI", meta: "REVIEWER", presence: "away", load: 5 },
								{ value: "ada", label: "Ada Chen", initials: "AC", meta: "OPS", presence: "offline", load: 0 },
							]}
							value={combo}
							onValueChange={setCombo}
							help={(item) => (item ? { text: `${item.meta} · ${item.presence}` } : { text: "No one assigned", tone: "muted" })}
						/>
					</div>
				</Section>

				<Section title="Feedback" note="ALERT · PROGRESS · STEPPER · SKELETON · TOAST">
					<div className="flex w-[520px] flex-col gap-4">
						<Alert tone="warn">
							<AlertKicker>COST ALERT · PLANNER</AlertKicker>
							<AlertTitle>Today's budget is 82% spent.</AlertTitle>
							<AlertDescription>Runs continue until the limit, then park as follow-ups.</AlertDescription>
							<AlertAction>RAISE LIMIT</AlertAction>
						</Alert>
						<Alert tone="ok">
							<AlertKicker>SYNC</AlertKicker>
							<AlertTitle>Journal replayed to the latest turn.</AlertTitle>
							<AlertDescription>Context is authoritative again after the restart.</AlertDescription>
						</Alert>
					</div>
					<div className="flex w-[360px] flex-col gap-6">
						<Progress
							value={62}
							label="TOOL BUDGET"
							status="12 OF 20 CALLS"
							stages={[
								{ label: "READ", at: 33 },
								{ label: "EDIT", at: 66 },
								{ label: "TEST", at: 100 },
							]}
						/>
						<Progress value={null} label="WAITING FOR DAEMON" />
						<Stepper
							value={1}
							steps={[
								{ label: "PLAN", description: "Scope the turn" },
								{ label: "EDIT", description: "Write the patch" },
								{ label: "TEST", description: "Prove it" },
							]}
						/>
						<SkeletonRoot loading={loading}>
							<div className="flex flex-col gap-3">
								<SkeletonSlot height={22} bar={8}>
									<span className="text-[14px]">Journal entry written</span>
								</SkeletonSlot>
								<SkeletonSlot height={22} bar={5}>
									<span className="text-[14px] text-muted-foreground">Two files changed</span>
								</SkeletonSlot>
							</div>
						</SkeletonRoot>
						<Button variant="outline" onClick={() => setLoading((v) => !v)}>
							{loading ? "SHOW CONTENT" : "SHOW SKELETON"}
						</Button>
						<Button
							variant="outline"
							onClick={() =>
								toast("Run parked", {
									meta: "QUEUED #2 · TURN 41",
									action: { label: "UNDO", onClick: () => toast("Run resumed") },
								})
							}
						>
							PUSH TOAST
						</Button>
					</div>
					<div className="w-[360px]">
						<UsageMeter
							label="TODAY"
							limit={15}
							unit="M"
							noun="TOKENS"
							projection={13.4}
							segments={[
								{ label: "PLANNER", value: 4.1, tone: "ink" },
								{ label: "CODER", value: 3.6, tone: "muted" },
								{ label: "REVIEW", value: 1.2, tone: "edge" },
							]}
						/>
					</div>
				</Section>

				<Section title="Data" note="METRIC · SPARKLINE · BAR · DONUT · COUNTER">
					<MetricCard label="TURNS TODAY" value={128} delta={12.4} sub="VS YESTERDAY" series={series} />
					<MetricCard label="FAILED RUNS" value={3} delta={-25} sub="LAST 24 HOURS" series={[6, 5, 6, 4, 3, 4, 3]} />
					<div className="w-[320px] border border-solid border-border p-4">
						<div className="mb-3 font-mono text-[10px] tracking-[0.12em] text-muted-foreground">TOKENS PER TURN</div>
						<Sparkline values={series} />
					</div>
					<div className="w-[440px] border border-solid border-border p-4">
						<BarChart
							yMax={40}
							unit="RUNS"
							data={[
								{ label: "MON", value: 22 },
								{ label: "TUE", value: 31 },
								{ label: "WED", value: 18 },
								{ label: "THU", value: 36, outline: true },
								{ label: "FRI", value: 27 },
							]}
						/>
					</div>
					<div className="w-[300px] border border-solid border-border p-4">
						<DonutChart
							label="RUNS"
							caption="TOTAL"
							data={[
								{ label: "NATIVE", value: 62 },
								{ label: "PI", value: 28 },
								{ label: "PI", value: 10 },
							]}
						/>
					</div>
					<AnimatedCounter value={18432} last={342} />
				</Section>

				<Section title="Content" note="CODE · EXPANDABLE · ACCORDION · EMPTY · SHIMMER · REVEAL">
					<div className="w-[520px]">
						<CodeBlock
							defaultLang="sh"
							files={[
								{
									lang: "sh",
									label: "Shell",
									filename: "verify.sh",
										code: "yarn typecheck\nyarn build\nyarn test",
								},
								{
									lang: "ts",
									label: "TS",
									filename: "turn.ts",
									code: 'export async function runTurn(id: string) {\n  const turn = await journal.replay(id);\n  return engine.run(turn);\n}',
								},
							]}
						/>
					</div>
					<div className="w-[420px]">
						<ExpandableCard
							kicker="TURN 41"
							title="Thinking"
							defaultOpen
							steps={[
								{ label: "Read the journal", meta: "12 ms", done: true },
								{ label: "Locate the daemon hand-off", meta: "40 ms", done: true },
								{ label: "Draft the patch", meta: "RUNNING" },
							]}
						/>
					</div>
					<div className="w-[420px]">
						<Accordion
							items={[
								{ id: "a", title: "What is a turn?", content: "One user instruction and everything the agent does for it." },
								{ id: "b", title: "Where does context come from?", content: "The journal, replayed in full; backend storage is a disposable cache." },
							]}
						/>
					</div>
					<div className="w-[420px] border border-dashed border-border p-6">
						<EmptyState
							title="NO RUNS YET"
							actions={
								<Button size="sm" variant="outline">
									NEW TASK
								</Button>
							}
						>
							Start a turn and its tool calls, progress and diffs appear here.
						</EmptyState>
					</div>
					<div className="flex flex-col gap-3">
						<TextShimmer className="text-[15px]">Thinking through the daemon hand-off…</TextShimmer>
						<TextReveal as="p" mode="trace" lines={[["AGENT", "OS"], ["PAPER", "AND", "INK"]]} className="max-w-[420px]" />
					</div>
				</Section>

				<Section title="Overlays" note="DIALOG · DROPDOWN · TOOLTIP">
					<Dialog>
						<DialogTrigger asChild>
							<Button variant="outline">OPEN DIALOG</Button>
						</DialogTrigger>
						<DialogContent>
							<DialogHeader>
								<DialogKicker>DESTRUCTIVE · RUN 41</DialogKicker>
								<DialogTitle>Stop the running turn?</DialogTitle>
								<DialogDescription>The tool call in flight is interrupted; the journal keeps everything written so far.</DialogDescription>
							</DialogHeader>
							<DialogConfirm variant="destructive" onConfirm={() => toast("Run stopped", { tone: "warn" })}>
								STOP RUN
							</DialogConfirm>
						</DialogContent>
					</Dialog>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button variant="outline">MODEL</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent>
							<DropdownMenuLabel>BACKEND</DropdownMenuLabel>
							<DropdownMenuItem onSelect={() => toast("Native selected")}>Native</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem variant="destructive" onSelect={() => toast("Cleared", { tone: "warn" })}>
								Clear selection
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
					<TooltipProvider>
						<Tooltip>
							<TooltipTrigger asChild>
								<Button variant="ghost">HOVER ME</Button>
							</TooltipTrigger>
							<TooltipContent>The journal is the only source of truth.</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				</Section>
			</div>

			<Toaster />
		</div>
	);
}
