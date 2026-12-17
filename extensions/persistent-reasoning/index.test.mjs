import assert from "node:assert/strict";
import { test } from "node:test";
import register from "./index.ts";

function harness(t) {
	const hooks = {};
	let command, clock, status;
	let tools = ["read"];
	const ctx = {
		model: { id: "gpt-6.3-astra", provider: "openai-codex" },
		isIdle: () => true,
		ui: { notify() {}, setStatus: (_, value) => { status = value; } },
	};
	register({
		on: (name, handler) => { hooks[name] = handler; },
		registerCommand: (_, def) => { command = def.handler; },
		registerTool: def => { clock = def; },
		getAllTools: () => [clock],
		getActiveTools: () => tools,
		setActiveTools: names => { tools = names; },
	});
	t.after(() => hooks.session_shutdown());
	const payload = {
		model: ctx.model.id, reasoning: { effort: "medium" },
		input: [{ role: "user" }, { type: "configuration_update", reasoning: { effort: "high" } }],
	};
	return {
		ctx, clock, payload, tools: () => tools, status: () => status,
		command: action => command(action, ctx),
		emit: (name, event = {}) => hooks[name](event, ctx),
		request: () => hooks.before_provider_request({ payload }, ctx),
	};
}

test("one deadline across tool calls and retries, fresh budget after settlement", async t => {
	let now = Date.parse("2026-12-01T10:00:00Z");
	t.mock.method(Date, "now", () => now);
	const h = harness(t);
	assert.equal(h.clock.defaultActive, false);
	assert.equal(h.request(), undefined);
	await h.command("on");
	h.emit("before_agent_start");
	assert.equal(h.status(), "persistent 24h");
	const first = h.request();
	assert.deepEqual(first.reasoning, { effort: "disabled", context: "all_turns" });
	assert.equal(first.input.length, 2);
	assert.equal(first.input[0], h.payload.input[0]);
	assert.equal(first.input[1].role, "developer");
	assert.match(first.input[1].content[0].text, /2026-12-02 10:00:00 UTC/);
	assert.equal(h.payload.reasoning.effort, "medium");
	now += 3600_000;
	h.emit("before_agent_start");
	const time = (await h.clock.execute()).details;
	assert.equal(time.deadline, "2026-12-02 10:00:00 UTC");
	const reminder = h.request().input.at(-1).content[0].text;
	assert.ok(reminder.includes(time.deadline) && reminder.includes(time.now));
	h.emit("agent_settled");
	assert.equal(h.request(), undefined);
	h.emit("before_agent_start");
	assert.equal((await h.clock.execute()).details.deadline, "2026-12-02 11:00:00 UTC");
	h.emit("agent_settled");
	await h.command("off");
	assert.deepEqual(h.tools(), ["read"]);
	assert.equal(h.status(), undefined);
});

test("custom budgets set the clock and footer; invalid input leaves the budget alone", async t => {
	t.mock.method(Date, "now", () => Date.parse("2026-12-01T10:00:00Z"));
	const h = harness(t);
	await h.command("30m");
	assert.equal(h.status(), "persistent 30m");
	await h.command("on 2h");
	assert.equal(h.status(), "persistent 2h");
	await h.command("1h30m");
	for (const bad of ["0m", "24h1m", "-5m", "30", "1.5h"]) await h.command(bad);
	assert.equal(h.status(), "persistent 1h 30m");
	h.emit("before_agent_start");
	assert.equal((await h.clock.execute()).details.deadline, "2026-12-01 11:30:00 UTC");
	assert.match(h.request().input.at(-1).content[0].text, /2026-12-01 11:30:00 UTC/);
});

test("switching provider disables the extension even for the same model ID", async t => {
	const h = harness(t);
	await h.command("on");
	assert.deepEqual(h.tools(), ["read", "persistent_clock"]);
	h.ctx.model.provider = "openai";
	h.emit("model_select", { model: h.ctx.model });
	await h.command("on");
	h.emit("before_agent_start");
	assert.equal(h.request(), undefined);
	assert.deepEqual(h.tools(), ["read"]);
	assert.equal(h.status(), undefined);
});
