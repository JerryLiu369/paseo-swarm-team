import type { PluginNotifications, PluginSessionOpenRequest, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { PaseoAgent, PaseoAgentConfig, PaseoAgentCreateOptions, PaseoAgentHandle, PaseoApi } from "./sdk";
import { isBusy, modelLabel } from "./activity";
import { createAgentIn, fetchAgent } from "./agents";
import { type Access, resolveLaunch, withDefaultModel } from "./launch";
import { parseMentions } from "./mentions";
import { coordinatorProtocol, usageReminder, workerProtocol } from "./protocol";
import { diagnoseStall, MAX_REMINDERS, MONITOR, reminders, STALL_MS } from "./stall";
import { COORDINATOR, DATA_ROOT, type Member, newMember, type Plan, type Post, Swarm, type SwarmPhase } from "./store";

const ID_KEY = "swarm.id";
const NAME_KEY = "swarm.name";
const START_PROMPT = "Run this as a swarm. You are the coordinator.";
const TOOL_NAMES = ["paseo_swarm", "paseo_swarm_post_message", "paseo_swarm_read_board"];
const RESERVED = ["all", COORDINATOR, MONITOR, "narrator"];
/** Longer than this, a wake-up lists the posts instead of quoting them. */
const INLINE_LIMIT = 8_000;
const PAGE_LIMIT = 40_000;
const BUSY_RECHECK_MS = 1_000;
const STALL_CHECK_MS = 30_000;

type Capabilities = PluginSessionOpenRequest["capabilities"];

export interface Caller {
  swarm: Swarm;
  name: string;
}

/** Moves a member's cursors forward. It may have read or posted while a message was on its way. */
function advance(member: Member, nudged: number, read: number) {
  member.last_nudged_seq = Math.max(member.last_nudged_seq, nudged);
  member.last_read_seq = Math.max(member.last_read_seq, read);
}

export class SwarmRuntime {
  private paseo: PaseoApi | null = null;
  private readonly swarms = new Map<string, Swarm>();
  private readonly capabilities = new Map<string, Capabilities>();
  /** Agents with a turn in progress, from the turn hooks. */
  private readonly turns = new Set<string>();
  private readonly adding = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly rings = new Map<string, Promise<void>>();
  private readonly quietSince = new Map<string, number>();
  /** Swarms whose coordinator set the phase in its current turn. */
  private readonly phaseSet = new Set<string>();
  private indexed = false;
  private stallTimer: NodeJS.Timeout | null = null;

  now = () => Date.now();

  constructor(
    private readonly root = DATA_ROOT,
    private readonly notifications?: PluginNotifications,
  ) {}

  /**
   * Called when a hook, tool, or RPC first runs. Earlier, Paseo has not registered the hooks that give
   * members their tools. `paseo` must be the plugin's own connection: an RPC's closes when it returns.
   */
  attach(paseo: PaseoApi) {
    const first = !this.paseo;
    this.paseo = paseo;
    if (!first) return;
    this.stallTimer = setInterval(() => void this.checkStalls(), STALL_CHECK_MS);
    this.stallTimer.unref();
    void this.restore();
  }

  dispose() {
    if (this.stallTimer) clearInterval(this.stallTimer);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  /** After a restart: picks up turns still in progress and delivers calls that were missed. */
  private async restore() {
    for (const swarm of this.all().filter((s) => s.running)) {
      for (const [name, member] of swarm.live()) {
        const agent = await this.agent(member.conversation_id).catch(() => null);
        // Archived while the plugin was off. A message would bring the session back.
        if (agent?.archivedAt) {
          if (name !== COORDINATOR) {
            this.markKilled(swarm, name);
            continue;
          }
          await this.stop(swarm.id).catch((error) => console.error(error));
          break;
        }
        if (agent && isBusy(agent)) this.turns.add(member.conversation_id);
        this.ring(swarm, name);
      }
    }
  }

  private all(): Swarm[] {
    if (!this.indexed) {
      this.indexed = true;
      let ids: string[] = [];
      try {
        ids = readdirSync(path.join(this.root, "brain"));
      } catch {
        // No swarm was ever started here.
      }
      for (const id of ids) {
        try {
          this.swarm(id);
        } catch (error) {
          console.error(`Could not load swarm ${id}`, error);
        }
      }
    }
    return [...this.swarms.values()];
  }

  /** The swarm an agent coordinates or works in, including stopped ones. */
  find(agentId: string): Swarm | null {
    const all = this.all();
    return this.swarms.get(agentId) ?? all.find((swarm) => swarm.nameOf(agentId)) ?? null;
  }

  private get sdk(): PaseoApi {
    if (!this.paseo) throw new Error("Paseo is not connected yet. Try again.");
    return this.paseo;
  }

  swarm(id: string): Swarm | null {
    if (path.basename(id) !== id) return null;
    let swarm = this.swarms.get(id) ?? null;
    if (!swarm && (swarm = Swarm.load(id, this.root))) this.swarms.set(id, swarm);
    return swarm;
  }

  /** Who an agent is, from its metadata. Null for ordinary sessions and for swarms that ended. */
  identify(agentId: string, metadata: Readonly<Record<string, unknown>>): Caller | null {
    const id = metadata[ID_KEY];
    const name = metadata[NAME_KEY];
    if (typeof id !== "string" || typeof name !== "string") return null;
    const swarm = this.swarm(id);
    if (!swarm?.running) return null;
    const member = swarm.members[name];
    // A worker opens before it joins the roster. A copy of a member's session is not that member.
    if (member ? member.killed || member.conversation_id !== agentId : !this.adding.has(`${id}/${name}`)) return null;
    return { swarm, name };
  }

  // --- Sessions -----------------------------------------------------------------------------

  noteOpen(agentId: string, capabilities: Capabilities) {
    this.capabilities.set(agentId, capabilities);
  }

  protocolFor(name: string, agentId: string) {
    return name === COORDINATOR ? coordinatorProtocol() : workerProtocol(name, `${this.root}/brain/${agentId}/`);
  }

  private requireTools(agentId: string, provider: string) {
    const capabilities = this.capabilities.get(agentId);
    if (capabilities?.tools && !TOOL_NAMES.some((name) => capabilities.disabledTools.includes(name))) return capabilities;
    throw new Error(
      `This ${provider} session cannot use Paseo tools, which a swarm needs. Turn on Paseo tools for the host and for ${provider} in Settings. The provider must also support HTTP MCP servers.`,
    );
  }

  private async agent(id: string): Promise<PaseoAgent> {
    const agent = await fetchAgent(this.sdk, id);
    if (!agent) throw new Error(`Agent ${id} no longer exists.`);
    return agent;
  }

  // --- Start and stop -----------------------------------------------------------------------

  async start(agentId: string, task: string) {
    const handle = this.sdk.agents.ref(agentId);
    const agent = await this.agent(agentId);
    const current = this.identify(agentId, agent.metadata ?? {});
    if (current && current.name !== COORDINATOR) {
      throw new Error(`This session is ${current.name}, a worker in a swarm. Start a swarm from another session.`);
    }
    if (current) {
      await handle.send(task, { activeTurnBehavior: "queue" });
      return;
    }

    // Starting reopens the session, which would cut off anything still running in it.
    if (agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions?.length) {
      throw new Error("This session is busy. Start the swarm when its turn has ended.");
    }
    if (agent.backgroundWork?.count) {
      throw new Error("This session still has background tasks. Start the swarm when they have finished.");
    }

    const label = modelLabel(agent);
    const existing = this.swarm(agentId);
    const swarm =
      existing ??
      Swarm.create(agentId, newMember({ conversation_id: agentId, role: "coordinator", model: label }), this.root);
    this.swarms.set(agentId, swarm);
    Object.assign(swarm.info, { status: "running", phase: "working" });
    swarm.saveInfo();
    this.touch(swarm);
    try {
      await handle.setMetadata({ [ID_KEY]: agentId, [NAME_KEY]: COORDINATOR });
      await handle.reload();
      const again = existing
        ? "You ran a swarm in this session before. Its board is still there; its workers are gone, so add new ones under new names.\n\n"
        : "";
      await this.launch(swarm, handle, agent.provider, `${again}${START_PROMPT}\n\n${task}`);
    } catch (error) {
      swarm.info.status = "stopped";
      swarm.saveInfo();
      await handle.setMetadata({ [ID_KEY]: null, [NAME_KEY]: null }).catch(() => {});
      throw error;
    }
  }

  /**
   * Starts a swarm in a session it creates. The session opens as the coordinator from the start:
   * some providers cannot reopen a session that never had a message.
   */
  async startNew(input: {
    workspaceId: string;
    /** The workspace's directory. */
    cwd: string;
    config: PaseoAgentConfig;
    metadata: NonNullable<PaseoAgentCreateOptions["metadata"]>;
    task: string;
  }): Promise<string> {
    const { workspaceId, cwd, metadata, task } = input;
    const config = await withDefaultModel(this.sdk, input.config, cwd);
    const agentId = randomUUID();
    const swarm = Swarm.create(
      agentId,
      newMember({ conversation_id: agentId, role: "coordinator", model: config.provider }),
      this.root,
    );
    this.swarms.set(agentId, swarm);
    this.touch(swarm);
    let handle: PaseoAgentHandle | null = null;
    try {
      handle = await createAgentIn(this.sdk, { workspaceId, cwd }, {
        agentId,
        config,
        metadata: { ...metadata, [ID_KEY]: agentId, [NAME_KEY]: COORDINATOR },
      });
      await this.launch(swarm, handle, config.provider, `${START_PROMPT}\n\n${task}`);
      return agentId;
    } catch (error) {
      this.swarms.delete(agentId);
      rmSync(path.join(this.root, "brain", agentId), { recursive: true, force: true });
      await handle?.archive().catch(() => {});
      throw error;
    }
  }

  private async launch(swarm: Swarm, handle: PaseoAgentHandle, provider: string, text: string) {
    const { appendSystemPrompt } = this.requireTools(handle.id, provider);
    swarm.members[COORDINATOR].protocol_in_message = !appendSystemPrompt;
    swarm.saveMembers();
    const protocol = appendSystemPrompt ? "" : `${this.protocolFor(COORDINATOR, handle.id)}\n\n`;
    await handle.send(`${protocol}${text}`, { activeTurnBehavior: "queue" });
  }

  /** Ends the swarm: archives every worker and keeps the board, workspaces, and files. */
  async stop(swarmId: string): Promise<string[]> {
    const swarm = this.swarm(swarmId);
    if (!swarm) throw new Error("No such swarm.");
    swarm.info.status = "stopped";
    swarm.saveInfo();
    const workers = swarm.live().filter(([name]) => name !== COORDINATOR);
    const results = await Promise.allSettled(workers.map(([name]) => this.archive(swarm, name)));
    // Not awaited: this can run inside the coordinator's own turn.
    void this.sdk.agents
      .ref(swarmId)
      .setMetadata({ [ID_KEY]: null, [NAME_KEY]: null })
      .catch((error) => console.error("Could not clear the coordinator's metadata", error));
    const failed = workers.filter((_, index) => results[index].status === "rejected").map(([name]) => name);
    if (failed.length > 0) throw new Error(`The swarm is stopped, but these workers could not be archived: ${failed.join(", ")}`);
    return workers.map(([name]) => name);
  }

  /** Stopping the swarm or abandoning a failed add removes the worker even if cleanup fails. */
  private async archive(swarm: Swarm, name: string) {
    const member = swarm.members[name];
    this.markKilled(swarm, name);
    await this.sdk.agents.ref(member.conversation_id).archive();
  }

  private markKilled(swarm: Swarm, name: string) {
    Object.assign(swarm.members[name], { killed: true, desired_state: "KILLED", phase: "KILLED" });
    swarm.saveMembers();
  }

  // --- Roster -------------------------------------------------------------------------------

  async add(
    { swarm, name: adder }: Caller,
    input: { name: string; brief: string; model?: string; thinking?: string; access?: Access; workspaceId?: string },
  ) {
    const { name, brief } = input;
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) {
      throw new Error(`"${name}" is not a valid name. Use up to 32 lowercase letters, digits, and hyphens, starting with a letter.`);
    }
    if (RESERVED.includes(name)) throw new Error(`"${name}" is reserved.`);
    const key = `${swarm.id}/${name}`;
    if (swarm.members[name] || this.adding.has(key)) {
      throw new Error(`"${name}" was already used in this swarm. Pick another name, such as "${name}-2".`);
    }
    this.adding.add(key);
    try {
      const [coordinator, caller] = await Promise.all([
        this.agent(swarm.id),
        this.agent(swarm.members[adder].conversation_id),
      ]);
      const launch = await resolveLaunch(this.sdk, { coordinator, caller, ...input });
      const workspaceId = input.workspaceId ?? caller.workspaceId ?? coordinator.workspaceId;
      if (!workspaceId) throw new Error("The coordinator has no workspace to add workers to.");
      // Always the coordinator's child: archiving a worker must not take its helpers with it.
      const handle = await createAgentIn(this.sdk, { workspaceId, cwd: caller.cwd }, {
        config: launch.config,
        parent: swarm.id,
        title: name,
        metadata: { [ID_KEY]: swarm.id, [NAME_KEY]: name },
      });
      let capabilities: Capabilities;
      try {
        capabilities = this.requireTools(handle.id, launch.label);
        if (!swarm.running) throw new Error("The swarm was stopped.");
      } catch (error) {
        await handle.archive().catch(() => {});
        throw error;
      }

      swarm.members[name] = newMember({
        conversation_id: handle.id,
        role: "worker",
        model: launch.label,
        workspace_mode: workspaceId === coordinator.workspaceId ? "inherit" : "share",
        added_by: adder,
        // Only its brief is unread. A crash before the first message leaves it so, and the restart delivers it.
        last_read_seq: swarm.head,
        last_nudged_seq: swarm.head,
        ...(capabilities.appendSystemPrompt ? {} : { protocol_in_message: true }),
      });
      const post = this.append(swarm, { agent: adder, kind: "brief", text: `@${name} ${brief}`, mentions: [name] });
      swarm.saveMembers();

      const protocol = capabilities.appendSystemPrompt ? "" : `${this.protocolFor(name, handle.id)}\n\n`;
      try {
        await handle.send(`${protocol}You are ${name}. Your brief from ${adder} (#${post.seq}):\n\n${brief}`, {
          sourceAgentId: swarm.members[adder].conversation_id,
          activeTurnBehavior: "queue",
        });
      } catch (error) {
        await this.archive(swarm, name).catch(() => {});
        throw error;
      }
      advance(swarm.members[name], post.seq, post.seq);
      swarm.saveMembers();
      const opened = await this.agent(handle.id);
      return {
        name,
        agentId: handle.id,
        seq: post.seq,
        runsOn: [launch.label, opened.thinkingOptionId ?? undefined].filter(Boolean).join(" · "),
        access: launch.access,
        mode: opened.currentModeId ?? undefined,
      };
    } finally {
      this.adding.delete(key);
      // Calls that came in while its brief was being sent.
      if (swarm.members[name]) this.ring(swarm, name);
    }
  }

  async kill({ swarm, name: caller }: Caller, name: string) {
    const member = swarm.members[name];
    if (!member || member.killed) throw new Error(`No live member is called "${name}". Live: ${this.liveNames(swarm)}`);
    if (name === COORDINATOR) throw new Error("The coordinator cannot be killed. Use stop to end the swarm.");
    if (caller !== COORDINATOR && member.added_by !== caller) {
      throw new Error(`You can only kill workers you added. ${name} was added by ${member.added_by}.`);
    }
    // A failed kill can be retried. The archive hook may already have updated the roster.
    await this.sdk.agents.ref(member.conversation_id).archive();
    if (!member.killed) this.markKilled(swarm, name);
  }

  setPlan(
    { swarm, name }: Caller,
    input: { title?: string; phase?: SwarmPhase; goal?: Plan["goal"]; tasks?: Plan["tasks"]; threads?: Plan["threads"] },
  ) {
    if (name !== COORDINATOR) throw new Error("The plan belongs to the coordinator.");
    const { title, phase, goal, tasks, threads } = input;
    if (title) {
      swarm.title = title;
      swarm.saveMembers();
    }
    if (phase) {
      this.phaseSet.add(swarm.id);
      this.setPhase(swarm, phase);
    }
    if (goal || tasks || threads) {
      swarm.savePlan({
        ...swarm.loadPlan(),
        ...(goal ? { goal } : {}),
        ...(tasks ? { tasks } : {}),
        ...(threads ? { threads } : {}),
      });
    }
  }

  private setPhase(swarm: Swarm, phase: SwarmPhase) {
    if (swarm.info.phase === phase) return;
    swarm.info.phase = phase;
    swarm.saveInfo();
    this.touch(swarm);
  }

  async status({ swarm }: Caller) {
    const rows = await Promise.all(
      Object.entries(swarm.members).map(async ([name, member]) => {
        const lastPost = swarm.posts.findLast((post) => post.agent === name)?.seq;
        const shared = { name, agentId: member.conversation_id, addedBy: member.added_by, lastPost: lastPost ?? null };
        if (member.killed) return { ...shared, state: "killed" };
        const agent = await this.agent(member.conversation_id).catch(() => null);
        return {
          ...shared,
          state: !agent || agent.status === "closed" ? "stopped" : isBusy(agent) ? "working" : "waiting",
          runsOn: agent
            ? [modelLabel(agent), agent.thinkingOptionId].filter(Boolean).join(" · ")
            : member.model,
          workspaceId: agent?.workspaceId ?? undefined,
          read: member.last_read_seq,
          ...(agent?.pendingPermissions?.length ? { blockedOn: "a permission prompt the user must answer" } : {}),
          ...(agent?.lastError ? { lastError: agent.lastError } : {}),
        };
      }),
    );
    return { title: swarm.title, phase: swarm.info.phase, boardHead: swarm.head, members: rows };
  }

  // --- Board --------------------------------------------------------------------------------

  post({ swarm, name }: Caller, text: string) {
    const live = swarm.live().map(([member]) => member);
    const { mentions, unknown } = parseMentions(text, name, live);
    if (unknown.length > 0) {
      throw new Error(
        `Not posted. No live member is called ${unknown.map((n) => `@${n}`).join(", ")}. Live: ${this.liveNames(swarm)}, or @all. Put code such as @decorator in backticks.`,
      );
    }
    const post = this.append(swarm, { agent: name, text, mentions });
    for (const mention of mentions) this.ring(swarm, mention);
    const unread = swarm.unread(name).map((p) => `#${p.seq}`);
    return [
      `Posted #${post.seq}.`,
      mentions.length > 0 ? `Calls ${mentions.join(", ")}.` : "It names nobody, so it wakes nobody.",
      unread.length > 0 ? `You have unread posts: ${unread.join(", ")}.` : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  /** Reads a page. Without `since`, it reads what the caller has not read yet. */
  read({ swarm, name }: Caller, since?: number) {
    const member = swarm.members[name];
    const from = since ?? member.last_read_seq;
    const page: string[] = [];
    let size = 0;
    let last = from;
    for (const post of swarm.posts) {
      if (post.seq <= from) continue;
      if (since === undefined && post.agent === name) {
        last = post.seq;
        continue;
      }
      const text = render(post);
      if (page.length > 0 && size + text.length > PAGE_LIMIT) break;
      page.push(text);
      size += text.length;
      last = post.seq;
    }
    // Skipping ahead does not mark what was skipped as read.
    if (from <= member.last_read_seq && last > member.last_read_seq) {
      member.last_read_seq = last;
      swarm.saveMembers();
    }
    if (page.length === 0) return `Nothing after #${from}. The board ends at #${swarm.head}.`;
    return `${page.join("\n\n")}\n\n${last < swarm.head ? `More: read again with since: ${last}.` : `End of the board (#${last}).`}`;
  }

  /** Every post goes through here: it restarts the stall clock. */
  private append(swarm: Swarm, input: Omit<Post, "seq" | "time">): Post {
    const post = swarm.append(input);
    this.touch(swarm);
    // Handing out work means the job goes on. The coordinator often forgets to say so.
    const handsOut = post.agent === COORDINATOR ? post.mentions.length > 0 : post.kind === "brief";
    if (handsOut && !this.phaseSet.has(swarm.id)) this.setPhase(swarm, "working");
    return post;
  }

  private notify(swarm: Swarm, title: string, body: string) {
    void this.notifications
      ?.send({
        title: swarm.title ? `${title}: ${swarm.title}` : title,
        body,
        key: `${swarm.id}:${swarm.head}`,
        open: { type: "agent", agentId: swarm.id },
      })
      .catch((error) => console.error("Could not notify", error));
  }

  private liveNames(swarm: Swarm) {
    return swarm.live().map(([name]) => name).join(", ");
  }

  // --- Waking members -----------------------------------------------------------------------

  /**
   * Wakes a member that was called and has not read it. Runs after a post and when a turn ends.
   * `turnEnded` skips the busy check: the turn hook can arrive before the status changes.
   */
  ring(swarm: Swarm, name: string, turnEnded = false) {
    const key = `${swarm.id}/${name}`;
    const next = (this.rings.get(key) ?? Promise.resolve())
      .then(() => this.ringNow(swarm, name, turnEnded))
      .catch((error) => console.error(`Could not wake ${name}`, error))
      .finally(() => {
        if (this.rings.get(key) === next) this.rings.delete(key);
      });
    this.rings.set(key, next);
  }

  private async ringNow(swarm: Swarm, name: string, turnEnded: boolean) {
    const member = swarm.members[name];
    const calls = () => {
      const after = Math.max(member.last_nudged_seq, member.paused?.seq ?? 0);
      return swarm.unread(name).filter((post) => post.seq > after && post.mentions.includes(name));
    };
    // `add` is sending its first message, and rings when that is done.
    if (this.adding.has(`${swarm.id}/${name}`)) return;
    if (!swarm.running || !member || member.killed || calls().length === 0) return;
    if (!turnEnded && isBusy(await this.agent(member.conversation_id))) {
      // Its turn hook rings again. If that already ran, only the status is late.
      if (!this.turns.has(member.conversation_id)) this.later(() => this.ring(swarm, name));
      return;
    }
    if (!swarm.running || member.killed) return;
    const pending = calls();
    if (pending.length === 0) return;

    const unread = swarm.unread(name);
    const quoted = unread.map((post) => (post.kind === "brief" && !post.mentions.includes(name) ? outline(post) : render(post)));
    const inline = quoted.join("\n\n").length <= INLINE_LIMIT;
    // Its first message never arrived, so it has not seen the protocol either.
    const unbriefed = pending.some((post) => post.kind === "brief");
    const text = [
      member.protocol_in_message && unbriefed ? this.protocolFor(name, member.conversation_id) : "",
      inline
        ? `New on the board:\n\n${quoted.join("\n\n")}`
        : `New on the board, too long to quote. Read it with paseo_swarm_read_board.\n\n${unread.map(outline).join("\n")}`,
      `Calls you: ${pending.map((post) => `#${post.seq}`).join(", ")}.`,
      member.protocol_in_message ? usageReminder(name) : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const caller = swarm.members[pending.at(-1)!.agent] ? pending.at(-1)!.agent : COORDINATOR;
    // The monitor has no session. A message must still come from someone else than its recipient.
    const from = caller === name ? (swarm.live().find(([other]) => other !== name)?.[0] ?? name) : caller;
    const sender = swarm.members[from].conversation_id;
    await this.sdk.agents.ref(member.conversation_id).send(text, { sourceAgentId: sender, activeTurnBehavior: "queue" });
    // Only now: a crash in between repeats the message after a restart, rather than losing it.
    advance(member, pending.at(-1)!.seq, inline ? unread.at(-1)!.seq : 0);
    swarm.saveMembers();
  }

  private later(run: () => void) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, BUSY_RECHECK_MS);
    this.timers.add(timer);
  }

  // --- Stall check --------------------------------------------------------------------------

  private touch(swarm: Swarm) {
    this.quietSince.set(swarm.id, this.now());
  }

  async checkStalls() {
    for (const swarm of this.all()) {
      try {
        await this.checkStall(swarm);
      } catch (error) {
        console.error(`Could not check swarm ${swarm.id} for a stall`, error);
      }
    }
  }

  private async checkStall(swarm: Swarm) {
    const members = swarm.live();
    if (!swarm.running || swarm.info.phase !== "working" || members.length < 2) return this.touch(swarm);
    if (members.some(([, member]) => this.turns.has(member.conversation_id))) return this.touch(swarm);
    if (swarm.info.stall_notified === swarm.head) return;
    const since = this.quietSince.get(swarm.id);
    if (since === undefined) return this.touch(swarm);
    if (this.now() - since < STALL_MS) return;

    const agents = await Promise.all(members.map(([, member]) => this.agent(member.conversation_id).catch(() => null)));
    if (agents.some((agent) => agent && (isBusy(agent) || agent.backgroundWork?.count || agent.pendingPermissions?.length))) {
      return this.touch(swarm);
    }
    // Something happened while we were looking.
    if (!swarm.running || swarm.info.phase !== "working" || this.quietSince.get(swarm.id) !== since) return;

    if (reminders(swarm) >= MAX_REMINDERS) {
      swarm.info.stall_notified = swarm.head;
      swarm.saveInfo();
      this.notify(swarm, "Swarm stalled", "Everyone is idle and reminders did not help. Tell the coordinator what to do next.");
      return;
    }
    const { to, text } = diagnoseStall(swarm, (name) => swarm.members[name].paused?.reason === "canceled");
    // A timer must not restart a paused coordinator. A new mention or a user prompt still can.
    if (swarm.members[to].paused) return this.touch(swarm);
    this.append(swarm, { agent: MONITOR, kind: "stall", text, mentions: [to] });
    this.ring(swarm, to);
  }

  // --- Hooks --------------------------------------------------------------------------------

  turnStarted(agentId: string, metadata: Readonly<Record<string, unknown>>) {
    const caller = this.identify(agentId, metadata);
    if (!caller) return;
    this.turns.add(agentId);
    this.touch(caller.swarm);
    this.setWakeMode(caller, "working");
  }

  turnEnded(agentId: string, metadata: Readonly<Record<string, unknown>>, outcome: PluginTurnOutcome) {
    this.turns.delete(agentId);
    const caller = this.identify(agentId, metadata);
    if (!caller?.swarm.members[caller.name]) return;
    const { swarm, name } = caller;
    this.setWakeMode(caller, "mentions", outcome.kind === "completed" ? undefined : { reason: outcome.kind, seq: swarm.head });
    this.touch(swarm);
    if (name === COORDINATOR) this.phaseSet.delete(swarm.id);
    if (outcome.kind === "failed" && name !== COORDINATOR) {
      this.append(swarm, {
        agent: name,
        kind: "failed",
        text: `@${COORDINATOR} [failed] ${name}: ${outcome.error.message}`,
        mentions: [COORDINATOR],
      });
      this.ring(swarm, COORDINATOR);
    }
    // After a failure, retrying would likely fail again. After a cancel, the user wants it to stop.
    if (outcome.kind === "completed") this.ring(swarm, name, true);
  }

  private setWakeMode({ swarm, name }: Caller, mode: "working" | "mentions", paused?: Member["paused"]) {
    const member = swarm.members[name];
    if (!member || (member.wake_mode === mode && member.paused === paused)) return;
    member.wake_mode = mode;
    member.paused = paused;
    swarm.saveMembers();
  }

  /** The user archived a session themselves. */
  archived(agentId: string, metadata: Readonly<Record<string, unknown>>) {
    const caller = this.identify(agentId, metadata);
    if (!caller?.swarm.members[caller.name]) return;
    if (caller.name === COORDINATOR) void this.stop(caller.swarm.id).catch((error) => console.error(error));
    else this.markKilled(caller.swarm, caller.name);
  }
}

function render(post: Post) {
  return `#${post.seq} ${post.agent} (${post.time.slice(11, 16)}): ${post.text}`;
}

function outline(post: Post) {
  if (post.kind === "brief") return `#${post.seq} ${post.agent} briefed ${post.mentions[0]}.`;
  const calls = post.mentions.length > 0 ? `, calls ${post.mentions.join(", ")}` : "";
  return `#${post.seq} ${post.agent} (${post.text.length} characters${calls})`;
}
