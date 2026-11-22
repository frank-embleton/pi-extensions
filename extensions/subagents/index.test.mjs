import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";

// Run with node --experimental-vm-modules --test extensions/subagents/index.test.mjs.
// Exercise tool registration and Oracle spawning without model calls or user config.
const source = stripTypeScriptTypes(readFileSync(new URL("./index.ts", import.meta.url), "utf8"));

async function harness(t) {
  const tools = new Map(), workerTools = new Map(), hooks = new Map();
  const sessions = [], commands = [];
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
      return { session: { subscribe: () => () => {}, prompt: async () => {}, dispose() {} } };
    },
  };
  const Type = new Proxy({}, { get: (_, name) => (...args) => ({ type: name, args }) });
  const context = vm.createContext({ process, setInterval: () => ({ unref() {} }), clearInterval() {} });
  const module = new vm.SourceTextModule(source, { context });
  await module.link((name) => {
    const imports = name === "node:path" ? path
      : name.endsWith("pi-coding-agent") ? sdk
      : name.endsWith("pi-ai") ? { StringEnum: (values) => ({ enum: values }) }
      : name.endsWith("pi-tui") ? { truncateToWidth() {}, visibleWidth() {} }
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
  });
  t.after(() => hooks.get("session_shutdown")());
  const ctx = { cwd: process.cwd(), modelRegistry: { find: (provider, id) => ({ provider, id }) } };
  const spawn = (params) => tools.get("spawn_oracle").execute("test", params, undefined, undefined, ctx);
  const spawnWorker = (params) => tools.get("spawn_worker").execute("test", params, undefined, undefined, ctx);
  return { spawn, spawnWorker, sessions, workerTools, commands, tools };
}

for (const mode of ["correctness", "design"]) {
  test(`${mode} Oracle stays reference-only, including with custom instructions`, async (t) => {
    const h = await harness(t);
    const result = await h.spawn({ mode, task: "Review changes", instructions: "Report only confirmed bugs." });
    assert.equal(result.details.model, mode === "correctness" ? "openai-codex/gpt-6.2-astra" : "doppelclaude/claude-fable-5-2");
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
