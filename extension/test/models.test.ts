import { describe, expect, it } from "vitest";
import { chosenModel } from "../src/shared/models";

const claude = { models: [{ id: "opus", name: "Opus 9" }, { id: "sonnet", name: "Sonnet 9" }], defaultModel: "opus" };

describe("chosenModel", () => {
  it("keeps a saved choice", () => expect(chosenModel(claude, "sonnet")?.id).toBe("sonnet"));
  it("moves a saved version to its family", () => expect(chosenModel(claude, "claude-sonnet-5-5")?.id).toBe("sonnet"));
  it("falls back to the default", () => {
    expect(chosenModel(claude, "claude-gone-1")?.id).toBe("opus");
    expect(chosenModel(claude)?.id).toBe("opus");
  });
  it("leaves ChatGPT models alone", () => expect(chosenModel({ models: [{ id: "gpt-a", name: "A" }, { id: "gpt-b", name: "B" }] }, "gpt-b")?.id).toBe("gpt-b"));
});
