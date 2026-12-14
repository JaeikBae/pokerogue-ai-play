# PokeRogue AI: play in your browser

An unofficial, non-commercial fan project: the real PokeRogue game with an AI that plays it and explains
every choice. A yellow box marks the button the AI presses, and the side panel lists every option with
the AI's reason.

Play: https://jaeikbae.github.io/pokerogue-ai-play/

- Controls: 새 게임 (new run), ⏭ 한 단계 (one decision), ▶ 자동 (auto), AI speed 1x-max, game speed 1x-10x
  (`?praiGameSpeed=5` in the URL), sound on/off.
- The current AI is a rule-based baseline. A small trained language model that runs in your browser
  (WebGPU) is in progress.

Credits and licenses: see [NOTICE.txt](NOTICE.txt). PokeRogue is AGPL-3.0 (see [LICENSE](LICENSE));
the AI overlay source and build scripts are in [source/](source/). PokeRogue logos and the background
music are not included (only the short heal and evolution jingles the game waits on).
