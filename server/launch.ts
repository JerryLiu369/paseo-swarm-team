import type { PaseoAgent, PaseoApi } from "./sdk";

const AUTO_ACCEPT = "auto_accept";

export interface LaunchInput {
  /** Supplies the default provider, model, and thinking level. */
  coordinator: PaseoAgent;
  /** Supplies the permissions: a worker never gets more than the agent that adds it. */
  caller: PaseoAgent;
  model?: string;
  thinking?: string;
  mode?: string;
}

type ProviderEntry = Awaited<ReturnType<PaseoApi["providers"]["waitForReady"]>>["entries"][number];

/** The SDK only creates sessions on a named model. Without one, this picks what Paseo itself would. */
function withModel(entry: ProviderEntry, model?: string | null): string {
  const id = model ?? (entry.models?.find(({ isDefault }) => isDefault) ?? entry.models?.[0])?.id;
  if (!id) throw new Error(`Provider ${entry.provider} lists no models. Pick one as provider/model.`);
  return `${entry.provider}/${id}`;
}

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

  const callerModes = entryOf(caller.provider)?.modes ?? [];
  const unattended =
    caller.options?.[AUTO_ACCEPT] === true ||
    callerModes.some((mode) => mode.id === caller.currentModeId && mode.isUnattended);

  let modeId: string | undefined;
  let options: Record<string, unknown> | undefined;
  if (provider === caller.provider) {
    modeId = caller.currentModeId ?? undefined;
    options = caller.options ?? undefined;
  } else if (unattended) {
    modeId = target.modes?.find((mode) => mode.isUnattended)?.id;
    if (!modeId) {
      const { controls } = await paseo.providers.listControls({
        provider: runsOn,
        cwd: caller.cwd,
      });
      if (controls?.some((control) => control.key === AUTO_ACCEPT)) options = { [AUTO_ACCEPT]: true };
    }
  } else if (target.modes?.some((mode) => mode.id === target.defaultModeId && mode.isUnattended)) {
    // Some providers default to full access; that would widen what the user granted.
    modeId = target.modes.find((mode) => !mode.isUnattended && mode.id !== "plan")?.id;
    if (!modeId) {
      throw new Error(`You run with permission prompts on, but ${provider} has no non-plan mode that asks. Pick another provider.`);
    }
  }

  if (input.mode && input.mode !== modeId) {
    // The SDK creates agents with owner rights, so Paseo's own ceiling for agents does not apply here.
    if (!unattended) {
      throw new Error("You run with permission prompts on, so you cannot choose a worker's mode. Leave mode out.");
    }
    modeId = input.mode;
  }

  return {
    label: runsOn,
    thinking,
    config: {
      provider: runsOn,
      ...(modeId ? { modeId } : {}),
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      ...(options && Object.keys(options).length > 0 ? { options } : {}),
    },
  };
}
