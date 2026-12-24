import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const startSwarmRpc = defineRpc({
  name: "swarm.start",
  input: z.object({ agentId: z.string(), task: z.string() }),
  output: z.object({ started: z.boolean() }),
});

/** Creates the coordinator's session too, for a new session that has no agent until its first message. */
export const startNewSwarmRpc = defineRpc({
  name: "swarm.start-new",
  input: z.object({
    workspaceId: z.string(),
    config: z.object({
      provider: z.string(),
      modeId: z.string().optional(),
      thinkingOptionId: z.string().optional(),
      options: z.record(z.string(), z.json()).optional(),
    }),
    metadata: z.record(z.string(), z.json()),
    task: z.string(),
  }),
  output: z.object({ agentId: z.string() }),
});

export const stopSwarmRpc = defineRpc({
  name: "swarm.stop",
  input: z.object({ swarmId: z.string() }),
  output: z.object({ archived: z.array(z.string()) }),
});
