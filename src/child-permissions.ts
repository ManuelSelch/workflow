import type { ExtensionAPI, DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import type { AgentDef, ValidTool } from "./types.ts";

const READ_ONLY = new Set(["read", "grep", "find", "ls"]);

/** Fail closed: children get only their declared builtin tools, never extension tools. */
export function childPermissions(def: AgentDef) {
  const tools: ValidTool[] = def.name === "reviewer"
    ? def.tools.filter((name) => READ_ONLY.has(name))
    : [...def.tools];
  return {
    tools,
    isolate: tools.some((name) => !READ_ONLY.has(name)),
    allows: (name: string, source: string | undefined) =>
      source === "builtin" && tools.includes(name as ValidTool),
  };
}

/** Keep provider/auth hooks but remove extension tools, including builtin overrides. */
export function childPermissionOptions(policy: ReturnType<typeof childPermissions>): Pick<NonNullable<ConstructorParameters<typeof DefaultResourceLoader>[0]>,  "extensionFactories" | "extensionsOverride"> {
  return {
    extensionFactories: [{ name: "child-permissions", factory: childPermissionExtension(policy) }],
    extensionsOverride: (loaded) => {
      for (const extension of loaded.extensions) extension.tools.clear();
      // Permission checks run after any tool-input transformations.
      loaded.extensions.sort((a, b) => Number(a.path === "<inline:child-permissions>") - Number(b.path === "<inline:child-permissions>"));
      return loaded;
    },
  };
}

/** Enforce the allowlist even for tools registered later, or called through other tools. */
export function childPermissionExtension(policy: ReturnType<typeof childPermissions>) {
  return (pi: ExtensionAPI) => {
    pi.on("tool_call", (event) => {
      const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
      if (!policy.allows(event.toolName, tool?.sourceInfo?.source))
        return { block: true, reason: `Child tool permission denied: ${event.toolName}` };
    });
  };
}
