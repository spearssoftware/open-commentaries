/** Model IDs used by the pipeline: Claude modernizes, GPT (a different family) verifies. */
export const MODELS = {
  claude: "claude-opus-5-5",
  gpt: "gpt-6-luna",
} as const;

export type ModelFamily = keyof typeof MODELS;
