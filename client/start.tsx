import {
  type PluginClientContext,
  type PluginComposer,
  type PluginScreenProps,
  type PluginWorkspaceCommandContext,
  useComposer,
  usePaseo,
} from "@getpaseo/plugin/client";
import { Loading, ScrollView, SettingsAction, SettingsCard, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text } from "react-native";
import { startNewSwarmRpc, startSwarmRpc } from "../shared/control";
import { recentSetups, type Setup } from "./setups";

const COMMAND = "paseo-swarm";
const START_SCREEN_ID = "start";

interface Draft {
  workspaceId: string;
  tabId: string;
  task: string;
}

/** Mounted composers of new sessions. The one the user typed in last comes last. */
const drafts = new Map<object, PluginComposer>();
/** What a new session was last set to. Phones mount composer items only while the model sheet is open. */
let lastDraftSetup: Setup | null = null;
/** The draft the start screen is open for. A task can be too long for the screen's URL. */
let waiting: Draft | null = null;

/** Draws nothing. It is how a plugin learns what a session that does not exist yet will run on. */
function DraftSetup() {
  const composer = useComposer();
  const key = useRef({}).current;
  const { prompt } = composer;
  useEffect(() => {
    if (composer.context !== "draft") return;
    drafts.set(key, composer);
    if (composer.agent.provider) lastDraftSetup = composer.agent;
  }, [composer, key]);
  useEffect(() => {
    const current = drafts.get(key);
    if (!current) return;
    drafts.delete(key);
    drafts.set(key, current);
  }, [prompt, key]);
  useEffect(() => () => void drafts.delete(key), [key]);
  return null;
}

/** Starts the swarm in a session created for it, and puts that session in the draft's place. */
async function startInNewSession(client: PluginClientContext, { workspaceId, tabId, task }: Draft, setup: Setup) {
  const { provider, model, mode, thinking, options, metadata } = setup;
  const { agentId } = await client.rpc(startNewSwarmRpc, {
    workspaceId,
    config: {
      provider: model ? `${provider}/${model}` : provider!,
      ...(mode ? { modeId: mode } : {}),
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      ...(Object.keys(options).length > 0 ? { options } : {}),
    },
    metadata,
    task,
  });
  const layout = client.workspaceLayout(workspaceId);
  layout.open({ panelId: "paseo/agent", params: { agentId } });
  layout.close(tabId);
  return agentId;
}

async function onSubmit(client: PluginClientContext, { args: task, workspace, workspaceLayout }: PluginWorkspaceCommandContext & { args: string }) {
  if (!task) throw new Error(`Say what the swarm should do: /${COMMAND} <task>`);
  const { tabs, focusedTabId } = workspaceLayout.get();
  const tab = tabs.find(({ id }) => id === focusedTabId);
  const agentId = tab?.panelId === "paseo/agent" ? String(tab.params.agentId) : null;
  if (!tab || (!agentId && tab.panelId !== "paseo/draft")) throw new Error(`Run /${COMMAND} from a session's own chat.`);

  const draft = { workspaceId: workspace.id, tabId: tab.id, task };
  const composer = agentId ? client.composers({ agentId })[0] : [...drafts.values()].at(-1);
  if (!agentId && !composer?.agent.provider) {
    waiting = draft;
    client.openScreen({ screenId: START_SCREEN_ID });
    return;
  }
  try {
    if (agentId) await client.rpc(startSwarmRpc, { agentId, task });
    else await startInNewSession(client, draft, composer!.agent);
  } catch (error) {
    // Paseo has already cleared the input. Give the task back.
    composer?.setPrompt(`/${COMMAND} ${task}`);
    throw error;
  }
}

function createStartScreen(client: PluginClientContext) {
  return function StartScreen({ theme, layout, navigation }: PluginScreenProps) {
    const paseo = usePaseo();
    const toast = useToast();
    const [draft] = useState(waiting);
    const [starting, setStarting] = useState(false);
    const [setups, setSetups] = useState<Setup[] | null>(null);
    useEffect(() => {
      let mounted = true;
      void paseo.agents
        .list({ filter: { excludeSubagents: true } })
        .then(({ entries }) => entries.map(({ agent }) => agent))
        .catch(() => [])
        .then((agents) => mounted && setSetups(recentSetups(agents, lastDraftSetup)));
      return () => void (mounted = false);
    }, [paseo]);
    const container = [styles.container, { padding: layout.compact ? 16 : 24 }];
    const muted = { color: theme.colors.foregroundMuted };
    if (!draft) return <Text style={[container, muted]}>Run /{COMMAND} &lt;task&gt; in a session.</Text>;
    if (!setups) return <Loading />;

    async function start(setup: Setup) {
      setStarting(true);
      try {
        const agentId = await startInNewSession(client, draft!, setup);
        waiting = null;
        navigation?.openAgent({ agentId });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        setStarting(false);
      }
    }

    return (
      <ScrollView style={{ backgroundColor: theme.colors.surface0 }} contentContainerStyle={container}>
        <Text selectable style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
          {draft.task}
        </Text>
        <SettingsSection title="Run the coordinator on">
          <SettingsCard>
            {setups.map((setup) => {
              const { provider, model, mode, thinking } = setup;
              const hint = [provider, mode, thinking].filter(Boolean).join(" · ");
              return (
                <SettingsAction
                  key={`${model} ${hint}`}
                  label={model ?? provider!}
                  hint={hint}
                  actionLabel="Start"
                  disabled={starting}
                  onPress={() => void start(setup)}
                />
              );
            })}
          </SettingsCard>
        </SettingsSection>
        <Text style={muted}>
          {setups.length === 0
            ? "No recent sessions to choose from. Send any message in the new session first, then run the command there."
            : "These are your recent setups. For another model, pick it in the new session first, then run the command again."}
        </Text>
      </ScrollView>
    );
  };
}

export function addSwarmCommand(client: PluginClientContext) {
  const cleanups = [
    client.addComposerItem({ id: "draft-setup", Component: DraftSetup }),
    client.addScreen({ id: START_SCREEN_ID, title: "Start a swarm", Component: createStartScreen(client) }),
    client.addSlashCommand({
      name: COMMAND,
      // Not "agent": Paseo hides those in a new session, which has no agent until its first message.
      context: "workspace",
      description: "Run a task as a swarm of agents, with this session as coordinator",
      argumentHint: "<task>",
      onSubmit: (context) => onSubmit(client, context),
    }),
  ];
  return () => {
    for (const cleanup of cleanups.reverse()) cleanup();
  };
}

const styles = StyleSheet.create({
  container: { gap: 16, maxWidth: 720, width: "100%", alignSelf: "center" },
});
