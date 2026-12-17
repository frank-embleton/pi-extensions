import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MODEL = "gpt-6.3-astra";
const CLOCK = "persistent_clock";
const DAY_MINUTES = 24 * 60;

function parseBudget(action: string) {
	if (action === "off") return 0;
	if (action === "on") return DAY_MINUTES;
	const match = /^(?:on\s+)?(?:(\d+)h\s*)?(?:(\d+)m)?$/.exec(action);
	if (!match) return undefined;
	const minutes = Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
	return minutes > 0 && minutes <= DAY_MINUTES ? minutes : undefined;
}

function duration(minutes: number) {
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return hours ? `${hours}h${rest ? ` ${rest}m` : ""}` : `${rest}m`;
}

function supported(model: ExtensionContext["model"]) {
	return model?.provider === "openai-codex" && model.id === MODEL;
}

function utc(time: number) {
	return new Date(time).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

export default function (pi: ExtensionAPI) {
	let budgetMinutes = 0;
	let deadline: number | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;

	function status(ctx: ExtensionContext) {
		const minutes = deadline === undefined ? budgetMinutes : Math.max(0, Math.ceil((deadline - Date.now()) / 60_000));
		ctx.ui.setStatus("persistent-reasoning", budgetMinutes ? `persistent ${duration(minutes)}` : undefined);
	}

	function finish(ctx: ExtensionContext) {
		clearInterval(timer);
		timer = undefined;
		deadline = undefined;
		status(ctx);
	}

	function setBudget(minutes: number, ctx: ExtensionContext) {
		budgetMinutes = minutes;
		const tools = pi.getActiveTools().filter(name => name !== CLOCK);
		if (budgetMinutes) tools.push(CLOCK);
		pi.setActiveTools(tools);
		finish(ctx);
	}

	pi.registerTool({
		name: CLOCK,
		label: "Persistent clock",
		description: "Check the current UTC time and task deadline after extended work.",
		defaultActive: false,
		parameters: Type.Object({}),
		async execute() {
			const now = utc(Date.now());
			const end = deadline === undefined ? undefined : utc(deadline);
			return {
				content: [{ type: "text", text: end ? `Current time: ${now}. Deadline: ${end}.` : now }],
				details: { now, deadline: end },
			};
		},
	});

	pi.registerCommand("persistent", {
		description: "Codex Astra persistent reasoning: on (24h), 30m, 1h30m, off, status",
		async handler(args, ctx) {
			const action = args.trim().toLowerCase() || "status";
			if (action !== "status") {
				const minutes = parseBudget(action);
				if (minutes === undefined) return ctx.ui.notify("Usage: /persistent on|off|status or a budget from 1m to 24h (e.g. 1h30m)", "warning");
				if (!ctx.isIdle()) return ctx.ui.notify("Wait for the task to finish or abort it first.", "warning");
				if (minutes && !supported(ctx.model)) return ctx.ui.notify(`Select openai-codex/${MODEL} first.`, "warning");
				if (minutes && !pi.getAllTools().some(tool => tool.name === CLOCK)) {
					return ctx.ui.notify(`Persistent reasoning requires ${CLOCK}. Check --tools and --exclude-tools.`, "warning");
				}
				setBudget(minutes, ctx);
			}
			const state = deadline !== undefined ? `on until ${utc(deadline)}` : budgetMinutes ? `on (${duration(budgetMinutes)} per task)` : "off";
			ctx.ui.notify(`Persistent reasoning: ${state}`, "info");
		},
	});

	pi.on("model_select", (event, ctx) => {
		if (budgetMinutes && !supported(event.model)) setBudget(0, ctx);
	});
	pi.on("session_start", (_event, ctx) => {
		if (budgetMinutes || pi.getActiveTools().includes(CLOCK)) setBudget(0, ctx);
	});
	pi.on("session_shutdown", () => clearInterval(timer));
	pi.on("agent_settled", (_event, ctx) => {
		if (budgetMinutes) finish(ctx);
	});
	pi.on("before_agent_start", (_event, ctx) => {
		if (!budgetMinutes || !supported(ctx.model) || deadline !== undefined) return;
		deadline = Date.now() + budgetMinutes * 60_000;
		status(ctx);
		timer = setInterval(() => status(ctx), 60_000);
		timer.unref();
	});

	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (deadline === undefined || !supported(ctx.model)) return;
		const request = payload as { model: string; input: { type?: string; reasoning?: { effort?: string } }[] };
		if (request.model !== MODEL || !Array.isArray(request.input)) return;
		const text = `<persistent_mode>
Work persistently on the user's task. Check assumptions, test results, and use failures to improve your approach. Continue while useful work remains within scope. Respect shorter user limits and stop conditions. Finish as soon as the task is complete or blocked; do not wait out the budget. Use ${CLOCK} to check time after long periods of work.
The task deadline is ${utc(deadline)}. At the deadline, stop work and report progress.
</persistent_mode>
<current_time_reminder>It is ${utc(Date.now())}.</current_time_reminder>`;
		// Codex CLI uses local timing instructions, not the public API's hosted clock.
		return {
			...request,
			reasoning: { effort: "disabled", context: "all_turns" },
			input: [
				...request.input.filter(item => item.type !== "configuration_update" || !item.reasoning?.effort),
				{ role: "developer", content: [{ type: "input_text", text }] },
			],
		};
	});
}
