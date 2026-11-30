/** Explicitly granted test-only tool; does not read or modify the supplied profile. */
import { Type } from "@sinclair/typebox";
export default function (pi: any) {
  pi.registerTool({
    name: "integration_active_tools",
    label: "Integration active tools",
    description: "Report the active tool names for a restricted-loadout integration fixture.",
    parameters: Type.Object({}),
    async execute() {
      const tools = pi.getActiveTools();
      if (!Array.isArray(tools) || tools.some((name: unknown) => typeof name !== "string")) throw new Error("Active tool list unavailable");
      return { content: [{ type: "text", text: JSON.stringify([...tools].sort()) }], details: {} };
    },
  });
}
