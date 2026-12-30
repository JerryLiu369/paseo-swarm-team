import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseMentions } from "../server/mentions";
import { recentSetups } from "../client/setups";
import { isBoardRequest } from "../server/permissions";
import { SwarmRuntime } from "../server/runtime";
import { Swarm } from "../server/store";

const MODES = {
  claude: { models: [{ id: "opus" }], defaultModeId: "auto", modes: [{ id: "auto" }, { id: "bypass", isUnattended: true }] },
  agy: { models: [{ id: "flash" }, { id: "neon", isDefault: true }], defaultModeId: "full", modes: [{ id: "default" }, { id: "plan" }, { id: "full", isUnattended: true }] },
  edits: { defaultModeId: "full", modes: [{ id: "default" }, { id: "accept-edits" }, { id: "full", isUnattended: true }] },
  codex: { defaultModeId: "auto", modes: [{ id: "auto" }, { id: "auto-review" }, { id: "full-access", isUnattended: true }] },
  acp: { defaultModeId: "default", modes: [{ id: "default" }, { id: "bypassPermissions" }] },
  bare: { defaultModeId: null, modes: [] },
  opencode: { defaultModeId: null, modes: [{ id: "build" }] },
  restricted: { defaultModeId: "full", modes: [{ id: "plan" }, { id: "full", isUnattended: true }] },
} as Record<string, any>;

