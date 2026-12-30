import type { PaseoAgent, PaseoApi } from "./sdk";

/** `limited` works on its own in the workspace and is checked beyond it. `full` is never asked. */
export type Access = "limited" | "full";

const AUTO_ACCEPT = "auto_accept";
/** Options that lift a session's limits, whatever its mode. */
const FULL_OPTIONS: Record<string, unknown> = { [AUTO_ACCEPT]: true, approval_policy: "never", sandbox_mode: "danger-full-access" };
/** Modes that skip every check, from providers that do not mark them `isUnattended`. */
const FULL_MODES = ["bypassPermissions", "fullAccess", "yolo"];
/**
 * Modes for `limited`, best first: one that reviews risky calls by itself, then one that accepts edits.
 * Never a plan mode, which stops to wait for a person. Paseo does not tell plugins how much a mode allows.
 */
const LIMITED_MODES = ["auto-review", "auto", "acceptEdits", "accept-edits"];

export interface LaunchInput {
  /** Supplies the default provider, model, and thinking level. */
  coordinator: PaseoAgent;
  /** Supplies the permissions: a worker never gets more than the agent that adds it. */
  caller: PaseoAgent;
  model?: string;
  thinking?: string;
  /** Leave out to match the caller. */
  access?: Access;
}

type ProviderEntry = Awaited<ReturnType<PaseoApi["providers"]["waitForReady"]>>["entries"][number];

/** The SDK only creates sessions on a named model. Without one, this picks what Paseo itself would. */
function withModel(entry: ProviderEntry, model?: string | null): string {
  const id = model ?? (entry.models?.find(({ isDefault }) => isDefault) ?? entry.models?.[0])?.id;
  if (!id) throw new Error(`Provider ${entry.provider} lists no models. Pick one as provider/model.`);
  return `${entry.provider}/${id}`;
}

const isFull = (mode: { id: string; isUnattended?: boolean }) => mode.isUnattended === true || FULL_MODES.includes(mode.id);

/** Completes the config of a session that was set up without a model. */
export async function withDefaultModel<T extends { provider: string }>(paseo: PaseoApi, config: T, cwd: string): Promise<T> {
  if (config.provider.includes("/")) return config;
  const { entries } = await paseo.providers.waitForReady({ cwd });
  const entry = entries.find(({ provider }) => provider === config.provider);
  if (entry?.status !== "ready") throw new Error(`Provider ${config.provider} is not available.`);
  return { ...config, provider: withModel(entry) };
}

/** Resolves what a worker runs on. Never branches on a provider name. */
export async function resolveLaunch(paseo: PaseoApi, input: LaunchInput) {
  const { coordinator, caller } = input;
  const { entries } = await paseo.providers.waitForReady({ cwd: caller.cwd });
  const entryOf = (id: string) => entries.find((entry) => entry.provider === id);

  // `provider/model`, a bare provider for its default model, or a bare model of the coordinator's
  // provider. Model IDs may contain slashes, and a model may share its name with a provider.
  let provider = coordinator.provider as string;
  let model = coordinator.model ?? undefined;
  if (input.model) {
    const [head, ...rest] = input.model.split("/");
    const own = entryOf(provider)?.models?.some(({ id }) => id === input.model);
    if (rest.length > 0 && entryOf(head)) [provider, model] = [head, rest.join("/")];
    else if (entryOf(input.model) && !own) [provider, model] = [input.model, undefined];
    else model = input.model;
  }
  const target = entryOf(provider);
  if (!target || target.status !== "ready") throw new Error(`Provider ${provider} is not available.`);

  const sameModel = provider === coordinator.provider && model === (coordinator.model ?? undefined);
  const runsOn = withModel(target, model);
  const thinking = input.thinking ?? (sameModel ? (coordinator.thinkingOptionId ?? undefined) : undefined);

  const callerModes = entryOf(caller.provider)?.modes;
  const callerAccess: Access =
    isFull(callerModes?.find(({ id }) => id === caller.currentModeId) ?? { id: caller.currentModeId ?? "" }) ||
    Object.entries(FULL_OPTIONS).some(([key, value]) => caller.options?.[key] === value)
      ? "full"
      : "limited";
  const access = input.access ?? callerAccess;
  // The SDK creates agents with owner rights, so Paseo's own ceiling for agents does not apply here.
  if (access === "full" && callerAccess === "limited") {
    throw new Error("You have limited access, so you cannot give a worker full access. Leave access out.");
  }

  let modeId: string | undefined;
  let options: Record<string, unknown> | undefined;
  if (provider === caller.provider && access === callerAccess) {
    modeId = caller.currentModeId ?? undefined;
    options = caller.options ?? undefined;
  } else {
    const modes = target.modes ?? [];
    const { controls } = await paseo.providers.listControls({ provider: runsOn, cwd: caller.cwd });
    const canAutoAccept = controls?.some((control) => control.key === AUTO_ACCEPT);
    if (access === "full") {
      modeId = modes.find((mode) => mode.isUnattended)?.id;
      if (!modeId && canAutoAccept) options = { [AUTO_ACCEPT]: true };
    } else {
      modeId = LIMITED_MODES.find((id) => modes.some((mode) => mode.id === id && !isFull(mode)));
      const fallback = modes.find(({ id }) => id === target.defaultModeId);
      // A provider without modes may have no limits to set. Say so only to an agent that asked for them.
      if (!modeId && (fallback ? isFull(fallback) : input.access && modes.length === 0 && !canAutoAccept)) {
        throw new Error(`${provider} has no limited mode, so its workers get full access. Pick another provider, or ask the user.`);
      }
      if (provider === caller.provider) {
        options = Object.fromEntries(Object.entries(caller.options ?? {}).filter(([key]) => !(key in FULL_OPTIONS)));
      }
      // Off by name: the user's settings for the provider may turn it on.
      if (canAutoAccept) options = { ...options, [AUTO_ACCEPT]: false };
    }
  }

  return {
    label: runsOn,
    access,
    thinking,
    config: {
      provider: runsOn,
      ...(modeId ? { modeId } : {}),
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      ...(options && Object.keys(options).length > 0 ? { options } : {}),
    },
  };
}
