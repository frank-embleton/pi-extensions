import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DefaultResourceLoader,
	SessionManager,
	createAgentSession,
	getAgentDir,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Type, type Static } from "typebox";

const workerModelGuidance = "Workers may use any registered model; the following are recommendations, not an allowlist. Unless another provider is explicitly specified, use openai-codex for GPT models and doppelclaude for Claude models, not openai or anthropic. Always pass the full provider/model-id when choosing a model. Use openai-codex/gpt-6.2-sol for implementation by default; doppelclaude/claude-opus-5-5 for long-running implementation or an alternative approach; openai-codex/gpt-6.3-astra for difficult correctness, bugs, and reverse engineering; doppelclaude/claude-fable-5-2 for design and simplification; and openai-codex/gpt-6.1-terra for visual reasoning, browser interaction, and UI verification. Start at medium thinking for implementation and visual work, low for straightforward exploration, and high for difficult reasoning. When uncertain, inherit the parent model; briefly explain deliberate model changes.";

const thinkingLevelSchema = StringEnum(["off", "low", "medium", "high"] as const, {
	description:
		'Optional thinking level for the worker. Use "off" for no thinking. Defaults to the parent thread\'s current thinking level.',
});

const spawnWorkerSchema = Type.Object({
	task: Type.String({ description: "The task for the worker agent to perform." }),
	context: Type.Optional(
		Type.String({
			description:
				"Optional design/background context from the main thread. Include enough intent for the worker to avoid architecture drift.",
		}),
	),
	name: Type.Optional(Type.String({ description: "Optional human-readable worker name." })),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Optional built-in tool names to enable for the worker. Defaults to read/write/edit/bash/grep/find/ls.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				`Optional model as "provider/model-id". Defaults to the parent model. ${workerModelGuidance}`,
		}),
	),
	thinkingLevel: Type.Optional(thinkingLevelSchema),
});

type SpawnWorkerInput = Static<typeof spawnWorkerSchema>;

const sendToWorkerSchema = Type.Object({
	worker_id: Type.String({ description: "Worker id returned by spawn_worker." }),
	message: Type.String({ description: "Message/instructions to send to the worker." }),
});

function formatModel(model: { provider: string; id: string } | undefined): string | undefined {
	return model ? `${model.provider}/${model.id}` : undefined;
}

type WorkerStatus = "starting" | "running" | "thinking" | "tool" | "done" | "error" | "aborted" | "stalled" | "disposed";

type WorkerLogEntry = {
	time: number;
	event: string;
	text: string;
};

type WorkerRecord = {
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	status: WorkerStatus;
	lastEvent?: string;
	lastMessage?: string;
	currentTool?: string;
	error?: string;
	completionReported: boolean;
	log: WorkerLogEntry[];
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	costSnapshot?: { entryCount: number; cost: number };
	unsubscribe: () => void;
	dispose: () => void;
};

const workerStatusSchema = Type.Object({
	worker_id: Type.Optional(Type.String({ description: "Optional worker id. If omitted, all workers are listed." })),
});

const peekWorkerSchema = Type.Object({
	worker_id: Type.String({ description: "Worker id returned by spawn_worker." }),
	limit: Type.Optional(Type.Number({ description: "Maximum number of recent log entries to return. Defaults to 50." })),
});

const abortWorkerSchema = Type.Object({
	worker_id: Type.String({ description: "Worker id returned by spawn_worker." }),
});

const oracleModes = {
	design: {
		model: "doppelclaude/claude-fable-5-2",
		instructions: [
			"Act as an independent second opinion focused on design and simplification.",
			"Seek the simplest sufficient design, clearer interfaces, less state and code, and concrete reductions in complexity while preserving required behavior.",
			"Challenge unnecessary abstractions, defensive fallbacks, and compatibility shims. We own the whole system and deployment, so prefer coordinated changes and do not preserve backward compatibility unless the task explicitly requires it.",
			"Be concise, identify uncertainties, and give actionable recommendations.",
		].join("\n\n"),
	},
	correctness: {
		model: "openai-codex/gpt-6.3-astra",
		instructions: [
			"Act as an independent second opinion focused on correctness, bugs, and reverse engineering.",
			"Trace actual behavior and test assumptions. Investigate edge cases, concurrency, and failure modes; reconstruct undocumented behavior from evidence when needed.",
			"Cite code paths and evidence, distinguish confirmed defects from hypotheses, and suggest concrete reproductions or tests. Do not report speculative issues as confirmed bugs.",
			"Be concise, identify uncertainties, and give actionable recommendations.",
		].join("\n\n"),
	},
} as const;