/** `projectless` mimics Paseo 0.23, which hides "No project" workspaces and their agents from plugins. */
function setup(coordinator: Record<string, unknown> = {}, projectless = false) {
  const root = mkdtempSync(path.join(tmpdir(), "swarm-"));
  const notices: any[] = [];
  const runtime = new SwarmRuntime(root, { send: async (input) => (notices.push(input), { status: "sent", notificationId: "n" }) });
  const agents = new Map<string, any>();
  const sent: { to: string; text: string; options: any }[] = [];
  const capabilities = { tools: true, disabledTools: [] as string[], appendSystemPrompt: true, mcpServers: true };
  let nextSend: (() => Promise<void>) | undefined;
  const pauseSend = (error?: Error) => {
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    const started = new Promise<void>((resolve) => {
      nextSend = async () => {
        resolve();
        await paused;
        if (error) throw error;
      };
    });
    return { started, resume };
  };
  const open = (id: string) => {
    if (runtime.identify(id, agents.get(id).metadata)) runtime.noteOpen(id, capabilities);
  };
  const ref = (id: string) => ({
    id,
    refresh: async () => (agents.has(id) && !projectless ? { agent: { ...agents.get(id) } } : null),
    timeline: {
      refetch: async () => {
        if (!agents.has(id)) throw new Error(`Agent not found: ${id}`);
        return { agent: { ...agents.get(id) }, entries: [] };
      },
    },
    setMetadata: async (patch: any) => {
      const metadata = { ...agents.get(id).metadata, ...patch };
      for (const key of Object.keys(metadata)) if (metadata[key] === null) delete metadata[key];
      agents.get(id).metadata = metadata;
    },
    reload: async () => open(id),
    send: async (text: string, options: any) => {
      const pause = nextSend;
      nextSend = undefined;
      if (pause) await pause();
      sent.push({ to: id, text, options });
    },
    archive: async () => {
      const agent = agents.get(id);
      if (agent.archiveError) throw agent.archiveError;
      agent.archived = true;
    },
  });
  const paseo = {
    agents: { ref },
    workspaces: {
      ref: (workspace: string | { id: string; workspaceDirectory: string }) => ({
        refresh: async () => (projectless ? null : { workspaceDirectory: "/w" }),
        agents: {
          create: async ({ agentId, config, metadata, parent, title }: any) => {
            const workspaceId = typeof workspace === "string" ? workspace : workspace.id;
            if (projectless && !(workspace as any).workspaceDirectory) throw new Error(`Workspace ${workspaceId} has no available directory`);
            const id = agentId ?? `id-${title}`;
            const [provider, ...model] = config.provider.split("/");
            agents.set(id, { id, provider, model: model.join("/"), currentModeId: config.modeId ?? null, thinkingOptionId: config.thinkingOptionId, options: config.options ?? {}, metadata, parent, workspaceId, cwd: "/w", status: "idle" });
            open(id);
            return ref(id);
          },
        },
      }),
    },
    providers: {
      waitForReady: async () => ({ entries: Object.entries(MODES).map(([provider, m]) => ({ provider, status: "ready", ...m })) }),
      listControls: async ({ provider }: any) => ({ controls: /^(opencode|acp)/.test(provider) ? [{ key: "auto_accept" }] : [] }),
    },
  };
  agents.set("lead", { id: "lead", provider: "claude", model: "opus", thinkingOptionId: "high", currentModeId: "bypass", options: {}, metadata: {}, workspaceId: "ws", cwd: "/w", status: "idle", ...coordinator });
  runtime.attach(paseo as any);
  const who = (name: string) => {
    const id = name === "coordinator" ? "lead" : `id-${name}`;
    const found = runtime.identify(id, agents.get(id).metadata);
    assert.ok(found, `${name} is not a member`);
    return found;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  return { root, runtime, agents, sent, notices, capabilities, who, settle, pauseSend, paseo };
}

async function team(coordinator?: Record<string, unknown>, projectless?: boolean) {
  const s = setup(coordinator, projectless);
  await s.runtime.start("lead", "build it");
  await s.runtime.add(s.who("coordinator"), { name: "author", brief: "write it" });
  await s.runtime.add(s.who("coordinator"), { name: "verifier", brief: "check it, talk to @author" });
  s.sent.length = 0;
  return s;
}

test("mentions skip code, packages, decorators, and mail addresses", () => {
  const names = ["author", "verifier"];
  assert.deepEqual(parseMentions("@verifier check `@nope` and @types/node, a@b.com, @app.route. @author's too", "author", names), { mentions: ["verifier"], unknown: [] });
  assert.deepEqual(parseMentions("@Verifier. @ghost", "author", names), { mentions: ["verifier"], unknown: ["ghost"] });
  assert.deepEqual(parseMentions("@all go", "author", names).mentions, ["verifier"]);
});

test("a worker copies provider, model, thinking, mode, and options", async () => {
  const s = await team({ options: { fast_mode: true } });
  const { provider, model, thinkingOptionId, currentModeId, options, parent, workspaceId } = s.agents.get("id-author");
  assert.deepEqual({ provider, model, thinkingOptionId, currentModeId, options, parent, workspaceId }, { provider: "claude", model: "opus", thinkingOptionId: "high", currentModeId: "bypass", options: { fast_mode: true }, parent: "lead", workspaceId: "ws" });
});

test("a provider alone, or a session without a model, runs on the provider's default model", async () => {
  const s = await team();
  await s.runtime.add(s.who("coordinator"), { name: "gem", brief: "b", model: "agy" });
  const { provider, model } = s.agents.get("id-gem");
  assert.deepEqual({ provider, model }, { provider: "agy", model: "neon" });

  const fresh = setup();
  const id = await fresh.runtime.startNew({ workspaceId: "ws", cwd: "/w", config: { provider: "agy" }, metadata: {}, task: "t" });
  assert.equal(fresh.agents.get(id).model, "neon");

  const unset = await team({ provider: "agy", model: null, currentModeId: "full" });
  assert.equal(unset.agents.get("id-author").model, "neon");
});

test("another provider gets its unattended mode, or auto_accept", async () => {
  const s = await team();
  await s.runtime.add(s.who("coordinator"), { name: "gem", brief: "b", model: "agy/neon" });
  await s.runtime.add(s.who("coordinator"), { name: "open", brief: "b", model: "opencode/com/deepseek" });
  assert.equal(s.agents.get("id-gem").currentModeId, "full");
  assert.deepEqual(s.agents.get("id-open").options, { auto_accept: true });
  assert.equal(s.agents.get("id-open").model, "com/deepseek");
});

test("limited access picks the mode that asks least without lifting limits", async () => {
  const s = await team({ currentModeId: "auto" });
  const add = (name: string, model: string) => s.runtime.add(s.who("coordinator"), { name, brief: "b", model });
  await add("cdx", "codex/m");
  await add("agy", "edits/m");
  await add("open", "opencode/m");
  assert.equal((await add("other", "acp/m")).access, "limited");
  assert.equal(s.agents.get("id-cdx").currentModeId, "auto-review");
  assert.equal(s.agents.get("id-agy").currentModeId, "accept-edits");
  assert.equal(s.agents.get("id-open").currentModeId, null);
  assert.deepEqual(s.agents.get("id-open").options, { auto_accept: false });
  assert.equal(s.agents.get("id-other").currentModeId, null);
});

test("a limited caller cannot give full access, by asking or by a provider's default", async () => {
  const s = await team({ currentModeId: "auto" });
  const add = (input: object) => s.runtime.add(s.who("coordinator"), { name: "x", brief: "b", ...input });
  await assert.rejects(add({ access: "full" }), /cannot give a worker full access/);
  await assert.rejects(add({ model: "restricted/m" }), /restricted has no limited mode/);
  assert.equal(s.agents.has("id-x"), false);
  await add({ access: "limited" });
  assert.equal(s.agents.get("id-x").currentModeId, "auto");
});

test("a caller with full access can limit a worker", async () => {
  const s = await team({ options: { fast_mode: true } });
  const limited = async (name: string, model?: string) => {
    await s.runtime.add(s.who("coordinator"), { name, brief: "b", model, access: "limited" });
    return s.agents.get(`id-${name}`);
  };
  const own = await limited("own");
  assert.deepEqual([own.currentModeId, own.options], ["auto", { fast_mode: true }]);
  await assert.rejects(limited("none", "bare/m"), /bare has no limited mode/);
  await s.runtime.add(s.who("coordinator"), { name: "free", brief: "b", model: "bare/m" });

  const open = await team({ provider: "opencode", model: "m", currentModeId: "build", options: { auto_accept: true } });
  await open.runtime.add(open.who("coordinator"), { name: "x", brief: "b", access: "limited" });
  assert.deepEqual(open.agents.get("id-x").options, { auto_accept: false });
});

test("a bypass mode that Paseo does not mark, or a lifted sandbox, is full access", async () => {
  for (const lead of [
    { provider: "acp", model: "m", currentModeId: "bypassPermissions" },
    { provider: "codex", model: "m", currentModeId: "auto", options: { sandbox_mode: "danger-full-access" } },
  ]) {
    const s = await team(lead);
    await s.runtime.add(s.who("coordinator"), { name: "c", brief: "b", model: "claude/opus" });
    assert.equal(s.agents.get("id-c").currentModeId, "bypass");
  }
});

test("only talking on the board skips approval", () => {
  const ask = (request: object) => isBoardRequest({ id: "1", provider: "p", kind: "tool", name: "other", ...request } as any);
  const wrapped = (toolName: string) => ({ title: "DeferExecuteTool", detail: { type: "unknown", input: { toolName }, output: null } });
  const asked = (tool: string, detail: object = { type: "plain_text", label: "mcp_call" }) => ({ title: `Allow MCP tool ${tool}?`, detail });
  for (const request of [
    asked("paseo/paseo_swarm_post_message"),
    { mcp: { server: "paseo", tool: "paseo_swarm_post_message" } },
    { name: "paseo_paseo_swarm_read_board" },
    { name: "mcp__paseo__paseo_swarm_post_message" },
    wrapped("mcp__paseo__paseo_swarm_post_message"),
  ]) assert.equal(ask(request), true, JSON.stringify(request));
  for (const request of [
    asked("paseo/paseo_swarm"),
    asked("evil/paseo_swarm_post_message"),
    asked("paseo/paseo_swarm_post_message", { type: "shell", command: "x" }),
    { mcp: { server: "paseo", tool: "paseo_swarm" } },
    { mcp: { server: "evil", tool: "paseo_swarm_post_message" }, name: "mcp__paseo__paseo_swarm_post_message" },
    { name: "mcp__evil__paseo_swarm_post_message" },
    { name: "Bash", title: "paseo_swarm_post_message", detail: { type: "shell", command: "paseo_swarm_post_message" } },
    { ...wrapped("mcp__paseo__paseo_swarm_post_message"), title: "Bash" },
    wrapped("mcp__paseo__paseo_swarm"),
    { kind: "plan", name: "paseo_swarm_post_message" },
  ]) assert.equal(ask(request), false, JSON.stringify(request));
});

test("OpenCode with auto_accept counts as unattended", async () => {
  const s = await team({ provider: "opencode", model: "m", currentModeId: "build", options: { auto_accept: true } });
  await s.runtime.add(s.who("coordinator"), { name: "c", brief: "b", model: "claude/opus" });
  assert.equal(s.agents.get("id-c").currentModeId, "bypass");
});

test("a mention wakes an idle member once, with every unread post", async () => {
  const s = await team();
  s.runtime.post(s.who("author"), "a note for nobody");
  s.runtime.post(s.who("author"), "@verifier [done] see #3");
  await s.settle();
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].to, "id-verifier");
  assert.deepEqual(s.sent[0].options, { sourceAgentId: "id-author", activeTurnBehavior: "queue" });
  assert.match(s.sent[0].text, /#3 author[\s\S]*#4 author[\s\S]*Calls you: #4\./);
});

