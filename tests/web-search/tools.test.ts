import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { Value } from "typebox/value";

// Offline host UI seam only: production provider/evidence modules run unchanged.
const hooks = registerHooks({ resolve(specifier, context, next) {
  const coding = "export const getMarkdownTheme = () => ({});";
  const tui = `export class Input { setValue() {} invalidate() {} } export class Markdown {} export const matchesKey = (a,b) => a===b; export const truncateToWidth = (t,w) => t.slice(0,w); export const visibleWidth = t => t.length; export const wrapTextWithAnsi = t => [t];`;
  const source = specifier === "@earendil-works/pi-coding-agent" ? coding : specifier === "@earendil-works/pi-tui" ? tui : undefined;
  return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : next(specifier, context);
} });
const integration = await import("../../extensions/web-search/index.ts");
hooks.deregister();
async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-search-wiring-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = new Map<string, any>(), commands = new Map<string, any>(), events = new Map<string, any[]>();
  const pi = { registerTool(tool: any) { assert.equal(tools.has(tool.name), false); tools.set(tool.name, tool); }, registerCommand(name: string, cmd: any) { commands.set(name, cmd); }, on(name: string, fn: any) { events.set(name, [...(events.get(name) ?? []), fn]); }, appendEntry() {} };
  const text = "Drug treatment improves outcome. However, only eligible adults benefit.";
  integration.registerWebSearchExtension(pi as any, {
    store: { root },
    discover: async () => ({ requestId: "d", results: [{ id: "result-1", title: "Page", url: "https://example.com", snippet: "provider snippet" }] }),
    fetch: async url => ({ requestedUrl: url, finalUrl: url, fetchedAt: new Date(0).toISOString(), representation: "text", extractorVersion: "fixture", text, contentHash: createHash("sha256").update(text).digest("hex") }),
  });
  const ctx = { sessionManager: { getSessionId: () => "fixture-child", getBranch: () => [] } };
  return { tools, commands, events, ctx };
}
test("production default factory registers offline without provider/key operations", () => {
  const names: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Network on load is forbidden"); };
  try {
    integration.default({ registerTool: (tool: any) => names.push(tool.name), registerCommand() {}, on() {}, appendEntry() {} } as any);
    assert.deepEqual(names, ["web_search", "fetch_content", "get_search_content", "source_check"]);
  } finally { globalThis.fetch = originalFetch; }
});
test("entry point registers exactly four strict machine-data tools without loading credentials/network", async t => {
  const { tools, commands, events, ctx } = await fixture(t);
  assert.deepEqual([...tools.keys()], ["web_search", "fetch_content", "get_search_content", "source_check"]);
  assert.deepEqual([...commands.keys()], []);
  for (const tool of tools.values()) { assert.equal(tool.parameters.additionalProperties, false); assert.ok(tool.outputSchema); }
  for (const fn of events.get("session_start")!) await fn({}, ctx);
  const exec = (name: string, params: any) => tools.get(name).execute("fixture", params, undefined, undefined, ctx);
  const searched = await exec("web_search", { query: "treatment", includeContent: true });
  const fetched = await exec("fetch_content", { url: "https://example.com" });
  const checked = await exec("source_check", { claim: "drug treatment outcome", responseId: fetched.structuredContent.responseId });
  const read = await exec("get_search_content", { responseId: checked.structuredContent.responseId });
  for (const [name, result] of [["web_search", searched], ["fetch_content", fetched], ["source_check", checked], ["get_search_content", read]] as const) {
    assert.equal(Value.Check(tools.get(name).outputSchema, result.structuredContent), true, name);
    assert.deepEqual(result.details, result.structuredContent);
  }
  await assert.rejects(exec("get_search_content", { responseId: "not-a-handle" }), /invalid.*parameters/);
  for (const fn of events.get("session_shutdown")!) await fn({});
});
test("removed Perplexity-era filters fail schema validation with invalid-parameters", async t => {
  const { tools, ctx } = await fixture(t);
  const exec = (name: string, params: any) => tools.get(name).execute("fixture", params, undefined, undefined, ctx);
  await assert.rejects(exec("web_search", { query: "x", recencyFilter: "week" }), /invalid or unsupported/);
  await assert.rejects(exec("web_search", { query: "x", domainFilter: ["example.com"] }), /invalid or unsupported/);
});
test("web_search and source_check resolve Radius credentials lazily from the model registry per call", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-radius-key-")); t.after(() => rm(root, { recursive: true, force: true }));
  const tools = new Map<string, any>(); const seen: any[] = [];
  integration.registerWebSearchExtension({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {}, on() {}, appendEntry() {} } as any, {
    store: { root },
    discover: async (query: string, options: any) => { seen.push(options); return { requestId: "r", results: [{ id: "1", title: "Page", url: "https://example.com", snippet: "s" }] }; },
    fetch: async (url: string) => ({ requestedUrl: url, finalUrl: url, fetchedAt: new Date(0).toISOString(), representation: "text", extractorVersion: "fixture", text: "x", contentHash: createHash("sha256").update("x").digest("hex") }),
  });
  const ctx = { sessionManager: { getSessionId: () => "s", getBranch: () => [] }, modelRegistry: { getApiKeyForProvider: (provider: string) => provider === "radius" ? "radius-key" : undefined } };
  await tools.get("web_search").execute("f", { query: "x" }, undefined, undefined, ctx);
  assert.equal(seen.length, 1); assert.equal(typeof seen[0].resolveApiKey, "function"); assert.equal(await seen[0].resolveApiKey(), "radius-key");
  await tools.get("source_check").execute("f", { claim: "c", queries: ["x"] }, undefined, undefined, ctx);
  assert.equal(seen.length, 2); assert.equal(typeof seen[1].resolveApiKey, "function"); assert.equal(await seen[1].resolveApiKey(), "radius-key");
  await tools.get("fetch_content").execute("f", { url: "https://example.com" }, undefined, undefined, ctx);
  assert.equal(seen.length, 2); // no discovery, no credential resolution
  // Without a model registry (direct 3-arg-style calls) the resolver stays lazy and yields undefined.
  const bare = await tools.get("web_search").execute("f", { query: "y" }, undefined, undefined, { sessionManager: { getSessionId: () => "s2", getBranch: () => [] } });
  assert.equal(bare.structuredContent.status, "complete"); assert.equal(await seen[2].resolveApiKey(), undefined);
});
test("agent profiles and package manifest resolve to the web-search extension", async () => {
  const packageRoot = resolve(new URL("../..", import.meta.url).pathname);
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert.ok(manifest.pi.extensions.includes("./extensions/web-search/index.ts"));
  assert.ok(manifest.scripts.test.includes("tests/web-search/*.test.ts"));
  assert.ok(!JSON.stringify(manifest).includes("perplexity"));
  for (const profile of ["researcher.md", "evidence-auditor.md"]) {
    const source = await readFile(join(packageRoot, "agents", profile), "utf8");
    const declared = source.match(/^subagentOnlyExtensions: (.+)$/m)?.[1];
    assert.ok(declared, `${profile} must declare subagentOnlyExtensions`);
    const resolved = resolve(packageRoot, "agents", declared!.trim());
    assert.equal(resolved, join(packageRoot, "extensions/web-search/index.ts"));
    assert.ok(existsSync(resolved));
    assert.match(source, /Radius/);
    assert.doesNotMatch(source, /recencyFilter \(|domainFilter \(/);
  }
});
const subagentsPath = process.env.PI_SUBAGENTS_PATH ?? join(homedir(), ".pi/agent/npm/node_modules/pi-subagents");
const subagentsEntry = join(subagentsPath, "src/agents/agents.js");
const subagentsPrereq = `set SOF_PI_SUBAGENTS_INTEGRATION=1 with a compatible installed pi-subagents module (entry ${subagentsEntry}); override its location with PI_SUBAGENTS_PATH`;
test("installed pi-subagents discovery resolves package roles/load paths and higher-precedence shadows offline", { skip: process.env.SOF_PI_SUBAGENTS_INTEGRATION === "1" ? false : `opt-in integration smoke skipped (prerequisite: ${subagentsPrereq})` }, async t => {
  if (!existsSync(subagentsEntry)) assert.fail(`pi-subagents integration prerequisite not met: no module at ${subagentsEntry} — ${subagentsPrereq}`);
  let discovery: any;
  try {
    discovery = await import(pathToFileURL(subagentsEntry).href);
  } catch (error) {
    assert.fail(`pi-subagents integration prerequisite not met: ${subagentsEntry} failed to load (${(error as Error)?.message ?? error}) — ${subagentsPrereq}`);
  }
  if (typeof discovery.discoverAgents !== "function" || typeof discovery.clearAgentDiscoveryCache !== "function") {
    assert.fail(`pi-subagents integration prerequisite not met: ${subagentsPath} is not a compatible pi-subagents installation (missing discoverAgents/clearAgentDiscoveryCache exports) — ${subagentsPrereq}`);
  }
  const root = await mkdtemp(join(tmpdir(), "pi-profile-smoke-")); t.after(() => rm(root, { recursive: true, force: true }));
  const user = join(root, "user"), project = join(root, "project");
  await mkdir(join(project, ".pi"), { recursive: true }); await mkdir(join(user, "agents"), { recursive: true });
  const old = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = user;
  t.after(() => { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old; });
  const packageRoot = resolve(new URL("../..", import.meta.url).pathname);
  await writeFile(join(project, ".pi", "settings.json"), JSON.stringify({ packages: [packageRoot] }));
  discovery.clearAgentDiscoveryCache();
  const roles = discovery.discoverAgents(project, "both", undefined, { globalNpmRoot: null });
  const registered = [...(await fixture(t)).tools.keys()];
  for (const name of ["researcher", "evidence-auditor"]) {
    const agent = roles.agents.find((a: any) => a.name === name);
    assert.ok(agent); assert.equal(agent.source, "package");
    assert.deepEqual(agent.extensions, []);
    assert.deepEqual(agent.subagentOnlyExtensions, [join(packageRoot, "extensions/web-search/index.ts")]);
    for (const tool of agent.tools) assert.ok(["read", "write", ...registered].includes(tool), `missing preflight tool ${tool}`);
    assert.doesNotMatch(agent.systemPrompt, /workflow:|confidence: 0/);
  }
  assert.equal(roles.agents.find((a: any) => a.name === "evidence-auditor").defaultContext, "fresh");
  await writeFile(join(user, "agents", "researcher.md"), "---\nname: researcher\ndescription: user fixture\ntools: read\n---\nUser shadow.");
  discovery.clearAgentDiscoveryCache();
  assert.equal(discovery.discoverAgents(project, "both", undefined, { globalNpmRoot: null }).agents.find((a: any) => a.name === "researcher").source, "user");
  await mkdir(join(project, ".pi/agents"), { recursive: true });
  await writeFile(join(project, ".pi/agents/researcher.md"), "---\nname: researcher\ndescription: project fixture\ntools: read\n---\nProject shadow.");
  discovery.clearAgentDiscoveryCache();
  assert.equal(discovery.discoverAgents(project, "both", undefined, { globalNpmRoot: null }).agents.find((a: any) => a.name === "researcher").source, "project");
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert.ok(manifest.pi.extensions.includes("./extensions/web-search/index.ts"));
  assert.ok(manifest.scripts.test.includes("tests/factory/*.test.ts")); assert.ok(manifest.scripts.test.includes("tests/web-search/*.test.ts"));
});
