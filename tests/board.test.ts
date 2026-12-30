import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ActivityReader, summarize } from "../server/activity";
import { boardResolver } from "../server/board";
import { SwarmRuntime } from "../server/runtime";
import { COORDINATOR, newMember, Swarm } from "../server/store";
import { buildSwarmSnapshot, readSwarmStatusSummary, setLiveSummary } from "../server/swarm-engine";
import { SwarmSnapshotSchema } from "../shared/contracts";

const start = Date.now();
const at = (second: number) => new Date(start + second * 1000).toISOString();
const user = { item: { type: "user_message", text: "go" }, timestamp: at(0) };
const call = (name: string, detail: object, second = 1) => ({
  item: { type: "tool_call", callId: "c", name, status: "running", detail },
  timestamp: at(second),
});
const run = (agent: object, entries: object[]) => summarize({ status: "running", ...agent } as any, entries as any, 9);

test("activity comes from the detail type, not from a provider's tool names", () => {
  const cases: [string, object, string][] = [
    ["Bash", { type: "shell", command: "npm test\n" }, "Run npm test"],
    ["view_file", { type: "read", filePath: "/a/b.ts" }, "Read b.ts"],
    ["x", { type: "search", query: "foo" }, "Search foo"],
    ["TodoWrite", { type: "unknown", input: null, output: null }, "TodoWrite"],
    ["mcp__paseo__paseo_swarm_post_message", { type: "unknown", input: null, output: null }, "Posting to the board"],
  ];
  for (const [name, detail, expected] of cases) {
    const summary = run({}, [user, call(name, detail)]);
    assert.deepEqual([summary.activity, summary.activityKind, summary.idle, summary.steps], [expected, "tool", false, 9]);
  }
  assert.equal(run({}, [user, { item: { type: "reasoning", text: "**Reading the spec**\n\nhm" }, timestamp: at(1) }]).activity, "Reading the spec");
  assert.equal(run({}, [call("Bash", { type: "shell", command: "old" }), user]).activity, "", "nothing from the turn before");
  const message = { item: { type: "tool_call", callId: "m", name: "agent_message", agentMessage: {}, detail: { type: "plain_text" } }, timestamp: at(1) };
  assert.equal(run({}, [message]).activity, "", "a message from another agent is not something it does");
});

test("background work counts as busy, and a question, an error, and a prompt show", () => {
  const reply = { item: { type: "assistant_message", text: "Done. Should I push it?" }, timestamp: at(2) };
  const idle = run({ status: "idle" }, [user, reply]);
  assert.deepEqual([idle.idle, idle.replied], [true, true]);
  assert.match(idle.replyAsk, /Should I push it\?/);
  const background = run({ status: "idle", backgroundWork: { count: 1 } }, [user, reply]);
  assert.deepEqual([background.idle, background.background], [false, true]);
  assert.deepEqual(run({ status: "idle", lastError: "429 quota" }, [user]).last, { type: "ERROR_MESSAGE", status: "ERROR", error: "429 quota" });
  assert.equal(run({ pendingPermissions: [{}] }, [user]).activity, "Waiting for your permission");
});

test("a swarm of two providers shows live activity, state, and the model in use", async () => {
  const LEAD = "11111111-1111-4111-8111-111111111111";
  const WORKER = "22222222-2222-4222-8222-222222222222";
  const root = mkdtempSync(path.join(tmpdir(), "board-"));
  const swarm = Swarm.create(LEAD, newMember({ conversation_id: LEAD, role: "coordinator", model: "claude/opus" }), root);
  swarm.members.author = newMember({ conversation_id: WORKER, role: "worker", model: "agy/old" });
  swarm.title = "Two providers";
  swarm.saveMembers();
  swarm.append({ agent: COORDINATOR, kind: "brief", text: "@author write it", mentions: ["author"] });
  swarm.append({ agent: "monitor", kind: "stall", text: "@author [stall] #1 is for you", mentions: ["author"] });

  const sessions: Record<string, any> = {
    [LEAD]: { agent: { status: "idle", provider: "claude", model: "opus" }, entries: [user] },
    [WORKER]: { agent: { status: "running", provider: "agy", model: "neon" }, entries: [...Array(20).fill(user), call("run", { type: "shell", command: "make" })] },
  };
  let reads = 0;
  const paseo = {
    agents: {
      ref: (id: string) => ({
        current: () => null,
        refresh: async () => null,
        timeline: {
          refetch: async ({ limit }: { limit: number }) => {
            assert.ok(limit > 0, "Paseo cuts an unlimited page to 200 entries");
            reads++;
            if (!sessions[id]) throw new Error(`Agent not found: ${id}`);
            const all = (sessions[id]?.entries ?? []).map((entry: object, seqStart: number) => ({ ...entry, seqStart }));
            return { agent: sessions[id].agent, entries: all.slice(-limit), totalCount: all.length };
          },
        },
      }),
    },
  } as any;
  const runtime = new SwarmRuntime(root);
  const resolve = boardResolver(runtime);
  const [target] = await Promise.all([resolve(paseo, WORKER, "live"), resolve(paseo, LEAD, "live")]);
  assert.equal(reads, 2, "simultaneous readers share one read");
  assert.equal(target.swarm?.member, "author");

  const snapshot = SwarmSnapshotSchema.parse(buildSwarmSnapshot(root, LEAD, { viewerMember: "author" }));
  const author = snapshot.members.find((m) => m.name === "author")!;
  assert.deepEqual(
    [snapshot.backend, snapshot.state, author.status, author.activity, author.steps, author.model],
    ["paseo", "running", "working", "Run make", 21, "agy/neon"],
  );
  assert.deepEqual(snapshot.edges.map((edge) => `${edge.from}>${edge.to}`), ["coordinator>author"], "the monitor is no one's peer");

  sessions[WORKER].entries.push(call("run", { type: "read", filePath: "/x/y" }, 3));
  const reader = new ActivityReader();
  await reader.refresh(paseo, runtime.find(LEAD)!, true);
  sessions[WORKER].entries.push(call("run", { type: "shell", command: "make again" }, 4));
  (reader as any).reads.clear();
  await reader.refresh(paseo, runtime.find(LEAD)!, true);
  const later = buildSwarmSnapshot(root, LEAD).members.find((m) => m.name === "author")!;
  assert.deepEqual([later.activity, later.steps], ["Run make again", 23], "counts every entry, not just the page");

  const mine = runtime.find(LEAD)!;
  mine.info.status = "stopped";
  mine.saveInfo();
  const stopped = readSwarmStatusSummary(root, LEAD);
  assert.deepEqual([stopped.state, stopped.swarmId], ["stopped", LEAD]);
  assert.notEqual(buildSwarmSnapshot(root, LEAD, { viewerMember: "author" }).etag, snapshot.etag);
  assert.equal((await resolve(paseo, "33333333-3333-4333-8333-333333333333")).swarm, null);
});

