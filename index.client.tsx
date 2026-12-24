import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  getCachedSwarmSettings,
  loadSwarmSettingsAtStartup,
  startSwarmChromeController,
  SWARM_PANEL_ID,
  SwarmWorkspaceRowBadge,
} from "./client/chrome";
import { createSwarmPanel } from "./client/components/SwarmPanel";
import { SettingsScreen } from "./client/SettingsScreen";
import { addSwarmCommand } from "./client/start";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    loadSwarmSettingsAtStartup(client),
    startSwarmChromeController(client),
    addSwarmCommand(client),
    client.addAgentPanel({
      id: SWARM_PANEL_ID,
      title: "Swarm",
      icon: "Network",
      locations: ["explorer", "workspace"],
      Component: createSwarmPanel(client),
    }),
    client.addCommandCenterItem({
      id: "open-swarm-board",
      context: "agent",
      title: "Open Swarm Board",
      icon: "Network",
      keywords: ["swarm", "board", "workers"],
      onSelect(ctx) {
        ctx.openPanel(SWARM_PANEL_ID, { location: getCachedSwarmSettings().defaultPanelLocation });
      },
    }),
    client.addWorkspaceRowBadgeItem({
      id: "swarm-status",
      title: "Active Swarm",
      icon: "Network",
      Component: SwarmWorkspaceRowBadge,
    }),
    client.addSettingsScreen({ id: "settings", title: "Swarm", icon: "Network", Component: SettingsScreen }),
  ];
  return () => {
    for (const cleanup of cleanups.reverse()) cleanup();
  };
}
