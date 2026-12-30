import type { PaseoAgent, PaseoAgentHandle, PaseoApi, PaseoWorkspace, PaseoWorkspaceAgentCreateOptions } from "./sdk";

/**
 * COMPAT(getpaseo/paseo#14046): the host connects plugins as clients that predate "No project"
 * workspaces, so looking up such a workspace, or an agent in one, finds nothing. Reading the agent's
 * timeline and creating agents by workspace ID do work. Both functions here ask the normal way
 * first, so the detour ends by itself once the host is fixed.
 */

/** The agent, or null when it does not exist. The host also takes ID prefixes and titles; this does not. */
export async function fetchAgent(paseo: PaseoApi, id: string): Promise<PaseoAgent | null> {
  const handle = paseo.agents.ref(id);
  const exact = (agent: PaseoAgent | null | undefined) => (agent?.id === id ? agent : null);
  const found = await handle.refresh();
  if (found) return exact(found.agent);
  try {
    return exact((await handle.timeline.refetch({ direction: "tail", limit: 1 })).agent);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Agent not found")) return null;
    throw error;
  }
}

/** `cwd` is only a stand-in for a workspace the host hides: Paseo uses the directory it has on record. */
export async function createAgentIn(
  paseo: PaseoApi,
  { workspaceId, cwd }: { workspaceId: string; cwd: string },
  options: PaseoWorkspaceAgentCreateOptions,
): Promise<PaseoAgentHandle> {
  const workspace = paseo.workspaces.ref(workspaceId);
  if (await workspace.refresh()) return workspace.agents.create(options);
  const hidden = { id: workspaceId, workspaceDirectory: cwd } as PaseoWorkspace;
  return paseo.workspaces.ref(hidden).agents.create(options);
}
