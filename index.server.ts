import type { PluginServerContext } from "@getpaseo/plugin/server";
import { boardResolver } from "./server/board";
import { SwarmRuntime } from "./server/runtime";
import {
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

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(SWARM_SETTINGS);
  const runtime = new SwarmRuntime(undefined, server.notifications);
  const tools = swarmTools(runtime);
  const board = boardResolver(runtime);
  const resolve: typeof board = (paseo, ...rest) => {
    runtime.attach(paseo);
    return board(paseo, ...rest);
  };

  // Control

  server.handle(startSwarmRpc, async ({ agentId, task }, { paseo }) => {
    runtime.attach(paseo);
    await runtime.start(agentId, task);
    return { started: true };
  });
  server.handle(startNewSwarmRpc, async (input, { paseo }) => {
    runtime.attach(paseo);
    return { agentId: await runtime.startNew(input) };
  });
  server.handle(stopSwarmRpc, async ({ swarmId }, { paseo }) => {
    runtime.attach(paseo);
    return { archived: await runtime.stop(swarmId) };
  });

  // Board

  server.handle(swarmWatchSub, ({ agentId, tail, pollIntervalMs }, context) =>
    watchSwarm(context.paseo, agentId, { tail, pollIntervalMs, resolve }, context, settings),
  );
  server.handle(swarmMemberTranscriptSub, ({ agentId, memberName, tail }, context) =>
    watchMemberTranscript(context.paseo, agentId, memberName, { tail, resolve }, context),
  );
  server.handle(swarmStatusBatchRpc, async ({ agentIds }, { paseo }) => {
    const summaries = await Promise.all(
      [...new Set(agentIds)].map(async (agentId) => {
        try {
          const { title, swarm } = await resolve(paseo, agentId, "live");
          const summary = swarm ? readSwarmStatusSummary(swarm.appData, swarm.swarmId, swarm.member, title) : NO_SWARM;
          return [agentId, summary] as const;
        } catch {
          return [agentId, NO_SWARM] as const;
        }
      }),
    );
    return { byAgentId: Object.fromEntries(summaries) };
  });
  server.handle(swarmMessagesPageRpc, async ({ agentId, before, limit, fromSeq }, { paseo }) => {
    const { swarm } = await resolve(paseo, agentId);
    if (!swarm) return { messages: [], offset: 0, before: 0, totalMessages: 0 };
    return readMessagesPage(swarm.appData, swarm.swarmId, { before, limit, fromSeq });
  });
  server.handle(swarmRawRpc, async ({ agentId }, { paseo }) => {
    const { swarm } = await resolve(paseo, agentId);
    return swarm ? readRawSwarmFiles(swarm.appData, swarm.swarmId) : { members: "", board: "", plan: "", view: "" };
  });
  server.handle(swarmFrameImageRpc, async ({ agentId, path }, { paseo }) => {
    const { swarm } = await resolve(paseo, agentId);
    if (!swarm) return { dataUrl: null, mimeType: null, error: "This session has no swarm" };
    return readBrainImage(swarm.appData, path);
  });

  // Members' sessions

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    runtime.attach(paseo);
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
  server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    runtime.attach(paseo);
    runtime.turnStarted(agent.id, agent.metadata);
  });
  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    runtime.attach(paseo);
    runtime.turnEnded(agent.id, agent.metadata, outcome);
  });
  server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    runtime.attach(paseo);
    runtime.archived(agent.id, agent.metadata);
  });

  return () => runtime.dispose();
}