test("a busy member hears when its turn ends, and a brief wakes only its worker", async () => {
  const s = await team();
  const meta = s.agents.get("id-verifier").metadata;
  s.agents.get("id-verifier").status = "running";
  s.runtime.turnStarted("id-verifier", meta);
  s.runtime.post(s.who("author"), "@verifier one");
  s.runtime.post(s.who("author"), "@verifier two");
  await s.settle();
  assert.equal(s.sent.length, 0);
  s.runtime.turnEnded("id-verifier", meta, { kind: "completed" });
  await s.settle();
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].text, /Calls you: #3, #4\./);
});

test("a canceled turn is not restarted, and a failed one is reported", async () => {
  const s = await team();
  const meta = s.agents.get("id-verifier").metadata;
  s.agents.get("id-verifier").status = "running";
  s.runtime.turnStarted("id-verifier", meta);
  s.runtime.post(s.who("author"), "@verifier one");
  await s.settle();
  s.runtime.turnEnded("id-verifier", meta, { kind: "canceled", reason: "user" });
  await s.settle();
  assert.equal(s.sent.length, 0);
  s.runtime.turnEnded("id-verifier", meta, { kind: "failed", error: { message: "quota" } });
  await s.settle();
  assert.deepEqual(s.sent.map((m) => m.to), ["lead"]);
  assert.match(s.sent[0].text, /\[failed\] verifier: quota/);
});

