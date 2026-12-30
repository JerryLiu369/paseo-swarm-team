import { type AgentToolContext, type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { Caller, SwarmRuntime } from "./runtime";
import { COORDINATOR } from "./store";

const need = <T>(value: T | undefined, field: string, action: string): T => {
  if (value === undefined || value === "") throw new Error(`${action} needs ${field}.`);
  return value;
};

export function swarmTools(runtime: SwarmRuntime, attach: () => void): AgentToolDefinition[] {
  const caller = ({ agent }: AgentToolContext): Caller => {
    attach();
    const found = runtime.identify(agent.id, agent.metadata);
    if (!found) throw new Error("You are not in a running swarm. It was stopped, or you were removed from it.");
    return found;
  };
  const json = (value: unknown) => ({ text: JSON.stringify(value, null, 1) });

  return [
    defineAgentTool({
      name: "paseo_swarm",
      title: "Swarm",
      description:
        "Manage this Paseo swarm. add: start a worker from name and brief. status: every member's state, model, and agentId. kill: remove one worker for good. plan: set the title, phase, and plan shown to the user (coordinator only). stop: end the swarm and archive every worker (coordinator only).",
      input: z.object({
        action: z.enum(["add", "status", "kill", "plan", "stop"]),
        name: z.string().optional().describe("add, kill: the worker's name. Short, lowercase, named for its job."),
        brief: z.string().optional().describe("add: everything the worker needs. It has seen nothing else. Public on the board."),
        model: z.string().optional().describe("add: provider/model, or a provider alone for its default model. Leave out to use the coordinator's model."),
        thinking: z.string().optional().describe("add: thinking option ID. Leave out to match the coordinator."),
        access: z
          .enum(["limited", "full"])
          .optional()
          .describe("add: limited works in the workspace and may be stopped for approval beyond it, full is never asked. Leave out to match yours; you cannot give more than you have."),
        workspaceId: z.string().optional().describe("add: another Paseo workspace to work in. Leave out to share yours."),
        title: z.string().optional().describe("plan: the swarm's name."),
        phase: z
          .enum(["working", "waiting_user", "done"])
          .optional()
          .describe("plan: waiting_user before you ask the user something, done when the job is finished, working when it resumes."),
        goal: z.object({ title: z.string(), line: z.string().optional() }).optional().describe("plan: title of 4 to 8 words, line of at most 12."),
        tasks: z.record(z.string(), z.string()).optional().describe("plan: worker name to its piece in a few words."),
        threads: z
          .array(z.object({ id: z.string(), title: z.string(), goal: z.string().optional(), tasks: z.array(z.string()) }))
          .optional()
          .describe("plan: 1 to 6 groups by outcome. tasks lists worker names; every worker sits in one."),
      }),
      async execute(input, context) {
        const who = caller(context);
        switch (input.action) {
          case "add":
            return json(
              await runtime.add(who, {
                ...input,
                name: need(input.name, "name", "add"),
                brief: need(input.brief, "brief", "add"),
              }),
            );
          case "status":
            return json(await runtime.status(who));
          case "kill": {
            const name = need(input.name, "name", "kill");
            await runtime.kill(who, name);
            return { text: `${name} is gone. Its workspace and files are still there.` };
          }
          case "plan":
            runtime.setPlan(who, input);
            return { text: "Saved." };
          case "stop": {
            if (who.name !== COORDINATOR) throw new Error("Only the coordinator can stop the swarm.");
            const archived = await runtime.stop(who.swarm.id);
            return { text: `The swarm is stopped. Archived: ${archived.join(", ") || "nobody"}. The board and all files are kept.` };
          }
        }
      },
    }),
    defineAgentTool({
      name: "paseo_swarm_post_message",
      title: "Post to the swarm board",
      description:
        "Post to this Paseo swarm's board, tagged with your name. @name wakes that member and costs it a turn; @all wakes everyone. A post that names nobody wakes nobody.",
      input: z.object({ text: z.string().min(1) }),
      async execute({ text }, context) {
        return { text: runtime.post(caller(context), text) };
      },
    }),
    defineAgentTool({
      name: "paseo_swarm_read_board",
      title: "Read the swarm board",
      description:
        "Read this Paseo swarm's board, oldest first. Without since you get what you have not read yet. since: 0 reads from the beginning.",
      input: z.object({ since: z.number().int().min(0).optional().describe("Return posts after this #seq.") }),
      async execute({ since }, context) {
        return { text: runtime.read(caller(context), since) };
      },
    }),
  ];
}
