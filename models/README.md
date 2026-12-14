# Models served to the browser

- `grpo_fc/iter_010/` — Qwen3-0.6B distilled from the GRPO checkpoint (Qwen3-4B-Instruct-2507 + LoRA, iteration 10),
  quantization-aware fine-tuned, WebLLM q4f16_1 weights (~331 MB). Agreement with the 4B teacher on 657 held-out
  decisions: 98.3% (q4). Built by `scripts/distill_pipeline.sh` in https://github.com/JaeikBae/pokerogue-ai.
- `lib/Qwen3-0.6B-q4f16_1_cs1k-webgpu.wasm` — WebLLM's prebuilt Qwen3-0.6B q4f16_1 model library (Apache-2.0,
  https://github.com/mlc-ai/binary-mlc-llm-libs, web-llm-models/v0_2_87/base), self-hosted.

Base model: Qwen3-0.6B by the Qwen team (Apache-2.0).
