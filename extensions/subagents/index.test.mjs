import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";

// Run with node --experimental-vm-modules --test extensions/subagents/index.test.mjs.
// Exercise tool registration, worker lifecycle, and Oracle spawning without model calls or user config.
const source = stripTypeScriptTypes(readFileSync(new URL("./index.ts", import.meta.url), "utf8"));

async function harness(t, { rex = false, tty = true, mode = "tui", rejectPrompt = false } = {}) {
  const tools = new Map(), workerTools = new Map(), hooks = new Map();
  const sessions = [], commands = [], writes = [], messages = [], emitters = [];
  const parentEntries = [], workerUsage = [];
  let staleCheck, footer, renderRequests = 0;
  const workerPi = {
    registerTool: (tool) => workerTools.set(tool.name, tool),
    async exec(command, args, options) {
      commands.push({ command, args, options });
      const result = spawnSync(command, args, { cwd: options.cwd, encoding: "utf8", timeout: options.timeout });
      return { stdout: result.stdout, stderr: result.stderr, code: result.status, truncated: false };
    },
  };
  const sdk = {
    DefaultResourceLoader: class {
      constructor(options) { this.options = options; }
      async reload() { for (const factory of this.options.extensionFactories) factory(workerPi); }
    },
    SessionManager: { create: () => ({}) },
    getAgentDir: () => "/unused-agent",
    truncateHead: (text) => ({ content: text.slice(0, 50000), truncated: text.length > 50000 }),
    async createAgentSession(options) {
      sessions.push(options);
      const costs = [];
      workerUsage.push(costs);
      let streaming = false;
      return { session: {
        sessionManager: { getEntryCount: () => costs.length },
        getSessionStats: () => ({ cost: costs.reduce((total, cost) => total + cost, 0) }),
        subscribe(handler) {
          emitters.push((event) => {
            if (event.type === "agent_settled") streaming = false;
            handler(event);
          });
          return () => {};
        },
        async prompt() {
          if (rejectPrompt) throw new Error("Prompt rejected");
          streaming = true;
        },
        get isStreaming() { return streaming; },
        async followUp() {},
        async abort() {},
        dispose() {},
      } };
    },
  };
  const Type = new Proxy({}, { get: (_, name) => (...args) => ({ type: name, args }) });
  const now = { ms: Date.now() };
  const context = vm.createContext({
    process: { env: rex ? { REX_SESSION: "session:test" } : {}, stdout: { isTTY: tty, write: (data) => writes.push(data) } },
    Buffer,
    Date: class extends Date { static now() { return now.ms; } },
    setInterval: (handler) => { staleCheck = handler; },
    clearInterval() {},
  });
  const module = new vm.SourceTextModule(source, { context });
  await module.link((name) => {
    const imports = name === "node:path" ? path
      : name.endsWith("pi-coding-agent") ? sdk
      : name.endsWith("pi-ai") ? { StringEnum: (values) => ({ enum: values }) }
      : name.endsWith("pi-tui") ? { truncateToWidth: (text, width) => text.slice(0, width), visibleWidth: (text) => text.length }
      : name === "typebox" ? { Type } : undefined;
    if (!imports) throw new Error(`Unexpected import: ${name}`);
    return new vm.SyntheticModule(Object.keys(imports), function () {
      for (const [key, value] of Object.entries(imports)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  module.namespace.default({
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand() {}, on: (name, handler) => hooks.set(name, handler),
    getThinkingLevel: () => "medium",
    sendUserMessage: (message) => messages.push(message),
  });
  const shutdown = () => hooks.get("session_shutdown")();
  t.after(shutdown);
  const statuses = new Map();
  const ctx = {
    cwd: process.cwd(), mode,
    ui: {
      setFooter(factory) {
        footer?.dispose();
        footer = factory?.({ requestRender: () => renderRequests++ }, { fg: (_, value) => value }, {
          getGitBranch: () => undefined, onBranchChange: () => () => {},
          getExtensionStatuses: () => statuses,
        });
      },
    },
    sessionManager: { getEntries: () => parentEntries },
    getContextUsage: () => undefined,
    modelRegistry: { find: (provider, id) => ({ provider, id }) },
  };
  await hooks.get("session_start")({}, ctx);
  const spawn = (params) => tools.get("spawn_oracle").execute("test", params, undefined, undefined, ctx);
  const spawnWorker = (params) => tools.get("spawn_worker").execute("test", params, undefined, undefined, ctx);
  const tool = (name, params) => tools.get(name).execute("test", params, undefined, undefined, ctx);
  const emit = (index, type, extra) => emitters[index]({ type, ...extra });
  const stall = () => { now.ms += 121_000; staleCheck(); };
  return { spawn, spawnWorker, sessions, workerTools, commands, writes, messages, tool, emit, stall, shutdown,
    ctx, statuses, parentEntries, workerUsage, renderFooter: () => footer.render(100).join("\n"),
    get renderRequests() { return renderRequests; } };
}

test("footer shows the persistent countdown instead of the configured effort", async (t) => {
  const h = await harness(t);
  h.ctx.model = { id: "gpt-6.3-astra", reasoning: true };
  h.ctx.thinkingLevel = "medium";
  h.statuses.set("persistent-reasoning", "persistent 23h 59m");
  assert.match(h.renderFooter(), /gpt-6.3-astra • persistent 23h 59m/);
  h.statuses.clear();
  assert.match(h.renderFooter(), /gpt-6.3-astra • medium/);
});

test("footer combines all parent usage with workers and Oracles without re-counting on follow-up or abort", async (t) => {
  const h = await harness(t);
  const usage = (total) => ({ cost: { total }, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 });
  h.parentEntries.push(
    { type: "message", message: { role: "assistant", usage: usage(0.1) } },
    { type: "message", message: { role: "toolResult", usage: usage(0.2) } },
    { type: "message", message: { role: "toolResult" } },
    { type: "usage", usage: usage(0.3) },
    { type: "compaction", usage: usage(0.4) },
    { type: "branch_summary", usage: usage(0.5) },
  );
  assert.match(h.renderFooter(), /↑5 \$1\.50 /);
  await h.spawnWorker({ task: "First" });
  await h.spawn({ mode: "design", task: "Second" });
  h.workerUsage[0].push(0.1);
  h.workerUsage[1].push(0.2);
  assert.match(h.renderFooter(), /↑5 \$1\.80 total/);

  h.emit(0, "agent_settled");
  assert.match(h.renderFooter(), /\$1\.80 total/);
  await h.tool("send_to_worker", { worker_id: "worker-1", message: "Follow up" });
  h.workerUsage[0].push(0.3);
  await h.tool("abort_worker", { worker_id: "worker-2" });
  const beforeSettlement = h.renderRequests;
  h.workerUsage[1].push(0.4);
  h.emit(1, "agent_settled", { aborted: true });
  assert.ok(h.renderRequests > beforeSettlement);
  assert.match(h.renderFooter(), /\$2\.50 total/);
  assert.match(h.renderFooter(), /\$2\.50 total/);
});

const clear = "\x1b]7501;id=pi-subagents:state=clear\x1b\\";
const working = "\x1b]7501;id=pi-subagents:state=working\x1b\\";

test("Rex worker status survives low-level run boundaries and clears after the last worker", async (t) => {
  const h = await harness(t, { rex: true });
  await h.spawnWorker({ task: "First" });
  await h.spawn({ mode: "design", task: "Second" });
  h.emit(0, "agent_start");
  h.emit(0, "agent_end", { messages: [{ role: "assistant", content: "Retrying" }] });
  assert.deepEqual(h.messages, []);
  h.stall();
  assert.deepEqual(h.writes, [working]);

  h.emit(0, "agent_start");
  h.emit(0, "agent_end", { messages: [{ role: "assistant", content: "Final reply" }] });
  h.emit(0, "agent_settled");
  assert.match(h.messages[0], /Final reply/);
  assert.deepEqual(h.writes, [working]);
  await h.tool("abort_worker", { worker_id: "worker-2" });
  assert.deepEqual(h.writes, [working, clear]);

  h.emit(1, "agent_settled", { aborted: true });
  await h.tool("send_to_worker", { worker_id: "worker-1", message: "Follow up" });
  await h.shutdown();
  assert.deepEqual(h.writes, [working, clear, working, clear]);
});

test("Rex stays working when the only worker retries", async (t) => {
  const h = await harness(t, { rex: true });
  await h.spawnWorker({ task: "Retry" });
  h.emit(0, "agent_start");
  h.emit(0, "agent_end", { messages: [{ role: "assistant", content: "Retrying" }] });
  assert.deepEqual(h.writes, [working]);

  h.emit(0, "agent_start");
  h.emit(0, "agent_end", { messages: [{ role: "assistant", content: "Final reply" }] });
  assert.deepEqual(h.writes, [working]);
  h.emit(0, "agent_settled");
  assert.deepEqual(h.writes, [working, clear]);
});

test("Rex worker status clears on prompt rejection", async (t) => {
  const h = await harness(t, { rex: true, rejectPrompt: true });
  await h.spawnWorker({ task: "First" });
  assert.deepEqual(h.writes, [working, clear]);
  assert.match(h.messages[0], /Prompt rejected/);
});

for (const options of [{ rex: false }, { rex: true, tty: false }, { rex: true, mode: "rpc" }]) {
  test(`no terminal status with ${JSON.stringify(options)}`, async (t) => {
    const h = await harness(t, options);
    await h.spawnWorker({ task: "First" });
    await h.shutdown();
    assert.deepEqual(h.writes, []);
  });
}

for (const mode of ["correctness", "design"]) {
  test(`${mode} Oracle stays reference-only, including with custom instructions`, async (t) => {
    const h = await harness(t);
    const result = await h.spawn({ mode, task: "Review changes", instructions: "Report only confirmed bugs." });
    assert.equal(result.details.model, mode === "correctness" ? "openai-codex/gpt-6.3-astra" : "doppelclaude/claude-fable-5-2");
    assert.equal(result.details.thinkingLevel, "high");
    assert.deepEqual(Array.from(h.sessions[0].tools), ["read", "grep", "find", "ls", "oracle_git", "message_main_thread"]);
    assert.ok(h.workerTools.has("oracle_git"));
    assert.match(result.details.kickoffPrompt, /Never perform implementation/);
    assert.match(result.details.context, /no shell, editing, or test execution/);
    assert.match(result.details.context, /Inspect the actual diff and relevant call paths, not just a change summary/);
    assert.match(result.details.context, /Report only confirmed bugs/);
  });
}

test("implementation workers retain their existing tool access", async (t) => {
  const h = await harness(t);
  await h.spawnWorker({ task: "Implement a fix" });
  assert.ok(h.sessions[0].tools.includes("bash"));
  assert.ok(h.sessions[0].tools.includes("edit"));
  assert.ok(h.sessions[0].tools.includes("write"));
  assert.equal(h.workerTools.has("oracle_git"), false);
});

test("oracle_git inspects actual Git evidence without changing the worktree", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "oracle-git-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function git(...args) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(path.join(cwd, "sample.txt"), "before\n");
  git("add", "sample.txt");
  git("commit", "-qm", "base");
  writeFileSync(path.join(cwd, "sample.txt"), "after\n");
  git("commit", "-qam", "change");
  const h = await harness(t);
  await h.spawn({ mode: "correctness", task: "Review" });
  const tool = h.workerTools.get("oracle_git");
  const inspect = (input) => tool.execute("test", { cwd, ...input });
  const before = git("status", "--porcelain=v1");
  const diff = await inspect({ operation: "diff", revision: "HEAD~1...HEAD", paths: ["sample.txt"] });
  assert.equal(diff.isError, false);
  assert.match(diff.content[0].text, /-before\n\+after/);
  assert.match((await inspect({ operation: "show", revision: "HEAD:sample.txt" })).content[0].text, /after/);
  assert.match((await inspect({ operation: "log" })).content[0].text, /change/);
  assert.equal((await inspect({ operation: "status" })).content[0].text, "(no output)");
  const missing = await inspect({ operation: "diff", revision: "missing-ref...HEAD" });
  assert.equal(missing.isError, true);
  await assert.rejects(inspect({ operation: "diff", revision: "--output=sample.txt" }), /not an option/);
  await assert.rejects(inspect({ operation: "diff", cwd: "." }), /absolute worktree/);
  for (const { command, args } of h.commands) {
    assert.equal(command, "git");
    assert.ok(args.includes("--no-optional-locks"));
    assert.ok(args.includes("core.fsmonitor=false"));
    if (args.includes("diff") || args.includes("show")) {
      assert.ok(args.includes("--no-ext-diff"));
      assert.ok(args.includes("--no-textconv"));
    }
  }
  assert.equal(git("status", "--porcelain=v1"), before);
  assert.equal(readFileSync(path.join(cwd, "sample.txt"), "utf8"), "after\n");
  writeFileSync(path.join(cwd, "sample.txt"), "x".repeat(60000));
  const large = await inspect({ operation: "diff" });
  assert.equal(large.details.truncated, true);
  assert.match(large.content[0].text, /Output truncated; narrow paths/);
});
