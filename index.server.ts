import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { fetchAgent } from "./server/agents";
import { boardResolver, type ResolveBoard } from "./server/board";
import { isBoardRequest } from "./server/permissions";
import { SwarmRuntime } from "./server/runtime";
import {
  isSwarmFile,
  readBrainImage,
  readMessagesPage,
  readRawSwarmFiles,
  readSwarmStatusSummary,
} from "./server/swarm-engine";
import { swarmTools } from "./server/tools";
import { watchMemberTranscript, watchSwarm } from "./server/watchers";
import {
  swarmFrameImageRpc,
  swarmMemberTranscriptSub,
  swarmMessagesPageRpc,
  swarmRawRpc,
  swarmStatusBatchRpc,
  type SwarmStatusSummary,
  swarmWatchSub,
} from "./shared/contracts";
import { startNewSwarmRpc, startSwarmRpc, stopSwarmRpc } from "./shared/control";
import { SWARM_SETTINGS } from "./shared/settings";

const NO_SWARM: SwarmStatusSummary = {
  hasSwarm: false,
  swarmId: null,
  state: "running",
  title: "",
  activeCount: 0,
  waitingCount: 0,
  killedCount: 0,
  attentionCount: 0,
  head: 0,
  member: null,
};

/**
 * Boards are read from disk, past Paseo's own access checks, so the caller must be able to open the
 * session. Permissions do not tell: an account that manages the host can still be limited to some
 * workspaces. Whoever can open one member's session sees the whole board, as that member does.
 */
async function authorize({ paseo }: PluginHandlerContext, agentId: string) {
  if (!(await fetchAgent(paseo, agentId))) throw new Error(`Agent ${agentId} no longer exists.`);
}

/** The same for a workspace. Listing its terminals is refused outside the caller's scope, project or not. */
async function authorizeWorkspace({ paseo }: PluginHandlerContext, workspaceId: string) {
  await paseo.terminals.list({ workspaceId });
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(SWARM_SETTINGS);
  const runtime = new SwarmRuntime(undefined, server.notifications);
  // The `paseo` an RPC receives acts for its caller and closes when the call ends, or after 30 seconds.
  // Opening sessions can take longer, so it only checks access; the plugin's own connection does the work.
  const attach = () => runtime.attach(server.paseo);
  const tools = swarmTools(runtime, attach);
  const board = boardResolver(runtime);
  const resolverFor =
    (caller: PluginHandlerContext): ResolveBoard =>
    async (_paseo, agentId, activity) => {
      attach();
      const target = await board(server.paseo, agentId, activity);
      // The app asks about every session in the sidebar every few seconds. Few have a board to protect.
      if (target.swarm) await authorize(caller, agentId);
      return target;
    };

  // Control

  server.handle(startSwarmRpc, async ({ agentId, task }, caller) => {
    attach();
    await authorize(caller, agentId);
    await runtime.start(agentId, task);
    return { started: true };
  });
  server.handle(startNewSwarmRpc, async (input, caller) => {
    attach();
    await authorizeWorkspace(caller, input.workspaceId);
    return { agentId: await runtime.startNew(input) };
  });
  server.handle(stopSwarmRpc, async ({ swarmId }, caller) => {
    attach();
    await authorize(caller, swarmId);
    return { archived: await runtime.stop(swarmId) };
  });

  // Board

  // Both watchers stop when `context.signal` aborts. The empty cleanup keeps the subscription open until then.
  server.handle(swarmWatchSub, async ({ agentId, tail, pollIntervalMs }, context) => {
    await authorize(context, agentId);
    watchSwarm(context.paseo, agentId, { tail, pollIntervalMs, resolve: resolverFor(context) }, context, settings);
    return () => {};
  });
  server.handle(swarmMemberTranscriptSub, async ({ agentId, memberName, tail }, context) => {
    await authorize(context, agentId);
    watchMemberTranscript(context.paseo, agentId, memberName, { tail, resolve: resolverFor(context) }, context);
    return () => {};
  });
  server.handle(swarmStatusBatchRpc, async ({ agentIds }, caller) => {
    const resolve = resolverFor(caller);
    const summaries = await Promise.all(
      [...new Set(agentIds)].map(async (agentId) => {
        try {
          const { title, swarm } = await resolve(caller.paseo, agentId, "live");
          const summary = swarm ? readSwarmStatusSummary(swarm.appData, swarm.swarmId, swarm.member, title) : NO_SWARM;
          return [agentId, summary] as const;
        } catch {
          return [agentId, NO_SWARM] as const;
        }
      }),
    );
    return { byAgentId: Object.fromEntries(summaries) };
  });
  server.handle(swarmMessagesPageRpc, async ({ agentId, before, limit, fromSeq }, caller) => {
    const { swarm } = await resolverFor(caller)(caller.paseo, agentId);
    if (!swarm) return { messages: [], offset: 0, before: 0, totalMessages: 0 };
    return readMessagesPage(swarm.appData, swarm.swarmId, { before, limit, fromSeq });
  });
  server.handle(swarmRawRpc, async ({ agentId }, caller) => {
    const { swarm } = await resolverFor(caller)(caller.paseo, agentId);
    return swarm ? readRawSwarmFiles(swarm.appData, swarm.swarmId) : { members: "", board: "", plan: "", view: "" };
  });
  server.handle(swarmFrameImageRpc, async ({ agentId, path }, caller) => {
    const { swarm } = await resolverFor(caller)(caller.paseo, agentId);
    if (!swarm) return { dataUrl: null, mimeType: null, error: "This session has no swarm" };
    if (!isSwarmFile(swarm.appData, swarm.swarmId, path)) {
      return { dataUrl: null, mimeType: null, error: "Image is not part of this swarm" };
    }
    return readBrainImage(swarm.appData, path);
  });

  // Members' sessions

  server.addHook("agent.open.before", async ({ request }) => {
    attach();
    const caller = runtime.identify(request.agentId, request.metadata);
    if (!caller || request.purpose !== "interactive") return;
    runtime.noteOpen(request.agentId, request.capabilities);
    return {
      ...request,
      tools: [...request.tools, ...tools],
      ...(request.capabilities.appendSystemPrompt
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), runtime.protocolFor(caller.name, request.agentId)] }
        : {}),
    };
  });
  // Members talk too often to ask the user each time. Everything else they do is asked as usual.
  server.addHook("agent.permission.before", async ({ agent, request }) => {
    if (runtime.identify(agent.id, agent.metadata) && isBoardRequest(request)) return { type: "allow" };
  });
  server.addHook("agent.turn.before", async ({ agent }) => {
    attach();
    runtime.turnStarted(agent.id, agent.metadata);
  });
  server.addHook("agent.turn.after", async ({ agent, outcome }) => {
    attach();
    runtime.turnEnded(agent.id, agent.metadata, outcome);
  });
  server.addHook("agent.archive.after", async ({ agent }) => {
    attach();
    runtime.archived(agent.id, agent.metadata);
  });

  return () => runtime.dispose();
}
