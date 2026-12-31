import type { ModelInfo } from "./protocol";

/** The model to use for a saved choice. Claude's ids are families ("opus" = its newest version);
 *  choices and chats saved earlier with a version ("claude-opus-5-5") move to their family. */
export function chosenModel(p: { models: ModelInfo[]; defaultModel?: string }, saved?: string): ModelInfo | undefined {
  const family = saved?.match(/^claude-([a-z]+)-/)?.[1];
  const byId = (id?: string) => (id ? p.models.find((m) => m.id === id) : undefined);
  return byId(saved) || byId(family) || byId(p.defaultModel) || p.models[0];
}
