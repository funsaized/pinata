import {
  delegatesModel,
  DomainError,
  type CallerAuthority,
  type ModelRef,
} from "../contracts/common.ts";
import type { FrozenWorker, ModelSource, WorkerRequest } from "../contracts/commands.ts";
import type { Config, ModelLayers } from "../contracts/config.ts";
import type { AgentDefinition } from "../contracts/definition.ts";

type Selection = { model: ModelRef; modelSource: ModelSource };
type ModelOptions = {
  request: WorkerRequest;
  definition: AgentDefinition;
  config: Config;
  modelLayers?: ModelLayers;
  parentModel?: ModelRef;
  caller: CallerAuthority;
  backend: FrozenWorker["backend"];
  supportsFallbacks: boolean;
  available(model: ModelRef): boolean | Promise<boolean>;
};

function primaryModel({
  request,
  definition,
  config,
  modelLayers,
  parentModel,
}: ModelOptions): Selection {
  if (request.model) return { model: request.model, modelSource: { kind: "task" } };
  if (Object.hasOwn(config.models, request.agent)) {
    const layer = modelLayers?.[`models.${request.agent}`];
    return {
      model: config.models[request.agent],
      modelSource: { kind: "agent-config", ...(layer ? { layer } : {}) },
    };
  }
  if (definition.model) {
    const separator = definition.model.indexOf("/");
    return {
      model: {
        provider: definition.model.slice(0, separator),
        id: definition.model.slice(separator + 1),
        thinking: definition.modelSettings.reasoning?.effort ?? "off",
      },
      modelSource: { kind: "definition" },
    };
  }
  if (config.models.default) {
    const layer = modelLayers?.["models.default"];
    return {
      model: config.models.default,
      modelSource: { kind: "default-config", ...(layer ? { layer } : {}) },
    };
  }
  if (parentModel) return { model: parentModel, modelSource: { kind: "parent" } };
  throw new DomainError("unsupported", `No model was resolved for ${request.agent}`, "model");
}

export async function resolveModel(
  options: ModelOptions,
): Promise<Selection & { fallbacks: ModelRef[] }> {
  const { request, caller, definition, config, modelLayers, backend } = options;
  const primary = primaryModel(options);
  let fallbacks = definition.pinata.fallbacks;
  let layer: ModelLayers[string] | undefined;
  if (Object.hasOwn(config.fallbacks, request.agent)) {
    fallbacks = config.fallbacks[request.agent];
    layer = modelLayers?.[`fallbacks.${request.agent}`];
  } else if (!fallbacks.length) {
    fallbacks = config.fallbacks.default ?? [];
    layer = modelLayers?.["fallbacks.default"];
  }
  if (fallbacks.length && !options.supportsFallbacks)
    throw new DomainError(
      "unsupported",
      `Backend ${backend} does not support explicit model fallbacks`,
      "fallbacks",
    );

  // Keep the original fallback positions even when the grant excludes a candidate.
  const choices = [primary.model, ...fallbacks];
  const override = caller.kind === "worker" && request.model;
  const availability = await Promise.all(
    choices.map((model) => {
      if (override && !delegatesModel(caller.grants, model)) return false;
      return options.available(model);
    }),
  );
  const index = availability.findIndex(Boolean);
  if (index < 0)
    throw new DomainError(
      "unsupported",
      override
        ? `No granted model is available for ${request.agent}. Omit model to use the configured selection.`
        : `None of the configured models is available for ${request.agent}`,
      "model",
    );
  if (index === 0) return { ...primary, fallbacks };
  return {
    model: choices[index],
    modelSource: { kind: "fallback", index, ...(layer ? { layer } : {}) },
    fallbacks,
  };
}
