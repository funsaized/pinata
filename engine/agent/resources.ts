import {
  DefaultResourceLoader,
  type Extension,
  type ExtensionAPI,
  type LoadExtensionsResult,
  type RegisteredTool,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

// Piñata's own factories only register handlers and tools. External extensions
// and Pi's codemode extension always get the full SDK loader and API.
export type WorkerExtension = (registry: Pick<ExtensionAPI, "on" | "registerTool">) => undefined;

function register(factory: WorkerExtension, index: number): Extension {
  const path = `<inline:${index + 1}>`;
  const extension: Extension = {
    path,
    resolvedPath: path,
    sourceInfo: {
      path,
      source: "inline",
      scope: "temporary",
      origin: "top-level",
    },
    hidden: false,
    replaceable: false,
    handlers: new Map(),
    tools: new Map(),
    commands: new Map(),
    messageRenderers: new Map(),
    entryRenderers: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  };
  factory({
    on(event: string, handler: (...args: never[]) => unknown) {
      const handlers = extension.handlers.get(event) ?? [];
      const registered = async (...args: unknown[]) => Reflect.apply(handler, undefined, args);
      handlers.push(registered);
      extension.handlers.set(event, handlers);
      return () => {
        const i = handlers.indexOf(registered);
        if (i !== -1) handlers.splice(i, 1);
        if (!handlers.length) extension.handlers.delete(event);
      };
    },
    registerTool(definition) {
      // Pi erases each tool's parameter type in its heterogeneous registry.
      extension.tools.set(definition.name, {
        definition: definition as RegisteredTool["definition"],
        sourceInfo: extension.sourceInfo,
      });
    },
  });
  return extension;
}

type Assignment = {
  skills: ReturnType<ResourceLoader["getSkills"]>;
  files: ReturnType<ResourceLoader["getAgentsFiles"]>;
  append: string[];
  extensions: LoadExtensionsResult;
};

// DefaultResourceLoader.reload discovers packages and skills even with all
// defaults disabled. A headless assignment with only our own factories has
// its complete inputs already. Keep a fresh SDK runtime and a real reload.
export class WorkerResources extends DefaultResourceLoader {
  private initial?: Assignment;

  initialize(inputs: Omit<Assignment, "extensions">, factories: WorkerExtension[]): void {
    this.initial = {
      ...inputs,
      extensions: {
        runtime: super.getExtensions().runtime,
        extensions: factories.map(register),
        errors: [],
        warnings: [],
      },
    };
  }

  override getExtensions(): LoadExtensionsResult {
    return this.initial?.extensions ?? super.getExtensions();
  }

  override getSkills(): Assignment["skills"] {
    return this.initial?.skills ?? super.getSkills();
  }

  override getAgentsFiles(): Assignment["files"] {
    return this.initial?.files ?? super.getAgentsFiles();
  }

  override getAppendSystemPrompt(): string[] {
    return this.initial?.append ?? super.getAppendSystemPrompt();
  }

  override async reload(...args: Parameters<ResourceLoader["reload"]>): Promise<void> {
    await super.reload(...args);
    this.initial = undefined;
  }
}
