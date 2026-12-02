import { BRAIN_COMMANDS, GarthBrainKind } from "@hq/protocol";

export const BRAIN_COMMAND_HELP = [
  "/harnesses — list available harnesses",
  "/harnesses <harness> — list its model IDs and switch commands",
  "/harnesses <harness> <model-id> — select a harness and model",
  "/harness <harness> [model-id]",
  "/model <model-id>",
  "/models [harness]",
  "Use default as the model ID to restore the harness default.",
].join("\n");

export interface BrainCommand { name: string; args: string[] }
export function parseBrainCommand(text: string): BrainCommand | undefined {
  const parts = text.trim().split(/\s+/);
  const name = parts[0].toLowerCase();
  if (!BRAIN_COMMANDS.some((command) => command.name === name)) return;
  const args = parts.slice(1);
  if (name === "/harnesses" && args.length === 1) return { name: "/models", args };
  if (name === "/harnesses" && args.length === 2) return { name: "/harness", args };
  return { name: name === "/brain" ? "/harness" : name, args };
}

export function commandBrain(value: string): GarthBrainKind {
  const name = value.toLowerCase();
  const kind = GarthBrainKind.safeParse(name === "claude" ? "claude-code" : name);
  if (!kind.success) throw new Error(`Unknown harness ${value}. Use /harnesses to list the available harnesses.`);
  return kind.data;
}
