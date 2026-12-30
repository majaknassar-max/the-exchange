// Models are called through server/_core/ai.ts. This file is kept for code
// that imports it: complete() answers through ai.ts, billed to the site's
// owner like any other call. New code calls generateResponse from "./ai".
import { generateResponse } from "./ai";

export interface LlmInput {
  system?: string;
  prompt: string;
  maxTokens?: number;
}

/** @deprecated Call generateResponse from server/_core/ai. Its usage shows under the feature "llm". */
export async function complete(input: LlmInput): Promise<string> {
  const result = await generateResponse({
    feature: "llm",
    instructions: input.system,
    input: input.prompt,
    maxOutputTokens: input.maxTokens,
  });
  return result.outputText;
}
