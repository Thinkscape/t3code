import { ProviderInstanceId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { isOmpPlanModeSelection, ompModelCapabilities } from "./thinkingCapabilities.ts";
it("uses OMP thinking.efforts without inventing unsupported levels", () => {
  const capabilities = ompModelCapabilities(
    { reasoning: true, thinking: { efforts: ["low", "high", "max"] } },
    "high",
  );
  const thinking = capabilities.optionDescriptors?.[0];
  expect(thinking?.type === "select" ? thinking.options.map((option) => option.id) : []).toEqual([
    "low",
    "high",
    "max",
  ]);
});

it("offers Plan as a mode on every model, including ones without thinking levels", () => {
  for (const model of [{ reasoning: true, thinking: { efforts: ["low"] } }, { reasoning: false }]) {
    const mode = ompModelCapabilities(model, undefined).optionDescriptors?.find(
      (descriptor) => descriptor.id === "mode",
    );
    expect(mode?.type === "select" ? mode.options.map((option) => option.id) : []).toEqual([
      "default",
      "plan",
    ]);
  }
  const selection = {
    instanceId: ProviderInstanceId.make("omp"),
    model: "anthropic/claude-opus-5-5",
  };
  expect(isOmpPlanModeSelection({ ...selection, options: [{ id: "mode", value: "plan" }] })).toBe(
    true,
  );
  expect(isOmpPlanModeSelection(selection)).toBe(false);
});

it("offers omp's Fast and Ultrafast only on models omp serves them for", () => {
  const speedOptions = (model: object) => {
    const speed = ompModelCapabilities(model, undefined).optionDescriptors?.find(
      (descriptor) => descriptor.id === "serviceTier",
    );
    return speed?.type === "select" ? speed.options.map((option) => option.label) : [];
  };
  const codex = {
    provider: "openai-codex",
    api: "openai-codex-responses",
    identity: { class: "openai" },
  };
  expect(speedOptions({ ...codex, serviceTiers: ["priority", "ultrafast"] })).toEqual([
    "Standard",
    "Fast",
    "Ultrafast",
  ]);
  // Codex models get Ultrafast only when discovery lists it.
  expect(speedOptions({ ...codex, serviceTiers: ["priority"] })).toEqual(["Standard", "Fast"]);
  const claude = { api: "anthropic-messages", identity: { class: "anthropic" } };
  expect(speedOptions({ ...claude, provider: "anthropic" })).toEqual(["Standard", "Fast"]);
  // Bedrock accepts the Anthropic tier but never serves it.
  expect(speedOptions({ ...claude, provider: "amazon-bedrock" })).toEqual([]);
  expect(
    speedOptions({
      provider: "ollama-cloud",
      api: "openai-completions",
      identity: { class: "deepseek" },
    }),
  ).toEqual([]);
});