test("long posts are listed, and wake the member once until it reads", async () => {
  const s = await team();
  const meta = s.agents.get("id-verifier").metadata;
  s.runtime.post(s.who("author"), `@verifier ${"x".repeat(9000)}`);
  await s.settle();
  assert.match(s.sent[0].text, /too long to quote/);
  s.runtime.turnEnded("id-verifier", meta, { kind: "completed" });
  await s.settle();
  assert.equal(s.sent.length, 1);
  assert.match(s.runtime.read(s.who("verifier")), /xxxx[\s\S]*End of the board/);
  assert.match(s.runtime.read(s.who("verifier")), /Nothing after/);
});

test("reading ahead does not mark skipped posts as read", async () => {
  const s = await team();
  s.agents.get("id-verifier").status = "running";
  s.runtime.turnStarted("id-verifier", s.agents.get("id-verifier").metadata);
  for (const n of [1, 2, 3]) s.runtime.post(s.who("author"), `@verifier ${n}`);
  s.runtime.read(s.who("verifier"), 4);
  assert.equal(s.who("verifier").swarm.members.verifier.last_read_seq, 2);
});

test("an unread page skips the reader's posts but explicit history includes them", async () => {
  const s = await team();
  s.runtime.post(s.who("author"), "review notes");
  s.runtime.post(s.who("verifier"), "my findings");
  const verifier = s.who("verifier");
  const page = s.runtime.read(verifier);
  assert.match(page, /review notes/);
  assert.doesNotMatch(page, /my findings/);
  assert.equal(verifier.swarm.members.verifier.last_read_seq, 4);
  assert.match(s.runtime.read(verifier, 2), /review notes[\s\S]*my findings/);
});

test("unknown names are refused, and names are never reused", async () => {
  const s = await team();
  assert.throws(() => s.runtime.post(s.who("author"), "@ghost hi"), /@ghost\. Live: coordinator, author, verifier/);
  await s.runtime.kill(s.who("coordinator"), "author");
  await assert.rejects(s.runtime.add(s.who("coordinator"), { name: "author", brief: "b" }), /author-2/);
});

test("a worker manages only its own helpers, which belong to the coordinator in Paseo", async () => {
  const s = await team();
  await s.runtime.add(s.who("author"), { name: "helper", brief: "b" });
  assert.equal(s.agents.get("id-helper").parent, "lead");
  await assert.rejects(s.runtime.kill(s.who("verifier"), "helper"), /only kill workers you added/);
  await s.runtime.kill(s.who("author"), "helper");
  assert.equal(s.agents.get("id-helper").archived, true);
});

