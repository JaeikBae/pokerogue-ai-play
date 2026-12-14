/**
 * The trained model in the browser: Qwen3-0.6B distilled from the GRPO checkpoint (4B, iteration 10),
 * q4f16_1 weights run by WebLLM on WebGPU. Files (scripts/export_web.sh) live next to the page:
 *   models/grpo_fc/iter_010/                weights, tensor-cache.json, mlc-chat-config.json, tokenizer
 *   models/lib/Qwen3-0.6B-q4f16_1_cs1k-webgpu.wasm   WebLLM's prebuilt Qwen3-0.6B q4f16_1 library (self-hosted)
 * WebLLM keeps the weights in the browser's Cache Storage, so only the first visit downloads ~330 MB.
 *
 * The prompt is the training prompt, token for token: raw chatml text (the 4B teacher's chat template,
 * no thinking block) sent through the plain completion API, built by prompt.ts from the live game.
 */
import type { MLCEngine, AppConfig, InitProgressReport } from "@mlc-ai/web-llm";
import type { Decision } from "./types";
import { buildMessages, observeFrame, parseAnswer, parseForecast } from "./prompt";

export const MODEL_LABEL = "모델 0.6B (GRPO 10회)";
const MODEL_ID = "prai-qwen3-0.6b-grpo_fc-iter010";
const MODEL_DIR = "models/grpo_fc/iter_010/";
const MODEL_LIB = "models/lib/Qwen3-0.6B-q4f16_1_cs1k-webgpu.wasm";
const MAX_NEW_TOKENS = 160;

export type ModelState = "idle" | "nogpu" | "loading" | "ready" | "error";

export interface ModelAnswer {
  index: number;
  reason: string;
  forecast?: { wave: number; clear: number };
  raw: string;
  ms: number;
  promptTokens?: number;
  /** The raw prompt exactly as sent, and the frame it was built from (for checks against prompt.py). */
  prompt: string;
  frame?: unknown;
}

/** chatml as the Qwen3-4B-Instruct-2507 template renders [system, user] with add_generation_prompt. */
export function chatml(messages: { role: string; content: string }[]): string {
  return messages.map(m => `<|im_start|>${m.role}\n${m.content}<|im_end|>\n`).join("") + "<|im_start|>assistant\n";
}

export class BrowserModel {
  state: ModelState = "idle";
  progress = 0;
  progressText = "";
  error = "";
  private engine: MLCEngine | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  readonly stats = { n: 0, totalMs: 0, invalid: 0 };
  /** The last answer (prompt, raw text, timing), for checks from the console. */
  last: ModelAnswer | { raw: string; prompt: string; ms: number; invalid: true; frame: unknown } | null = null;

  constructor(private onChange: () => void) {
    if (!("gpu" in navigator)) {
      this.state = "nogpu";
    }
  }

  private appConfig(): AppConfig {
    const base = document.baseURI;
    return {
      model_list: [
        {
          // WebLLM appends "resolve/main/" (Hugging Face layout) unless the URL has a /resolve/.../ part. A fragment
          // satisfies that check, and every file URL is resolved relative to it, which drops the fragment.
          model: `${new URL(MODEL_DIR, base).href}#/resolve/main/`,
          model_id: MODEL_ID,
          model_lib: new URL(MODEL_LIB, base).href,
          overrides: { context_window_size: 4096 },
        },
      ],
    } as AppConfig;
  }

  /** True when an earlier visit already stored the weights (no big download needed). */
  async cached(): Promise<boolean> {
    if (this.state === "nogpu") {
      return false;
    }
    try {
      const { hasModelInCache } = await import("@mlc-ai/web-llm");
      return await hasModelInCache(MODEL_ID, this.appConfig());
    } catch {
      return false;
    }
  }

  async load(): Promise<void> {
    if (this.state === "loading" || this.state === "ready" || this.state === "nogpu") {
      return;
    }
    this.state = "loading";
    this.progress = 0;
    this.progressText = "준비 중…";
    this.onChange();
    try {
      const adapter = await (navigator as any).gpu?.requestAdapter?.();
      if (!adapter) {
        this.state = "nogpu";
        this.onChange();
        return;
      }
      const { CreateMLCEngine } = await import("@mlc-ai/web-llm");
      this.engine = await CreateMLCEngine(MODEL_ID, {
        appConfig: this.appConfig(),
        initProgressCallback: (r: InitProgressReport) => {
          this.progress = r.progress;
          this.progressText = r.text;
          this.onChange();
        },
      });
      // The first generation compiles the GPU shaders (~15 s); do it now, not on the first decision.
      this.progressText = "GPU 준비 중…";
      this.onChange();
      await this.engine.completions.create({ prompt: "<|im_start|>user\n안녕<|im_end|>\n<|im_start|>assistant\n", max_tokens: 4, temperature: 0 });
      this.state = "ready";
    } catch (e) {
      console.error("[pokerogue-ai] model load failed", e);
      this.state = "error";
      this.error = (e as Error).message ?? String(e);
    }
    this.onChange();
  }

  /** The model's answer for this decision, or null when it gave no usable action (caller falls back). */
  choose(d: Decision): Promise<ModelAnswer | null> {
    // One generation at a time on the engine.
    const run = this.queue.then(() => this.generate(d));
    this.queue = run.catch(() => null);
    return run;
  }

  private async generate(d: Decision): Promise<ModelAnswer | null> {
    if (!this.engine) {
      return null;
    }
    const obs = observeFrame();
    const prompt = chatml(buildMessages(obs, d));
    const t0 = performance.now();
    const res = await this.engine.completions.create({
      prompt,
      max_tokens: MAX_NEW_TOKENS,
      temperature: 0,
      stop: ["<|im_end|>"],
    });
    const ms = performance.now() - t0;
    const raw = res.choices[0]?.text ?? "";
    const { reason, index } = parseAnswer(raw, d.actions.length);
    const fc = parseForecast(raw);
    this.stats.n++;
    this.stats.totalMs += ms;
    if (index === null) {
      this.stats.invalid++;
      this.last = { raw, prompt, ms, invalid: true, frame: { obs, decision: d } };
      console.warn("[pokerogue-ai] model answer without a legal action", raw);
      return null;
    }
    const ans: ModelAnswer = {
      index,
      reason,
      forecast: fc.wave !== null ? { wave: fc.wave, clear: fc.clear ?? 0 } : undefined,
      raw,
      ms,
      promptTokens: res.usage?.prompt_tokens,
      prompt,
      frame: { obs, decision: d },
    };
    this.last = ans;
    return ans;
  }
}
