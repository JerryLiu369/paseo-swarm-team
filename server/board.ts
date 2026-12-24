import type { PaseoApi } from "@getpaseo/client";
import { type ResolvedSwarm, resolveAgentInfo, resolveSwarmByConversationId } from "./agy-resolve";
import { ActivityReader } from "./activity";
import type { SwarmRuntime } from "./runtime";

export interface BoardTarget {
  conversationId: string | null;
  title: string;
  swarm: ResolvedSwarm | null;
}

/** `live` reads current members' sessions first; `all` includes those that are gone. */
export type ResolveBoard = (paseo: PaseoApi, agentId: string, activity?: "live" | "all") => Promise<BoardTarget>;

/** Finds the swarm to show for a session: a Paseo swarm by agent ID, or agy's own by conversation ID. */
export function boardResolver(runtime?: SwarmRuntime): ResolveBoard {
  const reader = new ActivityReader();
  return async (paseo, agentId, activity) => {
    const own = runtime?.find(agentId);
    if (!own?.running) {
      const { conversationId, title } = await resolveAgentInfo(paseo, agentId);
      const swarm = conversationId ? resolveSwarmByConversationId(conversationId) : null;
      if (swarm || !own) return { conversationId, title, swarm };
    }
    if (activity) await reader.refresh(paseo, own, activity === "all");
    return {
      conversationId: agentId,
      title: own.title,
      swarm: { appData: own.root, swarmId: own.id, dir: own.dir, member: own.nameOf(agentId) ?? null },
    };
  };
}