const spawnOracleSchema = Type.Object({
	mode: StringEnum(["design", "correctness"] as const, {
		description: "Oracle mode: design uses Fable 5.2 for simplification and design; correctness uses Astra 6.3 for correctness, bugs, and reverse engineering.",
	}),
	task: Type.String({ description: "The question or review task for the Oracle." }),
	context: Type.Optional(Type.String({ description: "Self-contained review context: worktree path, base/head refs or exact diff, constraints, and observed failures." })),
	instructions: Type.Optional(
		Type.String({
			description:
				"Replaces the mode's review guidance, not its reference-only role or evidence requirements.",
		}),
	),
	name: Type.Optional(Type.String({ description: "Optional human-readable Oracle worker name." })),
});

export default function subagents(pi: ExtensionAPI) {
	const workers = new Map<string, WorkerRecord>();
	let nextWorkerNumber = 1;
	let uiContext: ExtensionContext | undefined;
	let requestFooterRender: (() => void) | undefined;

	let staleTimer: ReturnType<typeof setInterval> | undefined;
	let rexWorking = false;
	const activeStatuses = new Set<WorkerStatus>(["starting", "running", "thinking", "tool"]);

	function activeWorkerText() {
		const count = [...workers.values()].filter((worker) => activeStatuses.has(worker.status)).length;
		if (count === 0) return "";
		return `⚙ ${count === 1 ? "1 worker running" : `${count} workers running`}`;
	}

	function workerCost(worker: WorkerRecord) {
		const entryCount = worker.session.sessionManager.getEntryCount();
		if (worker.costSnapshot?.entryCount !== entryCount) {
			worker.costSnapshot = { entryCount, cost: worker.session.getSessionStats().cost };
		}
		return worker.costSnapshot.cost;
	}

	function formatTokens(count: number) {
		if (count < 1000) return `${count}`;
		if (count < 1_000_000) return `${count < 10_000 ? (count / 1000).toFixed(1) : Math.round(count / 1000)}k`;
		return `${count < 10_000_000 ? (count / 1_000_000).toFixed(1) : Math.round(count / 1_000_000)}M`;
	}

	function formatCwd(cwd: string) {
		const home = process.env.HOME || process.env.USERPROFILE;
		if (!home) return cwd;
		const relativeToHome = relative(resolve(home), resolve(cwd));
		const insideHome =
			relativeToHome === "" ||
			(relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
		return insideHome ? (relativeToHome ? `~${sep}${relativeToHome}` : "~") : cwd;
	}

	function updateWorkerActivity() {
		requestFooterRender?.();
		if (uiContext?.mode !== "tui" || !process.env.REX_SESSION || !process.stdout.isTTY) return;

		// Stalled workers have not been stopped. Keep them visible in Rex until they settle.
		const working = [...workers.values()].some(({ status }) => activeStatuses.has(status) || status === "stalled");
		if (working === rexWorking) return;
		rexWorking = working;

		// A state-only child record coexists with Pi's own root report.
		process.stdout.write(`\x1b]7501;id=pi-subagents:state=${working ? "working" : "clear"}\x1b\\`);
	}

	function ageText(time: number) {
		const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
		if (seconds < 60) return `${seconds}s ago`;
		const minutes = Math.floor(seconds / 60);
		return `${minutes}m ${seconds % 60}s ago`;
	}

	function pushWorkerLog(worker: WorkerRecord, event: string, text: string, options?: { coalesce?: boolean }) {
		const now = Date.now();
		const previous = worker.log[worker.log.length - 1];
		if (options?.coalesce && previous?.event === event) {
			previous.time = now;
			previous.text += text;
		} else {
			worker.log.push({ time: now, event, text });
		}
		if (worker.log.length > 200) worker.log.splice(0, worker.log.length - 200);
	}

	function formatWorkerLog(entries: WorkerLogEntry[]) {
		return entries.length
			? entries.map((entry) => `[${new Date(entry.time).toLocaleTimeString()}] ${entry.event}: ${entry.text.trim()}`).join("\n")
			: "No log entries.";
	}

	function finalAssistantText(messages: any[]): string | undefined {
		const message = [...messages].reverse().find((candidate) => candidate?.role === "assistant");
		if (!message) return undefined;
		if (typeof message.content === "string") return message.content.trim() || undefined;
		if (!Array.isArray(message.content)) return undefined;
		const text = message.content
			.filter((part: any) => part?.type === "text" && typeof part.text === "string")
			.map((part: any) => part.text)
			.join("\n")
			.trim();
		return text || undefined;
	}

	function markWorker(worker: WorkerRecord, status: WorkerStatus, event: string, text: string) {
		worker.status = status;
		worker.updatedAt = Date.now();
		worker.lastEvent = event;
		worker.lastMessage = text;
		pushWorkerLog(worker, event, text);
		updateWorkerActivity();
	}

	function workerDetails(worker: WorkerRecord) {
		return {
			id: worker.id,
			name: worker.name,
			createdAt: worker.createdAt,
			updatedAt: worker.updatedAt,
			status: worker.status,
			lastEvent: worker.lastEvent,
			lastMessage: worker.lastMessage,
			currentTool: worker.currentTool,
			error: worker.error,
			logLength: worker.log.length,
		};
	}

	function workerSummary(worker: WorkerRecord) {
		return [
			`- ${worker.id} (${worker.name})`,
			`  status: ${worker.status}${worker.currentTool ? ` (${worker.currentTool})` : ""}`,
			`  updated: ${ageText(worker.updatedAt)}`,
			worker.lastEvent ? `  last event: ${worker.lastEvent}` : undefined,
			worker.lastMessage ? `  last: ${worker.lastMessage}` : undefined,
			worker.error ? `  error: ${worker.error}` : undefined,
		]
			.filter(Boolean)
			.join("\n");
	}

	function workerListText() {
		if (workers.size === 0) return "No workers.";
		return [...workers.values()].map(workerSummary).join("\n");
	}

	function startStaleTimer() {
		if (staleTimer) return;
		staleTimer = setInterval(() => {
			const now = Date.now();
			for (const worker of workers.values()) {
				if (["done", "error", "aborted", "disposed", "stalled"].includes(worker.status)) continue;
				if (now - worker.updatedAt > 120_000) {
					markWorker(
						worker,
						"stalled",
						"stalled",
						"No worker activity for more than 120s. The worker was marked stalled but was not stopped.",
					);
				}
			}
		}, 10_000);
	}

	pi.on("session_start", async (_event, ctx) => {
		uiContext = ctx;
		ctx.ui.setFooter((tui, theme, footerData) => {
			requestFooterRender = () => tui.requestRender();
			const unsubscribe = footerData.onBranchChange(requestFooterRender);
			return {
				dispose() {
					unsubscribe();
					requestFooterRender = undefined;
				},
				invalidate() {},
				render(width: number): string[] {
					let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0;
					for (const entry of ctx.sessionManager.getEntries()) {
						const usage = entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary"
							? entry.usage
							: entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")
								? entry.message.usage
								: undefined;
						if (!usage) continue;
						input += usage.input;
						output += usage.output;
						cacheRead += usage.cacheRead;
						cacheWrite += usage.cacheWrite;
						cost += usage.cost.total;
					}
					let totalCost = cost;
					for (const worker of workers.values()) totalCost += workerCost(worker);

					const branch = footerData.getGitBranch();
					const left = `${formatCwd(ctx.cwd)}${branch ? ` (${branch})` : ""}`;
					const clippedRight = truncateToWidth(activeWorkerText(), width, "...");
					const rightWidth = visibleWidth(clippedRight);
					const gap = rightWidth > 0 && rightWidth < width ? 1 : 0;
					const clippedLeft = truncateToWidth(left, Math.max(0, width - rightWidth - gap), "...");
					const firstPadding = " ".repeat(Math.max(0, width - visibleWidth(clippedLeft) - rightWidth));

					const context = ctx.getContextUsage();
					const stats = [
						input ? `↑${formatTokens(input)}` : undefined,
						output ? `↓${formatTokens(output)}` : undefined,
						cacheRead ? `R${formatTokens(cacheRead)}` : undefined,
						cacheWrite ? `W${formatTokens(cacheWrite)}` : undefined,
						totalCost ? `$${totalCost.toFixed(2)}${workers.size ? " total" : ""}` : undefined,
						context ? `${context.percent === null ? "?" : context.percent.toFixed(1) + "%"}/${formatTokens(context.contextWindow)} (auto)` : undefined,
					]
						.filter(Boolean)
						.join(" ");
					const model = ctx.model?.id ?? "no-model";
					const effort = footerData.getExtensionStatuses().get("persistent-reasoning") ?? ctx.thinkingLevel;
					const fullModelText = ctx.model?.reasoning ? `${model} • ${effort}` : model;
					const modelText = truncateToWidth(fullModelText, width, "");
					const modelWidth = visibleWidth(modelText);
					const secondGap = modelWidth > 0 && modelWidth < width ? 2 : 0;
					const clippedStats = truncateToWidth(stats, Math.max(0, width - modelWidth - secondGap), "...");
					const secondPadding = " ".repeat(Math.max(0, width - visibleWidth(clippedStats) - modelWidth));

					return [
						theme.fg("dim", clippedLeft + firstPadding + clippedRight),
						theme.fg("dim", clippedStats + secondPadding + modelText),
					];
				},
			};
		});
	});

	async function spawnWorker(params: SpawnWorkerInput, signal: AbortSignal | undefined, ctx: ExtensionContext, oracleReview = false) {
		const workerNumber = nextWorkerNumber++;
		const workerId = `worker-${workerNumber}`;
		const workerName = params.name?.trim() || workerId;
		const parentModel = ctx.model;
		const parentThinkingLevel = pi.getThinkingLevel();
		const workerThinkingLevel = (params.thinkingLevel as ThinkingLevel | undefined) ?? parentThinkingLevel;
		let workerModel = parentModel;

		if (params.model) {
			const slashIndex = params.model.indexOf("/");
			if (slashIndex < 1 || slashIndex === params.model.length - 1) {
				throw new Error(`Invalid worker model "${params.model}". Use "provider/model-id".`);
			}
			const provider = params.model.slice(0, slashIndex);
			const modelId = params.model.slice(slashIndex + 1);
			const resolvedModel = ctx.modelRegistry.find(provider, modelId);
			if (!resolvedModel) throw new Error(`Unknown worker model "${params.model}".`);
			workerModel = resolvedModel;
		}

		const resourceLoader = new DefaultResourceLoader({
			cwd: ctx.cwd,
			agentDir: getAgentDir(),
			extensionFactories: [
				(workerPi) => {
					if (oracleReview) {
						workerPi.registerTool({
							name: "oracle_git",
							label: "Oracle Git Inspection",
							description: "Inspect local Git diffs, history, objects, or tracked-file status. No shell or mutating operations. Output: up to 50 KB/2,000 lines; history: 30 entries. Narrow paths or revisions to retrieve truncated evidence.",
							parameters: Type.Object({
								operation: StringEnum(["diff", "log", "show", "status"] as const),
								cwd: Type.String({ description: "Absolute local worktree path." }),
								revision: Type.Optional(Type.String({ description: "Git ref/object/range, e.g. origin/staging...HEAD. Defaults: diff unstaged changes; log/show HEAD. Ignored for status." })),
								paths: Type.Optional(Type.Array(Type.String(), { description: "Optional paths to restrict inspection, relative to the worktree. Ignored for status." })),
							}),
							async execute(_id, input, toolSignal) {
								if (!isAbsolute(input.cwd)) throw new Error("oracle_git requires an absolute worktree path.");
								if (input.revision && (input.revision.startsWith("-") || input.revision.includes(String.fromCharCode(0)))) {
									throw new Error("revision must be a Git ref or range, not an option.");
								}
								const args = ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", input.operation];
								if (input.operation === "status") {
									args.push("--short", "--untracked-files=no");
								} else {
									if (input.operation === "diff" || input.operation === "show") args.push("--no-ext-diff", "--no-textconv", "--submodule=short");
									if (input.operation === "log" || input.operation === "show") args.push("--no-show-signature");
									if (input.operation === "log") args.push("-n", "30", "--oneline");
									if (input.revision) args.push(input.revision);
									args.push("--", ...(input.paths ?? []));
								}
								const result = await workerPi.exec("git", args, { cwd: input.cwd, signal: toolSignal, timeout: 15_000, maxBuffer: 1024 * 1024 });
								const output = truncateHead([result.stdout, result.stderr].filter(Boolean).join("\n"));
								return {
									content: [{ type: "text", text: (output.content || "(no output)") + (output.truncated || result.truncated ? "\n[Output truncated; narrow paths or revision range and inspect the remaining evidence.]" : "") }],
									details: { code: result.code, truncated: output.truncated || result.truncated },
									isError: result.code !== 0,
								};
							},
						});
					}
					workerPi.registerTool({
						name: "message_main_thread",
						label: "Message Main Thread",
						description:
							"Send progress, questions, or requests for evidence to the main agent. Final replies are delivered automatically.",
						promptSnippet: "Message the main thread from a worker agent.",
						promptGuidelines: [
							"Use message_main_thread for progress or guidance during the task; use your final reply to report completion.",
						],
						parameters: Type.Object({
							message: Type.String({
								description: "The message to send to the main thread.",
							}),
							kind: Type.Optional(
								StringEnum(["note", "done", "question"] as const, {
									description: "Optional loose message category.",
								}),
							),
						}),
						async execute(_id, report) {
							const kind = report.kind ? ` (${report.kind})` : "";
							const current = workers.get(workerId);
							if (report.kind === "done" && current) current.completionReported = true;
							pi.sendUserMessage(
								`Message from ${workerId} / ${workerName}${kind}:\n\n${report.message}`,
								{ deliverAs: "steer" },
							);
							return {
								content: [{ type: "text", text: "Sent to the main thread." }],
								details: {},
							};
						},
					});
				},
			],
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: ctx.cwd,
			model: workerModel,
			thinkingLevel: workerThinkingLevel,
			tools: params.tools ?? ["read", "write", "edit", "bash", "grep", "find", "ls", "message_main_thread"],
			resourceLoader,
			sessionManager: SessionManager.create(ctx.cwd),
		});

		const worker: WorkerRecord = {
			id: workerId,
			name: workerName,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			status: "starting",
			lastMessage: "Worker session created.",
			completionReported: false,
			log: [],
			session,
			unsubscribe: () => {},
			dispose: () => {
				worker.unsubscribe();
				worker.status = "disposed";
				session.dispose();
			},
		};

		let finalReply: string | undefined;
		worker.unsubscribe = session.subscribe((event: any) => {
			const current = workers.get(workerId);
			if (!current || current.status === "disposed") return;
			// Pi persists message_end after dispatching it. Request the next render even if
			// the worker was cancelled, since the final response can still include usage.
			if (event.type === "message_end" || event.type === "compaction_end" || event.type === "entry_appended") {
				requestFooterRender?.();
			}
			if (current.status === "aborted") {
				if (event.type === "agent_settled") requestFooterRender?.();
				return;
			}

			switch (event.type) {
				case "agent_start":
					finalReply = undefined;
					current.currentTool = undefined;
					markWorker(current, "running", event.type, "Agent started.");
					break;
				case "turn_start":
					current.currentTool = undefined;
					markWorker(current, "thinking", event.type, `Turn ${event.turnIndex ?? "?"} started.`);
					break;
				case "message_update":
					current.status = "thinking";
					current.updatedAt = Date.now();
					current.lastEvent = event.type;
					if (event.assistantMessageEvent?.type === "text_delta") {
						const delta = event.assistantMessageEvent.delta ?? "";
						if (delta.trim()) pushWorkerLog(current, event.type, delta, { coalesce: true });
					}
					updateWorkerActivity();
					break;
				case "tool_execution_start":
					current.currentTool = event.toolName;
					markWorker(current, "tool", event.type, `Running tool: ${event.toolName}`);
					break;
				case "tool_execution_update":
					current.updatedAt = Date.now();
					current.lastEvent = event.type;
					break;
				case "tool_execution_end":
					current.currentTool = undefined;
					markWorker(
						current,
						"running",
						event.type,
						`${event.toolName} ${event.isError ? "failed" : "finished"}.`,
					);
					break;
				case "agent_end":
					// Pi may still retry or process queued follow-ups after this event.
					finalReply = finalAssistantText(event.messages ?? []) ?? "";
					break;
				case "agent_settled": {
					current.currentTool = undefined;
					if (event.aborted) {
						markWorker(current, "aborted", event.type, "Worker cancelled.");
						break;
					}
					markWorker(current, "done", event.type, "Agent finished.");
					if (!current.completionReported && finalReply !== undefined) {
						current.completionReported = true;
						pi.sendUserMessage(
							`${workerId} / ${workerName} finished${finalReply ? `:\n\n${finalReply}` : " without a final summary."}`,
							{ deliverAs: "steer" },
						);
					}
					break;
				}
				default:
					current.updatedAt = Date.now();
					current.lastEvent = event.type;
			}
		});
		pushWorkerLog(worker, "created", "Worker session created.");
		workers.set(workerId, worker);
		updateWorkerActivity();
		startStaleTimer();

		const kickoff = [
			`You are ${workerId} / ${workerName}, a background worker agent spawned by a main Pi thread.`,
			"Work independently on the focused task below.",
			oracleReview ? "Review and advise only. Never perform implementation." : "Keep changes narrow and avoid speculative abstractions.",
			"Your final reply is delivered to the main thread automatically. If message_main_thread is available, use it to send progress updates or ask for guidance before finishing; you do not need it to report completion.",
			params.context ? `\nContext from main thread:\n${params.context}` : undefined,
			`\nTask:\n${params.task}`,
		]
			.filter(Boolean)
			.join("\n\n");

		void session.prompt(kickoff).catch((error) => {
			const current = workers.get(workerId);
			const message = error instanceof Error ? error.message : String(error);
			if (current) {
				current.error = signal?.aborted ? undefined : message;
				current.currentTool = undefined;
				markWorker(
					current,
					signal?.aborted ? "aborted" : "error",
					signal?.aborted ? "aborted" : "prompt_error",
					signal?.aborted ? "Worker cancelled with spawning tool." : message,
				);
			}
			if (!signal?.aborted) {
				pi.sendUserMessage(`${workerId} / ${workerName} failed: ${message}`, { deliverAs: "followUp" });
			}
		});

		const workerRequest = {
			name: workerName,
			task: params.task,
			context: params.context,
			tools: params.tools ?? ["read", "write", "edit", "bash", "grep", "find", "ls", "message_main_thread"],
			model: formatModel(workerModel),
			thinkingLevel: workerThinkingLevel,
			kickoffPrompt: kickoff,
		};

		return {
			content: [
				{
					type: "text" as const,
					text: [
						`${workerId} (${workerName})`,
						`${formatModel(workerModel)} ${workerThinkingLevel}`,
						"",
						params.task,
					].join("\n"),
				},
			],
			details: { workerId, workerName, ...workerRequest },
		};
	}

	pi.registerTool({
		name: "spawn_worker",
		label: "Spawn Worker",
		description:
			"Spawn a background Pi worker agent for a focused implementation or research task. The call returns straight away with a worker id. When the worker finishes or needs guidance, its message arrives in this conversation as a new user turn. Don't sleep or poll while you wait; end your turn or carry on with other work. Use send_to_worker to reply to it.",
		promptSnippet: "Spawn a background Pi worker for a focused task.",
		promptGuidelines: [
			"Use spawn_worker when the user wants work to proceed in parallel while the main thread continues design or review.",
			"Do not wait for a worker by polling worker_status, calling sleep, or running any other delay command. Worker messages are delivered automatically as steering messages after the current tool batch; continue other work or end the turn.",
			"When using spawn_worker, include design intent and constraints in the context field so the worker avoids architecture drift.",
			"Workers share the main checkout. For code changes, tell the worker which files it owns and avoid overlapping edits. Use a separate git worktree when isolation is needed.",
			`Model selection: ${workerModelGuidance}`,
		],
		parameters: spawnWorkerSchema,
		execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return spawnWorker(params, signal, ctx);
		},
	});

	pi.registerTool({
		name: "send_to_worker",
		label: "Send To Worker",
		description: "Send a message or follow-up instruction to a background worker spawned by spawn_worker.",
		promptSnippet: "Send a message to a background worker.",
		promptGuidelines: [
			"Use send_to_worker to reply to a worker after it messages the main thread or when the user wants to redirect worker work.",
			"After sending, do not wait for the worker by polling worker_status, calling sleep, or running any other delay command. Continue other work or end the turn; the worker response will arrive automatically.",
		],
		parameters: sendToWorkerSchema,
		async execute(_toolCallId, params) {
			const worker = workers.get(params.worker_id);
			if (!worker) {
				throw new Error(`Unknown worker ${params.worker_id}. Known workers:\n${workerListText()}`);
			}

			worker.completionReported = false;
			worker.error = undefined;
			markWorker(worker, "starting", "follow_up", "Follow-up queued.");
			const markFollowUpError = (error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				worker.error = message;
				worker.currentTool = undefined;
				markWorker(worker, "error", "follow_up_error", message);
				return message;
			};
			if (worker.session.isStreaming) {
				try {
					await worker.session.followUp(params.message);
				} catch (error) {
					markFollowUpError(error);
					throw error;
				}
			} else {
				void worker.session.prompt(params.message).catch((error) => {
					const message = markFollowUpError(error);
					pi.sendUserMessage(`${worker.id} / ${worker.name} failed after follow-up: ${message}`, {
						deliverAs: "followUp",
					});
				});
			}

			return {
				content: [
					{
						type: "text",
						text: [`${worker.id} (${worker.name})`, "", params.message].join("\n"),
					},
				],
				details: { workerId: worker.id, workerName: worker.name, message: params.message },
			};
		},
	});

	pi.registerTool({
		name: "spawn_oracle",
		label: "Spawn Oracle",
		description:
			"Start an independent reference-only review: design uses Fable 5.2; correctness uses Astra 6.3. Oracle sessions have file readers, oracle_git (diff/log/show/status), and messaging—not shell, editing, or test execution. Returns a worker id immediately; results arrive automatically.",
		promptSnippet: "Spawn a read-only Oracle worker for a second opinion.",
		promptGuidelines: [
			"Use spawn_oracle only when the user explicitly requests an Oracle or independent second opinion; never invoke it proactively.",
			"Give spawn_oracle a self-contained task, scope, constraints, absolute local worktree path, and base/head refs. It shares local files, not your conversation or remote access. For inaccessible repositories, supply the exact diff and relevant source, not a change summary.",
			"Keep spawn_oracle reference-only: the main agent implements fixes and runs validation. Both modes use high thinking; instructions customizes the review lens or report format.",
			"Use the spawn_oracle worker id with send_to_worker, worker_status, peek_worker, or abort_worker. After spawning or sending a follow-up, continue other work or end your turn; do not poll, sleep, or otherwise wait.",
		],
		parameters: spawnOracleSchema,
		execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const mode = oracleModes[params.mode];
			const reviewContext = [
				"Review and advise only. Never implement changes or modify files, Git state, or external systems, regardless of custom instructions. The main agent handles implementation and validation.",
				"Tools: read, grep, find, ls, oracle_git, message_main_thread; no shell, editing, or test execution. Use oracle_git for local diff/log/show/status; request validation through message_main_thread.",
				`Working directory: ${ctx.cwd}. You share local files, not the main agent's conversation or remote access. For other worktrees, set oracle_git cwd to the absolute path; revision accepts ranges such as origin/staging...HEAD.`,
				"Inspect the actual diff and relevant call paths, not just a change summary. Retrieve missing or truncated evidence, or request exact diffs/source through message_main_thread. State review coverage and limitations in your final report.",
				params.instructions?.trim() || mode.instructions,
				params.context ? `Additional context:\n${params.context}` : undefined,
			]
				.filter(Boolean)
				.join("\n\n");

			return spawnWorker(
				{
					task: params.task,
					context: reviewContext,
					name: params.name?.trim() || `Oracle ${params.mode} review`,
					model: mode.model,
					thinkingLevel: "high",
					tools: ["read", "grep", "find", "ls", "oracle_git", "message_main_thread"],
				},
				signal,
				ctx,
				true,
			);
		},
	});

	pi.registerTool({
		name: "worker_status",
		label: "Worker Status",
		description: "Show status for all background workers or one worker. Use it when asked about progress, or to check on a worker that seems stuck. You don't need it to get results, because finished workers report into the conversation themselves.",
		promptSnippet: "Inspect background worker status.",
		parameters: workerStatusSchema,
		async execute(_toolCallId, params): Promise<any> {
			if (params.worker_id) {
				const worker = workers.get(params.worker_id);
				if (!worker) throw new Error(`Unknown worker ${params.worker_id}. Known workers:\n${workerListText()}`);
				return { content: [{ type: "text", text: workerSummary(worker) }], details: { worker: workerDetails(worker), workers: [] } };
			}
			return { content: [{ type: "text", text: workerListText() }], details: { worker: undefined, workers: [...workers.values()].map(workerDetails) } };
		},
	});

	pi.registerTool({
		name: "peek_worker",
		label: "Peek Worker",
		description: "Show recent event and transcript log entries for a background worker. Use it to debug or look at progress. Final results are delivered to the conversation automatically.",
		promptSnippet: "Peek at recent worker activity.",
		parameters: peekWorkerSchema,
		async execute(_toolCallId, params) {
			const worker = workers.get(params.worker_id);
			if (!worker) throw new Error(`Unknown worker ${params.worker_id}. Known workers:\n${workerListText()}`);
			const limit = Math.max(1, Math.min(params.limit ?? 50, 200));
			const entries = worker.log.slice(-limit);
			return { content: [{ type: "text", text: formatWorkerLog(entries) }], details: { workerId: worker.id, entries } };
		},
	});

	pi.registerTool({
		name: "abort_worker",
		label: "Abort Worker",
		description: "Abort a running background worker.",
		promptSnippet: "Abort a background worker.",
		parameters: abortWorkerSchema,
		async execute(_toolCallId, params) {
			const worker = workers.get(params.worker_id);
			if (!worker) throw new Error(`Unknown worker ${params.worker_id}. Known workers:\n${workerListText()}`);
			if (!worker.session.isStreaming) {
				return {
					content: [{ type: "text", text: `${worker.id} (${worker.name}) is already ${worker.status}.` }],
					details: { workerId: worker.id },
				};
			}

			// AgentSession.abort() waits for an idle event. If the worker finishes between
			// the isStreaming check and that wait, the event can be missed and hang this tool.
			// abort() signals cancellation synchronously, so do not block on its idle wait.
			void worker.session.abort().catch((error) => {
				pushWorkerLog(worker, "abort_error", error instanceof Error ? error.message : String(error));
			});
			worker.currentTool = undefined;
			markWorker(worker, "aborted", "aborted", "Worker aborted by main thread.");
			return { content: [{ type: "text", text: `Aborted ${worker.id} (${worker.name}).` }], details: { workerId: worker.id } };
		},
	});

	pi.registerCommand("workers", {
		description: "List background worker agents created by spawn_worker.",
		handler: async (_args, ctx) => {
			ctx.ui.notify(workerListText(), "info");
		},
	});

	pi.registerCommand("worker", {
		description: "Show recent log entries for a worker. Usage: /worker worker-1",
		handler: async (args, ctx) => {
			const workerId = args.trim();
			if (!workerId) return ctx.ui.notify("Usage: /worker worker-1", "info");
			const worker = workers.get(workerId);
			if (!worker) return ctx.ui.notify(`Unknown worker ${workerId}.\n${workerListText()}`, "error");
			const entries = worker.log.slice(-50);
			ctx.ui.notify(formatWorkerLog(entries), "info");
		},
	});

	pi.on("session_shutdown", async () => {
		if (staleTimer) clearInterval(staleTimer);
		staleTimer = undefined;
		uiContext?.ui.setFooter(undefined);
		requestFooterRender = undefined;
		for (const worker of workers.values()) worker.dispose();
		workers.clear();
		updateWorkerActivity();
		uiContext = undefined;
	});
}
