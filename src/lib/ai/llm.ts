import { env } from "@/lib/env";

/**
 * Claude through the Anthropic Messages API, with tool use. Kept to plain fetch so the worker and the
 * web app share it with no SDK to keep in step. If the main model is busy (429/529/5xx) the fast model
 * answers instead. Without a key, callers fall back to the rule-based agent (lib/agent/offline.ts).
 */

export type ToolDef = { name: string; description: string; input_schema: Record<string, unknown> };

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export type LlmMessage = { role: "user" | "assistant"; content: string | ContentBlock[] };

export type LlmResponse = {
  content: ContentBlock[];
  stopReason: string;
  model: string;
  usage: { input: number; output: number };
};

export function llmAvailable() {
  return !!env.anthropicKey;
}

export class LlmError extends Error {
  constructor(
    message: string,
    public retryable: boolean,
  ) {
    super(message);
  }
}

export async function chat(opts: {
  system: string;
  messages: LlmMessage[];
  tools?: ToolDef[];
  fast?: boolean;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}): Promise<LlmResponse> {
  if (!llmAvailable()) throw new LlmError("No language model key is set (ANTHROPIC_API_KEY).", false);
  const chain = opts.fast ? [env.fastModel] : [env.model, env.fastModel];
  let last: unknown;
  for (const model of chain) {
    try {
      return await call(model, opts);
    } catch (e) {
      last = e;
      if (!(e instanceof LlmError) || !e.retryable) throw e;
    }
  }
  throw last instanceof Error ? last : new LlmError(String(last), true);
}

async function call(model: string, opts: Parameters<typeof chat>[0]): Promise<LlmResponse> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 45_000);
  try {
    const res = await fetch(`${env.llmBaseUrl}/v1/messages`, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "content-type": "application/json", "x-api-key": env.anthropicKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model,
        max_tokens: opts.maxTokens ?? 1024,
        temperature: opts.temperature ?? 0.4,
        // The system prompt and tool list are the same for every chat of a business: cache them.
        system: [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }],
        messages: opts.messages,
        ...(opts.tools?.length ? { tools: opts.tools } : {}),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      content?: ContentBlock[];
      stop_reason?: string;
      model?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      error?: { message?: string };
    };
    if (!res.ok) throw new LlmError(json.error?.message ?? `Model server answered ${res.status}`, res.status === 429 || res.status === 529 || res.status >= 500);
    return {
      content: json.content ?? [],
      stopReason: json.stop_reason ?? "end_turn",
      model: json.model ?? model,
      usage: { input: json.usage?.input_tokens ?? 0, output: json.usage?.output_tokens ?? 0 },
    };
  } catch (e) {
    if (e instanceof LlmError) throw e;
    throw new LlmError(e instanceof Error ? e.message : String(e), true);
  } finally {
    clearTimeout(timer);
  }
}

export const textOf = (blocks: ContentBlock[]) =>
  blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