function boardWith(...names: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), "board-"));
  const id = randomUUID();
  const swarm = Swarm.create(id, newMember({ conversation_id: id, role: "coordinator", model: "claude" }), root);
  for (const name of names) {
    swarm.members[name] = newMember({ conversation_id: randomUUID(), role: "worker", model: "agy" });
  }
  swarm.saveMembers();
  return swarm;
}

test("a worker's own post after an unread post does not inflate the panel count", () => {
  const swarm = boardWith("author");
  swarm.append({ agent: COORDINATOR, text: "review notes", mentions: [] });
  swarm.append({ agent: "author", text: "my findings", mentions: [] });
  const snap = buildSwarmSnapshot(swarm.root, swarm.id, { viewerMember: "author" });
  assert.equal(snap.firstUnreadSeq, 1);
  assert.equal(snap.members.find((m) => m.name === "author")!.unread, 1);
});

test("waiting for approval for over ten minutes is not a stuck worker", () => {
  const swarm = boardWith("author");
  const id = swarm.members.author.conversation_id;
  const pending = run({ pendingPermissions: [{}] }, [call("run", { type: "shell", command: "make" }, -900)]);
  setLiveSummary(id, pending);
  const snap = buildSwarmSnapshot(swarm.root, swarm.id);
  assert.equal(snap.members.find((m) => m.name === "author")!.activity, "Waiting for your permission");
  assert.deepEqual(snap.systemAttention, []);
  setLiveSummary(id, null);
});

test("Paseo arrows follow stored recipients, including empty lists and briefs", () => {
  const swarm = boardWith("author", "author-2", "editor");
  swarm.append({ agent: COORDINATOR, kind: "brief", text: "@editor report to @author and @all", mentions: ["editor"] });
  swarm.append({ agent: "editor", text: "@author check `@all`", mentions: ["author"] });
  swarm.append({ agent: "author", text: "Example: `@editor`", mentions: [] });
  const snap = SwarmSnapshotSchema.parse(buildSwarmSnapshot(swarm.root, swarm.id));
  assert.deepEqual(snap.messages.map((m) => [m.mentions, m.all]), [[["editor"], false], [["author"], false], [[], false]]);
  assert.deepEqual(snap.edges.map((e) => [e.from, e.to]), [[COORDINATOR, "editor"], ["editor", "author"]]);
});

test("agy posts without stored recipients still expand groups and broadcasts from text", () => {
  const swarm = boardWith("author-1", "author-2", "editor");
  writeFileSync(path.join(swarm.dir, "swarm.json"), "{}");
  const post = { seq: 1, agent: COORDINATOR, text: "Ask `@author` and @all" };
  writeFileSync(path.join(swarm.dir, "board.jsonl"), JSON.stringify(post) + "\n");
  const snap = SwarmSnapshotSchema.parse(buildSwarmSnapshot(swarm.root, swarm.id));
  assert.equal(snap.backend, "agy");
  assert.deepEqual(snap.messages[0].mentions, ["author-1", "author-2"]);
  assert.equal(snap.messages[0].all, true);
  assert.equal(snap.messages[0].allRecipients, undefined);
  assert.equal(snap.edges.find((e) => e.to === "editor")!.viaAll, 1);
});

test("a broadcast reaches only its original recipients and keeps explicit mentions direct", () => {
  const swarm = boardWith("author", "editor");
  swarm.append({ agent: COORDINATOR, text: "@all read this, @author respond", mentions: ["author", "editor"] });
  swarm.members.later = newMember({ conversation_id: randomUUID(), role: "worker", model: "agy" });
  swarm.saveMembers();
  const snap = SwarmSnapshotSchema.parse(buildSwarmSnapshot(swarm.root, swarm.id));
  assert.deepEqual(snap.edges.map((e) => [e.to, e.direct, e.viaAll]), [["author", 1, 0], ["editor", 0, 1]]);
  assert.equal(snap.messages[0].all, true);
  assert.deepEqual(snap.messages[0].mentions, ["author"]);
  assert.deepEqual(snap.messages[0].allRecipients, ["author", "editor"]);
});