test("a failed archive leaves the worker available for a second kill", async () => {
  const s = await team();
  const author = s.agents.get("id-author");
  author.archiveError = new Error("archive failed");
  await assert.rejects(s.runtime.kill(s.who("coordinator"), "author"), /archive failed/);
  assert.equal(Swarm.load("lead", s.root)!.members.author.killed, false);
  delete author.archiveError;
  await s.runtime.kill(s.who("coordinator"), "author");
  assert.equal(author.archived, true);
  assert.equal(Swarm.load("lead", s.root)!.members.author.killed, true);
});

test("stop archives the workers, clears the coordinator, and a restart keeps the board", async () => {
  const s = await team();
  assert.deepEqual(await s.runtime.stop("lead"), ["author", "verifier"]);
  await s.settle();
  assert.deepEqual(s.agents.get("lead").metadata, {});
  assert.equal(s.runtime.identify("id-author", s.agents.get("id-author").metadata), null);
  await s.runtime.start("lead", "again");
  assert.match(s.sent.at(-1)!.text, /ran a swarm in this session before/);
  assert.equal(s.who("coordinator").swarm.head, 2);
});

test("start refuses a busy session and undoes itself without tools", async () => {
  const busy = setup({ status: "running" });
  await assert.rejects(busy.runtime.start("lead", "x"), /busy/);
  const s = setup();
  s.capabilities.tools = false;
  await assert.rejects(s.runtime.start("lead", "x"), /cannot use Paseo tools/);
  assert.deepEqual(s.agents.get("lead").metadata, {});
});

test("without a system prompt, the protocol and a reminder travel in messages", async () => {
  const s = setup();
  s.capabilities.appendSystemPrompt = false;
  await s.runtime.start("lead", "x");
  assert.match(s.sent[0].text, /^<paseo_swarm>/);
  await s.runtime.add(s.who("coordinator"), { name: "author", brief: "b" });
  assert.match(s.sent[1].text, /^<paseo_swarm>\nYou are author/);
  s.runtime.post(s.who("coordinator"), "@author go");
  await s.settle();
  assert.match(s.sent[2].text, /End your turn to wait\.\)$/);
});

test("state survives a plugin restart, in agy's file layout", async () => {
  const s = await team();
  const again = new SwarmRuntime(s.root);
  assert.equal(again.identify("id-author", s.agents.get("id-author").metadata)?.swarm.head, 2);
  const dir = path.join(s.root, "brain/lead/.system_generated/swarm");
  const roster = JSON.parse(readFileSync(path.join(dir, "members.json"), "utf8"));
  assert.equal(roster.members.author.conversation_id, "id-author");
  assert.equal(readFileSync(path.join(dir, "board.jsonl"), "utf8").trim().split("\n").length, 2);
});

test("a torn last line is removed before the next append, preserving complete UTF-8 posts", async () => {
  const s = await team();
  s.runtime.post(s.who("author"), "Review 🐝");
  const board = path.join(s.who("author").swarm.dir, "board.jsonl");
  const before = readFileSync(board);
  appendFileSync(board, Buffer.from('{"seq":4,"text":"🐝').subarray(0, -1));
  const restored = Swarm.load("lead", s.root)!;
  assert.deepEqual(readFileSync(board), before);
  restored.append({ agent: "author", text: "finished", mentions: [] });
  assert.deepEqual(Swarm.load("lead", s.root)!.posts.slice(-2).map((p) => [p.seq, p.text]), [[3, "Review 🐝"], [4, "finished"]]);
});

test("a complete final post missing only its newline survives the next append", async () => {
  const s = await team();
  const board = path.join(s.who("author").swarm.dir, "board.jsonl");
  truncateSync(board, readFileSync(board).length - 1);
  const restored = Swarm.load("lead", s.root)!;
  assert.equal(restored.head, 2);
  restored.append({ agent: "author", text: "finished", mentions: [] });
  assert.equal(Swarm.load("lead", s.root)!.head, 3);
});

test("a corrupt complete board line still fails without modifying the file", async () => {
  const s = await team();
  const board = path.join(s.who("author").swarm.dir, "board.jsonl");
  appendFileSync(board, 'bad line\n{"seq":4');
  const before = readFileSync(board);
  assert.throws(() => Swarm.load("lead", s.root), SyntaxError);
  assert.deepEqual(readFileSync(board), before);
});

/** Everyone's turn has ended; time passes and the check runs. */
async function quiet(s: Awaited<ReturnType<typeof team>>, minutes = 3) {
  const later = s.runtime.now() + minutes * 60_000 + 1;
  s.runtime.now = () => later;
  await s.runtime.checkStalls();
  await s.settle();
}

