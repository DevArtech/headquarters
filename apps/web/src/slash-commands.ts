import { BRAIN_COMMANDS, BRAIN_NAME, type GarthBrainKind } from "@hq/protocol";

const commands = [
  ...BRAIN_COMMANDS,
  { name: "/reboot", parameters: [], signature: "", description: "Restart G.A.R.T.H." },
] as const;

export function slashSuggestions(text: string, brains: readonly GarthBrainKind[], currentModel?: string) {
  if (!text.startsWith("/") || /[\r\n]/.test(text)) return;
  const [token, ...args] = text.split(/[ \t]+/);
  const name = token.toLowerCase();
  const command = commands.find((item) => item.name === name);
  if (!args.length) {
    const matches = commands.filter((item) => item !== command && item.name.startsWith(name));
    if (command) matches.unshift(command);
    const options = matches.map((item) => ({
      label: item.name,
      signature: item.signature,
      description: item.description,
      value: item.parameters.length ? `${item.name} ` : item.name,
    }));
    if (options.length) return { options, partialCommand: !command };
    return;
  }

  const parameter = command?.parameters[args.length - 1];
  if (!command || !parameter) return;
  const prefix = args.at(-1) ?? "";
  const choices = parameter === "harness"
    ? brains.map((brain) => ({ label: brain, description: BRAIN_NAME[brain] }))
    : [
      { label: "default", description: "Use the harness default" },
      ...(command.name === "/model" && currentModel && currentModel !== "default"
        ? [{ label: currentModel, description: "Current model" }] : []),
    ];
  const options = choices.filter(({ label }) => label.toLowerCase().startsWith(prefix.toLowerCase())).map((choice) => ({
    ...choice,
    signature: "",
    value: [name, ...args.slice(0, -1), choice.label].join(" ") +
      (args.length < command.parameters.length ? " " : ""),
  })).filter((option) => option.value !== text);
  const hint = parameter === "model-id"
    ? `Enter a model ID. Use /models${args.length > 1 ? " <harness>" : ""} to list IDs.`
    : "Choose an available harness.";
  return { options, usage: `${name} ${command.signature}`, hint };
}
