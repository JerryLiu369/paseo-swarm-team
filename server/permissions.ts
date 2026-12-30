import type { PluginHookPayload } from "@getpaseo/plugin/server";

type PermissionRequest = PluginHookPayload<"agent.permission.before">["request"];

const BOARD_TOOLS = ["paseo_swarm_post_message", "paseo_swarm_read_board"];
/** How providers that report no MCP identity spell a Paseo tool. */
const PREFIXES = ["", "paseo_", "mcp__paseo__"];

const isBoardToolName = (name: unknown) =>
  typeof name === "string" && PREFIXES.some((prefix) => name.startsWith(prefix) && BOARD_TOOLS.includes(name.slice(prefix.length)));

/** Whether an approval request is only for talking on the board. Adding and killing workers is not. */
export function isBoardRequest({ kind, mcp, name, title, input, detail }: PermissionRequest): boolean {
  if (kind !== "tool") return false;
  if (mcp) return mcp.server === "paseo" && BOARD_TOOLS.includes(mcp.tool);
  if (isBoardToolName(name)) return true;
  // Qoder names the tool only in its question.
  if (detail?.type === "plain_text" && detail.label === "mcp_call") {
    return BOARD_TOOLS.some((tool) => title === `Allow MCP tool paseo/${tool}?`);
  }
  // CodeBuddy calls tools it loaded late through a wrapper, which names the real one in its input.
  if (title !== "DeferExecuteTool" && name !== "DeferExecuteTool") return false;
  const wrapped = (detail?.type === "unknown" ? detail.input : input) as { toolName?: unknown } | null | undefined;
  return isBoardToolName(wrapped?.toolName);
}
