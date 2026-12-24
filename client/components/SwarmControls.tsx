import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { SwarmSnapshot } from "../../shared/contracts";
import { stopSwarmRpc } from "../../shared/control";
import { StatusDot, useSwarmTheme } from "../theme";

interface SwarmControlProps {
  snapshot: SwarmSnapshot;
  theme: PluginTheme;
}

interface ActionButtonProps {
  label: string;
  onPress: () => void;
  theme: PluginTheme;
  tone?: "danger";
  disabled?: boolean;
}

function ActionButton({ label, onPress, theme, tone, disabled }: ActionButtonProps) {
  const st = useSwarmTheme(theme);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: tone === "danger" ? st.colors.statusDanger : pressed ? st.fillStrong : st.fill,
          borderColor: tone === "danger" ? st.colors.statusDanger : st.line,
          opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
        },
      ]}
    >
      <Text
        style={[styles.buttonText, { color: tone === "danger" ? st.colors.accentForeground : st.colors.foreground }]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** Stops the swarm after a second confirmation. */
export function StopSwarmButton({ snapshot, theme }: SwarmControlProps) {
  const st = useSwarmTheme(theme);
  const toast = useToast();
  const stop = useRpc(stopSwarmRpc);
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);

  const workers = snapshot.members.filter((m) => m.role !== "coordinator" && m.status !== "killed");
  const running = workers.filter((m) => m.status === "working");

  const handleStop = async () => {
    if (!snapshot.swarmId) return;
    setStopping(true);
    try {
      const { archived } = await stop({ swarmId: snapshot.swarmId });
      toast.show(`Swarm stopped, ${archived.length} worker${archived.length === 1 ? "" : "s"} archived`, {
        variant: "success",
      });
      setOpen(false);
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setStopping(false);
    }
  };

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel="Stop swarm"
        style={({ pressed }) => [
          styles.stopButton,
          { backgroundColor: pressed ? st.fillHover : st.fill, borderColor: st.line },
        ]}
      >
        <Icon name="Square" size={12} color={st.colors.statusDanger} />
        <Text style={[styles.buttonText, { color: st.colors.foreground }]}>Stop</Text>
      </Pressable>
      <Modal
        open={open}
        onOpenChange={setOpen}
        title="Stop this swarm?"
        icon={<Icon name="Square" size={16} color={st.colors.statusDanger} />}
      >
        <Modal.Content>
          <Text style={[styles.text, { color: st.colors.foreground }]}>
            {workers.length === 0
              ? "The swarm has no workers left. Stopping it ends this session's role as coordinator."
              : `This archives ${workers.length === 1 ? "its worker" : `all ${workers.length} workers`}. The board, workspaces, and files are kept.`}
          </Text>
          {running.length > 0 ? (
            <View style={[styles.running, { backgroundColor: st.warningTint }]}>
              <Text style={[styles.text, styles.strong, { color: st.colors.foreground }]}>
                Still running, and will be interrupted:
              </Text>
              {running.map((member) => (
                <View key={member.name} style={styles.runningRow}>
                  <StatusDot status={member.status} theme={theme} size={8} />
                  <Text style={[styles.text, { color: st.colors.foreground }]}>{member.name}</Text>
                  <Text style={[styles.text, styles.activity, { color: st.colors.foregroundMuted }]} numberOfLines={1}>
                    {member.activity}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
          <View style={styles.actions}>
            <ActionButton label="Cancel" onPress={() => setOpen(false)} theme={theme} />
            <ActionButton
              label={stopping ? "Stopping…" : "Stop swarm"}
              onPress={() => void handleStop()}
              theme={theme}
              tone="danger"
              disabled={stopping}
            />
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  stopButton: {
    height: 28,
    paddingHorizontal: 9,
    borderRadius: 6,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  button: {
    height: 32,
    paddingHorizontal: 12,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  buttonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  text: {
    fontSize: 13,
    lineHeight: 19,
  },
  strong: {
    fontWeight: "600",
  },
  running: {
    borderRadius: 8,
    padding: 12,
    gap: 6,
  },
  runningRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  activity: {
    flex: 1,
    minWidth: 0,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
});