test("a worker that ignores a call is reminded once, then the coordinator hears, then the user", async () => {
  const s = await team();
  s.runtime.post(s.who("author"), "@verifier [done] check #1");
  s.runtime.post(s.who("verifier"), "@author [fix] one bug");
  s.runtime.post(s.who("author"), "@verifier fixed");
  await s.settle();
  s.sent.length = 0;
  await s.runtime.checkStalls();
  assert.equal(s.sent.length, 0, "three minutes have not passed");

  await quiet(s);
  assert.equal(s.sent[0].to, "id-verifier");
  assert.equal(s.sent[0].options.sourceAgentId, "lead");
  assert.match(s.sent[0].text, /monitor.*@verifier \[stall\] #5 is for you/);

  await quiet(s);
  assert.equal(s.sent[1].to, "lead");
  assert.notEqual(s.sent[1].options.sourceAgentId, "lead", "a message must not come from its recipient");
  assert.match(s.sent[1].text, /@coordinator \[stall\].*verifier was called in #5 and has not posted, even after a reminder/);

  await quiet(s);
  assert.equal(s.sent.length, 3);
  await quiet(s);
  await quiet(s);
  assert.equal(s.sent.length, 3, "three reminders at most");
  assert.equal(s.notices.length, 1);
  assert.deepEqual(s.notices[0].open, { type: "agent", agentId: "lead" });

  s.runtime.post(s.who("author"), "@verifier again");
  await s.settle();
  s.sent.length = 0;
  await quiet(s);
  assert.equal(s.sent.length, 1, "a new post starts over");
});

test("a result that named nobody goes to the coordinator", async () => {
  const s = await team();
  s.runtime.post(s.who("author"), "finished");
  s.runtime.post(s.who("verifier"), "all fine");
  await quiet(s);
  assert.deepEqual(s.sent.map((m) => m.to), ["lead"]);
  assert.match(s.sent[0].text, /#3 \(author\), #4 \(verifier\) named nobody/);
});

test("no stall while someone works, has background work, or the user must act", async () => {
  const s = await team();
  const author = s.agents.get("id-author");
  s.runtime.turnStarted("id-author", author.metadata);
  await quiet(s);
  s.runtime.turnEnded("id-author", author.metadata, { kind: "completed" });
  for (const state of [{ backgroundWork: { count: 1 } }, { pendingPermissions: [{}] }, { status: "running" }]) {
    Object.assign(author, state);
    await quiet(s);
    Object.assign(author, { backgroundWork: undefined, pendingPermissions: [], status: "idle" });
  }
  for (const phase of ["waiting_user", "done"] as const) {
    s.runtime.setPlan(s.who("coordinator"), { phase });
    await quiet(s);
  }
  assert.equal(s.sent.length, 0);
  // The next turn hands out work, so the job goes on even if the coordinator does not say so.
  s.runtime.turnEnded("lead", s.agents.get("lead").metadata, { kind: "completed" });
  s.runtime.post(s.who("coordinator"), "@author one more");
  assert.equal(s.who("coordinator").swarm.info.phase, "working");
});

test("a worker the user interrupted is not restarted by the stall check", async () => {
  const s = await team();
  const meta = s.agents.get("id-author").metadata;
  s.runtime.post(s.who("verifier"), "ready");
  s.runtime.turnStarted("id-author", meta);
  s.runtime.turnEnded("id-author", meta, { kind: "canceled", reason: "user" });
  await quiet(s);
  assert.deepEqual(s.sent.map((m) => m.to), ["lead"]);
  assert.match(s.sent[0].text, /author was called in #1, but the user interrupted its turn/);
});

test("a restart delivers calls that were missed", async () => {
  const s = await team();
  s.agents.get("id-verifier").status = "running";
  s.runtime.turnStarted("id-verifier", s.agents.get("id-verifier").metadata);
  s.runtime.post(s.who("author"), "@verifier look");
  await s.settle();
  assert.equal(s.sent.length, 0);
  s.agents.get("id-verifier").status = "idle";
  const again = new SwarmRuntime(s.root);
  again.attach(s.paseo as any);
  await s.settle();
  assert.deepEqual(s.sent.map((m) => m.to), ["id-verifier"]);
  again.dispose();
});

for (const outcome of [
  { kind: "canceled", reason: "user" },
  { kind: "failed", error: { message: "quota" } },
] as const) {
  test(`a stall reminder cannot restart a coordinator whose turn was ${outcome.kind}`, async () => {
    const s = await team();
    const meta = s.agents.get("lead").metadata;
    s.runtime.turnStarted("lead", meta);
    s.runtime.post(s.who("author"), "draft ready");
    s.runtime.post(s.who("verifier"), "review complete");
    s.runtime.turnEnded("lead", meta, outcome);
    await quiet(s);
    assert.equal(s.sent.length, 0);
    assert.equal(s.who("coordinator").swarm.head, 4);

    s.runtime.post(s.who("verifier"), "@coordinator please resume");
    await s.settle();
    assert.deepEqual(s.sent.map((m) => m.to), ["lead"]);
    assert.match(s.sent[0].text, /draft ready[\s\S]*review complete[\s\S]*please resume/);
  });

  test(`a restart does not retry calls pending when a turn was ${outcome.kind}`, async () => {
    const s = await team();
    const worker = s.agents.get("id-verifier");
    worker.status = "running";
    s.runtime.turnStarted(worker.id, worker.metadata);
    s.runtime.post(s.who("author"), "@verifier check this");
    await s.settle();
    worker.status = "idle";
    s.runtime.turnEnded(worker.id, worker.metadata, outcome);
    await s.settle();
    s.runtime.dispose();
    s.sent.length = 0;
    const again = new SwarmRuntime(s.root);
    again.attach(s.paseo as any);
    await s.settle();
    assert.equal(s.sent.length, 0);
    const lead = again.identify("lead", s.agents.get("lead").metadata)!;
    again.post(lead, "@verifier continue");
    await s.settle();
    assert.deepEqual(s.sent.map((m) => m.to), [worker.id]);
    assert.match(s.sent[0].text, /check this[\s\S]*continue/);
    again.dispose();
  });
}

test("a restart during send recovers the mention from disk", async () => {
  const s = await team();
  const send = s.pauseSend();
  s.runtime.post(s.who("author"), "@verifier check the diff");
  await send.started;
  const again = new SwarmRuntime(s.root);
  again.attach(s.paseo as any);
  await s.settle();
  assert.deepEqual(s.sent.map((m) => m.to), ["id-verifier"]);
  assert.match(s.sent[0].text, /check the diff/);
  assert.equal(Swarm.load("lead", s.root)!.members.verifier.last_read_seq, 3);
  again.dispose();
  send.resume();
});

test("a restart during add recovers the brief and protocol without older posts", async () => {
  const s = await team();
  s.capabilities.appendSystemPrompt = false;
  s.runtime.post(s.who("author"), "old news");
  const send = s.pauseSend();
  const adding = s.runtime.add(s.who("coordinator"), { name: "editor", brief: "proofread it" });
  await send.started;
  const again = new SwarmRuntime(s.root);
  again.attach(s.paseo as any);
  await s.settle();
  assert.deepEqual(s.sent.map((m) => m.to), ["id-editor"]);
  assert.match(s.sent[0].text, /^<paseo_swarm>\nYou are editor[\s\S]*proofread it/);
  assert.doesNotMatch(s.sent[0].text, /old news/);
  again.dispose();
  send.resume();
  await adding;
});

test("mentions during add wait for the brief and do not repeat it", async () => {
  const s = await team();
  const send = s.pauseSend();
  const adding = s.runtime.add(s.who("coordinator"), { name: "editor", brief: "proofread it" });
  await send.started;
  s.runtime.post(s.who("author"), "@editor new draft");
  await s.settle();
  assert.equal(s.sent.length, 0);
  send.resume();
  await adding;
  await s.settle();
  assert.equal(s.sent.length, 2);
  assert.match(s.sent[0].text, /proofread it/);
  assert.match(s.sent[1].text, /new draft/);
  assert.doesNotMatch(s.sent[1].text, /proofread it/);
});

for (const failed of [false, true]) {
  test(`a ${failed ? "failed" : "successful"} send cannot undo a later read and post`, async (t) => {
    const s = await team();
    if (failed) t.mock.method(console, "error", () => {});
    const send = s.pauseSend(failed ? new Error("send failed") : undefined);
    s.runtime.post(s.who("author"), "@verifier check");
    await send.started;
    s.runtime.post(s.who("author"), "more details");
    s.runtime.read(s.who("verifier"));
    s.runtime.post(s.who("verifier"), "checked");
    send.resume();
    await s.settle();
    const member = Swarm.load("lead", s.root)!.members.verifier;
    assert.deepEqual([member.last_read_seq, member.last_nudged_seq], [5, failed ? 2 : 3]);
  });
}

test("a new session opens as the coordinator, without a reopen", async () => {
  const s = setup();
  const config = { provider: "claude/opus", modeId: "bypass", thinkingOptionId: "high" };
  const id = await s.runtime.startNew({ workspaceId: "ws", cwd: "/w", config, metadata: { "linear.issue": "A-1" }, task: "build it" });
  const agent = s.agents.get(id);
  assert.deepEqual([agent.model, agent.currentModeId, agent.workspaceId], ["opus", "bypass", "ws"]);
  assert.deepEqual(agent.metadata, { "linear.issue": "A-1", "swarm.id": id, "swarm.name": "coordinator" });
  assert.deepEqual(s.sent, [{ to: id, text: "Run this as a swarm. You are the coordinator.\n\nbuild it", options: { activeTurnBehavior: "queue" } }]);
  const caller = s.runtime.identify(id, agent.metadata)!;
  await s.runtime.add(caller, { name: "author", brief: "write it" });
  assert.equal(s.agents.get("id-author").parent, id);
});

test("a new session that cannot use the tools leaves nothing behind", async () => {
  const s = setup();
  s.capabilities.tools = false;
  await assert.rejects(s.runtime.startNew({ workspaceId: "ws", cwd: "/w", config: { provider: "claude" }, metadata: {}, task: "x" }), /cannot use Paseo tools/);
  assert.deepEqual(readdirSync(path.join(s.root, "brain")), []);
  assert.equal([...s.agents.values()].at(-1).archived, true);
});

test("a swarm runs in a workspace without a project", async () => {
  const s = await team({}, true);
  assert.equal(s.agents.get("id-author").workspaceId, "ws");
  s.runtime.post(s.who("author"), "@verifier look");
  await s.settle();
  assert.deepEqual(s.sent.map((m) => m.to), ["id-verifier"]);
  const { members } = await s.runtime.status(s.who("coordinator"));
  assert.deepEqual(members.map((m) => m.state), ["waiting", "waiting", "waiting"]);
  assert.deepEqual(await s.runtime.stop("lead"), ["author", "verifier"]);

  const id = await s.runtime.startNew({ workspaceId: "ws", cwd: "/w", config: { provider: "claude" }, metadata: {}, task: "x" });
  assert.equal(s.agents.get(id).workspaceId, "ws");
  await assert.rejects(s.runtime.start("gone", "x"), /Agent gone no longer exists/);
});

test("a restart does not bring back members archived while the plugin was off", async () => {
  const s = await team();
  s.agents.get("id-verifier").status = "running";
  s.runtime.post(s.who("author"), "@verifier look");
  await s.settle();
  s.runtime.dispose();
  Object.assign(s.agents.get("id-verifier"), { status: "closed", archivedAt: "2026-01-01" });
  const again = new SwarmRuntime(s.root);
  again.attach(s.paseo as any);
  await s.settle();
  assert.equal(s.sent.length, 0);
  assert.deepEqual(again.swarm("lead")!.live().map(([name]) => name), ["coordinator", "author"]);
  again.dispose();

  s.agents.get("lead").archivedAt = "2026-01-01";
  const last = new SwarmRuntime(s.root);
  last.attach(s.paseo as any);
  await s.settle();
  assert.equal(last.swarm("lead")!.running, false);
  assert.equal(s.agents.get("id-author").archived, true);
  last.dispose();
});

test("a swarm ID is never a path", () => {
  assert.equal(setup().runtime.swarm("../elsewhere"), null);
});

test("setups to choose from: the picked one, then recent ones without repeats", () => {
  const agent = (model: string, lastUserMessageAt: string | null) =>
    ({ provider: "pi", model, currentModeId: null, thinkingOptionId: "low", options: {}, createdAt: "2026-01-01", lastUserMessageAt }) as any;
  const picked = { provider: "claude", model: "opus", mode: "auto", thinking: null, options: {}, metadata: {} };
  const agents = [agent("a", "2026-01-02"), agent("b", "2026-01-04"), agent("a", "2026-01-03"), agent("c", null)];
  assert.deepEqual(recentSetups(agents, picked).map(({ model }) => model), ["opus", "b", "a", "c"]);
  assert.deepEqual(recentSetups(agents, null).map(({ model }) => model), ["b", "a", "c"]);
});
