/**
 * In-browser AI agent for the real PokeRogue client.
 *
 * Loaded by the game (see scripts/patch-client.sh). It plays the real game through its own UI:
 * at each decision it picks an action, draws a box around the UI element it is about to select
 * (with the reason next to it), waits according to the speed setting, then presses the buttons.
 *
 * Controls (top-right overlay): new run, step, auto/pause, speed 1x/2x/5x/10x/max.
 */
import { globalScene } from "#app/global-scene";
import { AudioManager } from "#audio/audio-manager";
import { activeOverrides } from "#app/overrides";
import { getGameMode } from "#app/game-mode";
import { settings } from "#app/global-settings-manager";
import { speciesDataRegistry } from "#app/global-species-data-registry";
import { allMoves } from "#data/data-lists";
import { Button } from "#enums/buttons";
import { Command } from "#enums/command";
import { GameModes } from "#enums/game-modes";
import { GameSpeed } from "#enums/game-speed";
import { MoveId } from "#enums/move-id";
import { PartyUiMode } from "#enums/party-ui-mode";
import { SpeciesId } from "#enums/species-id";
import { UiMode } from "#enums/ui-mode";
import { PlayerPokemon } from "#field/pokemon";
import type { Pokemon } from "#field/pokemon";
import { SelectStarterPhase } from "#phases/select-starter-phase";
import { getStarterMoves } from "#ui/utils/starter-select-ui-utils";
import { PartyOption } from "#ui/handlers/party-ui-handler";
import { TmModifierType } from "#modifiers/modifier-type";
import { greedyChoice } from "./policies";
import type { Decision, LegalAction } from "./types";

const LANG = "ko";

const SPEEDS = [
  { label: "1×", think: 1400, msg: 700 },
  { label: "2×", think: 700, msg: 350 },
  { label: "5×", think: 280, msg: 120 },
  { label: "10×", think: 120, msg: 40 },
  { label: "최대", think: 0, msg: 0 },
];
/** Game animation speed, separate from the AI's pacing. The game divides every tween/timer duration by
 * settings.general.gameSpeed, where NORMAL (3) is the game's own 1x; values above TURBO (5) go past what
 * the game's settings menu offers. */
const GAME_SPEEDS = [
  { label: "1×", value: GameSpeed.NORMAL },
  { label: "2×", value: 6 },
  { label: "3×", value: 9 },
  { label: "5×", value: 15 },
  { label: "10×", value: 30 },
];

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

class Agent {
  auto = false;
  stepTokens = 0;
  speed = 1;
  busy = false;
  lastMsgAt = 0;
  runs: { wave: number; result: string }[] = [];
  private overlay!: HTMLDivElement;
  private boxEl!: HTMLDivElement;
  private tagEl!: HTMLDivElement;
  private panel!: HTMLDivElement;
  private statusEl!: HTMLSpanElement;
  private canvas: HTMLCanvasElement | null = null;
  private wantNewRun = false;
  private ended = false;

  install() {
    this.buildUi();
    this.setSpeed(1);
    // ?praiGameSpeed=5 (a multiplier from GAME_SPEEDS) wins over the remembered choice, for automated tests.
    const qs = new URLSearchParams(location.search).get("praiGameSpeed");
    const fromUrl = qs ? GAME_SPEEDS.findIndex(x => x.label === `${qs}×`) : -1;
    const g = fromUrl >= 0 ? fromUrl : Number(localStorage.getItem("praiGameSpeed") ?? 1);
    this.setGameSpeed(g >= 0 && g < GAME_SPEEDS.length ? g : 1);
    setInterval(() => this.loop(), 40);
    window.addEventListener("resize", () => this.hideBox());
  }

  // #region UI

  private buildUi() {
    const css = document.createElement("style");
    css.textContent = `
      body { padding-right: 380px !important; background: #0b0d12; }
      #prai-bar { position: fixed; top: 10px; right: 10px; width: 360px; box-sizing: border-box; z-index: 9999; display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
        background: rgba(12,14,20,.82); padding: 8px 10px; border-radius: 10px; font: 13px system-ui, "Malgun Gothic", sans-serif;
        color: #e8ebf2; box-shadow: 0 4px 16px rgba(0,0,0,.4); }
      #prai-bar button { font: inherit; color: #e8ebf2; background: #262c3a; border: 1px solid #3a4256; border-radius: 6px;
        padding: 4px 9px; cursor: pointer; }
      #prai-bar button:hover { border-color: #6ea8ff; }
      #prai-bar .lbl { font-size: 11px; color: #8b93a7; }
      #prai-bar button.on { background: #6ea8ff; color: #0b1020; border-color: #6ea8ff; font-weight: 700; }
      .prai-preview { background: #2b2a14; border: 1px solid #6b6420; color: #ffe27a; border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; font-size: 12px; }
      #prai-bar .br { flex-basis: 100%; height: 0; }
      #prai-bar .lbl { width: 56px; }
      #prai-bar .sep { width: 1px; height: 20px; background: #3a4256; margin: 0 2px; }
      #prai-status { color: #9aa3b8; font-size: 12px; margin-left: 4px; width: 100%; }
      #prai-box { position: fixed; z-index: 9998; border: 3px solid #ffd23f; border-radius: 6px; pointer-events: none;
        box-shadow: 0 0 0 2px rgba(0,0,0,.55), 0 0 18px rgba(255,210,63,.65); display: none; transition: all .12s ease; }
      #prai-tag { position: fixed; z-index: 9999; pointer-events: none; display: none; max-width: 420px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        background: #ffd23f; color: #1a1400; font: 600 13px system-ui, "Malgun Gothic", sans-serif; padding: 4px 8px;
        border-radius: 5px; box-shadow: 0 2px 8px rgba(0,0,0,.45); }
      #prai-panel { position: fixed; right: 10px; top: 96px; bottom: 10px; z-index: 9999; width: 360px; box-sizing: border-box; overflow: auto;
        background: rgba(12,14,20,.82); color: #e8ebf2; border-radius: 10px; padding: 10px 12px;
        font: 13px/1.45 system-ui, "Malgun Gothic", sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.4); }
      #prai-panel h4 { margin: 0 0 6px; font-size: 12px; color: #9aa3b8; font-weight: 600; letter-spacing: .04em; }
      #prai-panel .chosen { color: #ffd23f; font-weight: 700; }
      #prai-panel .why { margin-top: 4px; }
      #prai-panel ol { margin: 6px 0 0; padding-left: 20px; color: #b8c0d4; }
      #prai-panel li.pick { color: #ffd23f; }
      #prai-panel .psrc { margin-top: 6px; font-size: 11px; color: #9aa3b8; }
      #prai-panel li .lbl { display: block; }
      #prai-panel .pbar { display: inline-block; width: 220px; height: 6px; background: #262c3a; border-radius: 3px; vertical-align: middle; margin-right: 6px; }
      #prai-panel .pbar span { display: block; height: 100%; background: #6ea8ff; border-radius: 3px; }
      #prai-panel li.pick .pbar span { background: #ffd23f; }
      #prai-panel .pct { font-size: 11px; }
      #prai-panel .note { margin-top: 10px; font-size: 12px; color: #9aa3b8; }
      #prai-panel .runs { margin-top: 8px; color: #9aa3b8; font-size: 12px; }
    `;
    document.head.appendChild(css);

    const bar = document.createElement("div");
    bar.id = "prai-bar";
    const btn = (label: string, onClick: () => void, title = "") => {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = title;
      b.onclick = onClick;
      bar.appendChild(b);
      return b;
    };
    const sep = () => {
      const s = document.createElement("div");
      s.className = "sep";
      bar.appendChild(s);
    };
    btn("새 게임", () => this.newRun(), "새 런 시작");
    sep();
    btn("⏭ 한 단계", () => this.step(), "결정 하나만 진행 (→)");
    const autoBtn = btn("▶ 자동", () => this.toggleAuto(), "자동 진행 / 일시정지 (Space)");
    autoBtn.id = "prai-auto";
    sep();
    const label = (t: string) => {
      const br = document.createElement("div");
      br.className = "br";
      bar.appendChild(br);
      const l = document.createElement("span");
      l.className = "lbl";
      l.textContent = t;
      bar.appendChild(l);
    };
    const firstRowEnd = bar.lastElementChild;
    label("AI 속도");
    SPEEDS.forEach((s, i) => {
      const b = btn(s.label, () => this.setSpeed(i), `AI 판단 속도 ${s.label}`);
      b.dataset.speed = String(i);
    });
    label("게임 속도");
    GAME_SPEEDS.forEach((s, i) => {
      const b = btn(s.label, () => this.setGameSpeed(i), `게임 애니메이션 속도 ${s.label}`);
      b.dataset.gspeed = String(i);
    });
    // Sound starts muted (remembered per browser); the game's music keeps playing while paused otherwise.
    const muted = () => localStorage.getItem("praiMuted") !== "0";
    const soundBtn = btn("", () => {
      localStorage.setItem("praiMuted", muted() ? "0" : "1");
      applySound();
    }, "게임 소리 켜기 / 끄기");
    // Keep sound on the first row (new game / step / auto), speeds on their own rows.
    firstRowEnd?.after(soundBtn);
    const applySound = () => {
      globalScene.sound.mute = muted();
      soundBtn.textContent = muted() ? "🔇 소리 꺼짐" : "🔊 소리 켜짐";
    };
    applySound();
    this.statusEl = document.createElement("span");
    this.statusEl.id = "prai-status";
    bar.appendChild(this.statusEl);
    document.body.appendChild(bar);

    this.boxEl = document.createElement("div");
    this.boxEl.id = "prai-box";
    document.body.appendChild(this.boxEl);
    this.tagEl = document.createElement("div");
    this.tagEl.id = "prai-tag";
    document.body.appendChild(this.tagEl);

    this.panel = document.createElement("div");
    this.panel.id = "prai-panel";
    this.panel.innerHTML = `<h4>AI</h4><div>"새 게임"을 누르면 AI가 플레이를 시작해요.</div>
      <div class="note">지금 AI는 학습된 모델이 아니라 간단한 규칙(기대 데미지가 가장 큰 기술 등)으로 움직이는 기본 정책이에요.
      스스로 판단하고 설명하는 언어 모델을 학습 중이고, 끝나면 이 자리에 붙어요.</div>
      <div class="note">비공식 비상업 팬 프로젝트 · 게임: PokeRogue (pagefaultgames, AGPL-3.0)</div>`;
    document.body.appendChild(this.panel);
    // The control bar wraps to several rows; start the panel right below it.
    const placePanel = () => {
      this.panel.style.top = `${Math.ceil(bar.getBoundingClientRect().bottom) + 8}px`;
    };
    placePanel();
    window.addEventListener("resize", placePanel);
    new ResizeObserver(placePanel).observe(bar);
    setTimeout(() => { globalScene.game.scale.refresh(); window.dispatchEvent(new Event("resize")); }, 50);

    document.addEventListener(
      "keydown",
      e => {
        if (e.key === "ArrowRight" && e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          this.step();
        }
      },
      true,
    );
    this.overlay = bar;
  }

  private setSpeed(i: number) {
    this.speed = i;
    this.overlay.querySelectorAll<HTMLButtonElement>("button[data-speed]").forEach(b => {
      b.classList.toggle("on", Number(b.dataset.speed) === i);
    });
  }

  private setGameSpeed(i: number) {
    localStorage.setItem("praiGameSpeed", String(i));
    this.overlay.querySelectorAll<HTMLButtonElement>("button[data-gspeed]").forEach(b => {
      b.classList.toggle("on", Number(b.dataset.gspeed) === i);
    });
    // Set in memory only: values above TURBO are not valid in the game's own settings menu, so don't save them.
    (settings.general as any).gameSpeed = GAME_SPEEDS[i].value;
  }

  private toggleAuto() {
    this.auto = !this.auto;
    const b = document.getElementById("prai-auto")!;
    b.textContent = this.auto ? "⏸ 일시정지" : "▶ 자동";
    b.classList.toggle("on", this.auto);
  }

  private step() {
    this.stepTokens = 1;
  }

  private newRun() {
    this.wantNewRun = true;
    this.ended = false;
  }

  private setStatus(text: string) {
    this.statusEl.textContent = text;
  }

  private showBox(box: Box | null, tag: string) {
    const c = this.getCanvas();
    if (!box || !c) {
      this.hideBox();
      return;
    }
    const r = c.getBoundingClientRect();
    const sx = r.width / globalScene.game.canvas.width;
    const sy = r.height / globalScene.game.canvas.height;
    const pad = 4;
    const left = r.left + box.x * sx - pad;
    const top = r.top + box.y * sy - pad;
    const w = box.w * sx + pad * 2;
    const h = box.h * sy + pad * 2;
    Object.assign(this.boxEl.style, { display: "block", left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` });
    this.tagEl.textContent = tag;
    this.tagEl.style.display = "block";
    this.tagEl.style.maxWidth = `${Math.min(420, r.width - 8)}px`;
    const tw = this.tagEl.offsetWidth;
    const th = this.tagEl.offsetHeight;
    // Boxes inside the bottom menu window get their tag just above that window, so it never hides other options.
    const menuTop = r.top + r.height * 0.72;
    const tagTop = top >= menuTop - 8 ? menuTop - th - 4 : top - th - 6 < r.top ? top + h + 6 : top - th - 6;
    const tagLeft = Math.max(r.left + 4, Math.min(left, r.right - tw - 4));
    Object.assign(this.tagEl.style, { left: `${tagLeft}px`, top: `${tagTop}px` });
  }

  private hideBox() {
    this.boxEl.style.display = "none";
    this.tagEl.style.display = "none";
  }

  private pickWeight: number | undefined;
  private stopTeaching = false;
  private stuckSig = "";
  private previewSig = "";
  private stuckSince = 0;
  private pickSource: "model" | "rule" | undefined;

  private renderPanel(d: Decision, pick: number, reason: string, probs?: number[], source?: "model" | "rule") {
    const kindLabel: Record<string, string> = {
      command: "행동 선택",
      target: "공격 대상",
      faint_switch: "교체할 포켓몬",
      reward: "보상 선택",
      item_target: "아이템 대상",
      learn_move: "기술 배우기",
      release: "놓아줄 포켓몬",
      confirm: "확인",
      option: "선택지",
    };
    const esc = (s: string) => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
    const wave = globalScene.currentBattle?.waveIndex ?? "-";
    this.panel.innerHTML = `
      <h4>웨이브 ${wave} · ${kindLabel[d.kind] ?? d.kind} · 규칙 기반 AI</h4>
      <div class="chosen">▶ ${esc(d.actions[pick]?.label ?? "")}</div>
      <div class="why">${esc(reason)}</div>
      ${probs ? `<div class="psrc">${source === "model" ? "모델 출력 확률" : "규칙 점수 비중 (확률 아님)"}</div>` : ""}
      <ol>${d.actions
        .map((a, i) => {
          const pct = probs ? Math.round((probs[i] ?? 0) * 100) : null;
          const bar = pct === null ? "" : `<span class="pbar"><span style="width:${pct}%"></span></span><span class="pct">${pct}%</span>`;
          return `<li class="${i === pick ? "pick" : ""}"><span class="lbl">${esc(a.label)}</span>${bar}</li>`;
        })
        .join("")}</ol>
      ${this.runs.length ? `<div class="runs">지난 판: ${this.runs.slice(-8).map(r => `W${r.wave} ${r.result}`).join(" · ")}</div>` : ""}`;
  }

  private getCanvas(): HTMLCanvasElement | null {
    this.canvas ??= globalScene?.game?.canvas ?? document.querySelector("canvas");
    return this.canvas;
  }

  // #endregion

  // #region loop

  private async loop() {
    if (this.busy || !globalScene?.phaseManager) {
      return;
    }
    const phase = globalScene.phaseManager.getCurrentPhase();
    const phaseName = phase?.phaseName ?? "";
    const ui = globalScene.ui;
    const handler = ui?.getHandler() as any;

    if (this.wantNewRun && (phaseName === "TitlePhase" || this.ended) && ui.mode === UiMode.TITLE) {
      this.wantNewRun = false;
      this.startRun();
      return;
    }
    // "새 게임" while a title submenu (settings, load, ...) is open: back out to the title menu first.
    if (this.wantNewRun && (phaseName === "TitlePhase" || this.ended) && ui.mode !== UiMode.TITLE && ui.mode !== UiMode.MESSAGE) {
      if (Date.now() - this.lastMsgAt >= 250) {
        this.lastMsgAt = Date.now();
        handler?.processInput?.(Button.CANCEL);
      }
      return;
    }
    if (this.wantNewRun && phaseName !== "TitlePhase") {
      this.setStatus("타이틀 화면에서 시작할 수 있어요 (현재 런 진행 중)");
    }

    if (phaseName === "GameOverPhase" && !this.ended) {
      this.ended = true;
      const wave = globalScene.currentBattle?.waveIndex ?? 0;
      const won = Boolean((phase as any).isVictory);
      this.runs.push({ wave, result: won ? "클리어" : "패배" });
      this.setStatus(`게임 종료: 웨이브 ${wave} ${won ? "클리어" : "패배"} · 다시 하려면 "새 게임"`);
      // One run per start: auto play stops here instead of starting another run.
      if (this.auto) {
        this.toggleAuto();
      }
      this.stepTokens = 0;
    }

    // "Press A to continue" messages: advance at the chosen pace.
    if (
      (ui.mode === UiMode.MESSAGE || ui.mode === UiMode.EVOLUTION_SCENE || ui.mode === UiMode.EGG_HATCH_SCENE)
      && handler?.awaitingActionInput
      && (this.auto || this.stepTokens > 0 || phaseName !== "TitlePhase")
    ) {
      if (Date.now() - this.lastMsgAt >= SPEEDS[this.speed].msg) {
        this.lastMsgAt = Date.now();
        handler.processInput(Button.ACTION);
      }
      return;
    }

    // Follow-up to "don't learn": confirm "stop teaching?" instead of treating it as a new learn-move decision.
    if (this.stopTeaching) {
      if (phaseName !== "LearnMovePhase") {
        this.stopTeaching = false;
      } else if (ui.mode === UiMode.CONFIRM && (handler as any)?.active) {
        this.stopTeaching = false;
        (handler as any).setCursor(0);
        (handler as any).processInput(Button.ACTION);
        return;
      }
    }
    const d = detectDecision();
    // The one-time intro (gender question) is answered automatically so a fresh browser can start.
    const intro = phaseName === "SelectGenderPhase";
    if (!d && this.auto && !this.ended) {
      this.watchdog(phaseName, ui, handler);
    } else {
      this.stuckSig = "";
    }
    if (!d) {
      this.previewSig = "";
      return;
    }
    // Step mode: show what the AI is about to do first; "⏭ 한 단계" then carries it out.
    if (!this.auto && this.stepTokens <= 0 && !intro) {
      const sig = `${phaseName}|${d.kind}|${d.actions.map(a => a.id).join(",")}`;
      if (sig !== this.previewSig) {
        this.previewSig = sig;
        const c = greedyChoice(d);
        this.renderPanel(d, c.index, c.reason, c.probs, c.probSource);
        const note = document.createElement("div");
        note.className = "prai-preview";
        note.textContent = `다음 행동 미리보기: "${d.actions[c.index].label}" · ⏭ 한 단계를 누르면 실행해요`;
        this.panel.prepend(note);
        this.setStatus(`웨이브 ${globalScene.currentBattle?.waveIndex ?? "-"} · 실행 대기 중`);
      }
      return;
    }
    this.previewSig = "";
    if (!intro) {
      this.stepTokens = Math.max(0, this.stepTokens - 1);
    }
    this.busy = true;
    try {
      const choice = greedyChoice(d);
      const action = d.actions[choice.index];
      this.renderPanel(d, choice.index, choice.reason, choice.probs, choice.probSource);
      this.pickWeight = choice.probs?.[choice.index];
      this.pickSource = choice.probSource;
      this.setStatus(`웨이브 ${globalScene.currentBattle?.waveIndex ?? "-"}`);
      await this.perform(d, action, choice.reason);
    } catch (e) {
      console.error("[pokerogue-ai] action failed", e);
      this.setStatus(`오류: ${(e as Error).message}`);
    } finally {
      this.hideBox();
      this.busy = false;
    }
  }

  /** Auto mode safety net: if the game sits in a state the agent does not recognize while it is waiting
   * for a button press (e.g. a level-up stats panel), press A after a few seconds instead of stalling. */
  private watchdog(phaseName: string, ui: any, handler: any) {
    // Evolution / egg scenes are long animations, not stuck states; their prompts are handled as messages.
    if (ui.mode === UiMode.EVOLUTION_SCENE || ui.mode === UiMode.EGG_HATCH_SCENE) {
      this.stuckSig = "";
      return;
    }
    const sig = `${phaseName}|${UiMode[ui.mode]}|${handler?.constructor?.name}`;
    if (sig !== this.stuckSig) {
      this.stuckSig = sig;
      this.stuckSince = Date.now();
      return;
    }
    if (Date.now() - this.stuckSince < 4000) {
      return;
    }
    this.stuckSince = Date.now();
    console.warn("[pokerogue-ai] no decision for 4s, pressing A:", sig, "awaiting:", handler?.awaitingActionInput);
    handler?.processInput?.(Button.ACTION);
  }

  private think(): Promise<void> {
    return wait(SPEEDS[this.speed].think);
  }

  // #endregion

  // #region acting through the real UI

  private async perform(d: Decision, action: LegalAction, reason: string) {
    const ui = globalScene.ui;
    const [kind, arg, extra] = action.id.split(":");
    const n = Number(arg);
    // Short tag on the box (StS2-style); the full reason is in the sidebar.
    const w = this.pickWeight;
    const tag = `AI ▶ ${action.label.split(":")[0]}${w === undefined ? "" : ` ${Math.round(w * 100)}%${this.pickSource === "rule" ? " (점수)" : ""}`}`;

    switch (d.kind) {
      case "command": {
        const cmd = ui.getHandler() as any;
        const cmdIndex = kind === "move" || kind === "struggle" ? Command.FIGHT : kind === "ball" ? Command.BALL : Command.POKEMON;
        cmd.setCursor(cmdIndex);
        this.showBox(commandTextBounds(cmd, cmdIndex), tag);
        await this.think();
        cmd.processInput(Button.ACTION);
        await waitFor(() => (kind === "move" || kind === "struggle" ? ui.mode === UiMode.FIGHT : kind === "ball" ? ui.mode === UiMode.BALL : ui.mode === UiMode.PARTY));
        if (kind === "move" || kind === "struggle") {
          const fight = ui.getHandler() as any;
          fight.setCursor(kind === "struggle" ? 0 : n);
          this.showBox(boundsOf(fight.movesContainer?.list?.[kind === "struggle" ? 0 : n]), tag);
          await this.think();
          fight.processInput(Button.ACTION);
        } else if (kind === "ball") {
          const ball = ui.getHandler() as any;
          ball.setCursor(n);
          this.showBox(boundsOf(ball.cursorObj, 120), tag);
          await this.think();
          ball.processInput(Button.ACTION);
        } else {
          await this.pickPartySlot(n, tag);
        }
        return;
      }
      case "target": {
        const h = ui.getHandler() as any;
        h.setCursor(n);
        const p = [...globalScene.getPlayerField(), ...globalScene.getEnemyField()].find(f => f.getBattlerIndex() === n);
        this.showBox(boundsOf(p), tag);
        await this.think();
        h.processInput(Button.ACTION);
        return;
      }
      case "faint_switch":
      case "release":
      case "item_target": {
        if (kind === "cancel") {
          (ui.getHandler() as any).processInput(Button.CANCEL);
          return;
        }
        const h = ui.getHandler() as any;
        if (extra !== undefined && (h.partyUiMode === PartyUiMode.MOVE_MODIFIER || h.partyUiMode === PartyUiMode.REMEMBER_MOVE_MODIFIER)) {
          // Move-specific items: show the box on the pokemon, then apply through the callback.
          h.setCursor(n);
          this.showBox(boundsOf(h.partySlots?.[n]), tag);
          await this.think();
          const cb = h.selectCallback;
          h.selectCallback = null;
          cb?.(n, Number(extra));
          return;
        }
        await this.pickPartySlot(n, tag);
        return;
      }
      case "reward": {
        const h = ui.getHandler() as any;
        if (kind === "skip") {
          this.showBox(null, "");
          await this.think();
          h.processInput(Button.CANCEL);
          return;
        }
        h.setRowCursor?.(1);
        h.setCursor(n);
        this.showBox(rewardBounds(h.options?.[n]), tag);
        await this.think();
        h.processInput(Button.ACTION);
        return;
      }
      case "learn_move": {
        // Yes/No confirm first, then the move to forget on the summary screen.
        const h = ui.getHandler() as any;
        const yes = kind !== "skip";
        h.setCursor(yes ? 0 : 1);
        this.showBox(optionRowBounds(h, yes ? 0 : 1), tag);
        await this.think();
        h.processInput(Button.ACTION);
        if (yes) {
          await waitFor(() => ui.mode === UiMode.SUMMARY && (ui.getHandler() as any).moveSelectFunction);
          const s = ui.getHandler() as any;
          s.moveCursor = n;
          s.setCursor?.(n);
          this.showBox(boundsOf(s.moveRowsContainer?.list?.[n]) ?? boundsOf(s.moveCursorObj, 200), tag);
          await this.think();
          s.processInput(Button.ACTION);
        } else {
          // The game now asks "stop teaching X?" after a message; the loop answers yes to that prompt.
          this.stopTeaching = true;
        }
        return;
      }
      case "confirm":
      case "option": {
        const h = ui.getHandler() as any;
        if (kind === "me") {
          h.unblockInput?.();
          h.setCursor(n);
          this.showBox(boundsOf(h.optionsContainer?.list?.[n]), tag);
          await this.think();
          h.processInput(Button.ACTION);
          return;
        }
        h.setCursor(n);
        this.showBox(optionRowBounds(h, n), tag);
        await this.think();
        h.processInput(Button.ACTION);
        return;
      }
    }
  }

  private async pickPartySlot(slot: number, tag: string) {
    const ui = globalScene.ui;
    const h = ui.getHandler() as any;
    h.setCursor(slot);
    this.showBox(boundsOf(h.partySlots?.[slot]), tag);
    await this.think();
    h.processInput(Button.ACTION); // open the option menu for this slot
    await wait(Math.max(60, SPEEDS[this.speed].think / 3));
    // On a slow machine the option menu can open late; wait for it instead of leaving it open.
    await waitFor(() => (ui.getHandler() as any).optionsMode || ui.mode !== UiMode.PARTY, 3000).catch(() => {});
    if (ui.mode === UiMode.PARTY && (ui.getHandler() as any).optionsMode) {
      (ui.getHandler() as any).processInput(Button.ACTION); // top option: send out / apply / release
    }
  }

  // #endregion

  // #region starting a run

  private startRun() {
    const scene = globalScene;
    this.ended = false;
    scene.gameMode = getGameMode(GameModes.CLASSIC);
    // initBattle appends to the party, so drop anything left from an earlier run.
    for (const p of scene.getPlayerParty().splice(0)) {
      p.destroy();
    }
    // Debug: ?praiWave=9&praiLevel=30 starts later in the run (for testing biome changes etc.).
    const q = new URLSearchParams(location.search);
    if (q.has("praiWave")) {
      (activeOverrides as any).STARTING_WAVE_OVERRIDE = Number(q.get("praiWave"));
    }
    if (q.has("praiLevel")) {
      (activeOverrides as any).STARTING_LEVEL_OVERRIDE = Number(q.get("praiLevel"));
    }
    const starters = makeStarters([SpeciesId.BULBASAUR, SpeciesId.CHARMANDER, SpeciesId.SQUIRTLE]);
    scene.seed = Math.random().toString(36).slice(2, 12);
    scene.resetSeed();
    const selectStarterPhase = new SelectStarterPhase();
    scene.phaseManager.pushNew("EncounterPhase", false);
    selectStarterPhase.initBattle(starters as any);
    this.setStatus("새 게임 시작");
    if (!this.auto && this.stepTokens === 0) {
      this.panel.innerHTML = `<h4>AI</h4><div>"⏭ 한 단계" 또는 "▶ 자동"을 누르세요.</div>`;
    }
  }

  // #endregion
}

// #region decision detection (mirrors env/driver.ts, read-only)

function detectDecision(): Decision | null {
  const ui = globalScene.ui;
  const handler = ui.getHandler() as any;
  const mode = ui.mode;
  const phaseName = globalScene.phaseManager.getCurrentPhase()?.phaseName ?? "";
  if (!handler?.active) {
    return null;
  }
  if (mode === UiMode.COMMAND && phaseName === "CommandPhase") {
    return commandDecision();
  }
  if (mode === UiMode.TARGET_SELECT && handler.targetSelectCallback) {
    const targets = (handler.targets ?? []) as number[];
    if (handler.isMultipleTargets || targets.length <= 1) {
      handler.processInput(Button.ACTION);
      return null;
    }
    const field = [...globalScene.getPlayerField(), ...globalScene.getEnemyField()];
    return {
      kind: "target",
      phase: phaseName,
      actions: targets.map(t => {
        const p = field.find(f => f.getBattlerIndex() === t);
        return { id: `target:${t}`, label: `${t >= 2 ? "상대" : "아군"} ${p?.name ?? t}` };
      }),
    };
  }
  if (mode === UiMode.PARTY && handler.selectCallback && !handler.optionsMode) {
    if (phaseName === "SwitchPhase") {
      return partyDecision("faint_switch", handler);
    }
    if (phaseName === "SelectModifierPhase" || phaseName === "MysteryEncounterPhase") {
      // Mystery encounters also ask "which Pokémon?" through the party screen.
      return partyDecision("item_target", handler);
    }
    if (handler.partyUiMode === PartyUiMode.RELEASE) {
      return partyDecision("release", handler);
    }
  }
  if (mode === UiMode.MODIFIER_SELECT && handler.awaitingActionInput && handler.onActionInput && phaseName === "SelectModifierPhase") {
    const phase = globalScene.phaseManager.getCurrentPhase() as any;
    const options = (phase.typeOptions ?? []) as any[];
    const actions: LegalAction[] = options.map((o, i) => ({ id: `reward:${i}`, label: `${o.type.name}: ${stripTags(o.type.getDescription?.() ?? "")}` }));
    actions.push({ id: "skip", label: "보상 건너뛰기" });
    return { kind: "reward", phase: phaseName, actions, context: { kinds: options.map(o => o.type.constructor.name), tm: options.map(o => o.type instanceof TmModifierType) } };
  }
  if (mode === UiMode.CONFIRM && phaseName === "LearnMovePhase" && handler.config?.options?.length) {
    const phase = globalScene.phaseManager.getCurrentPhase() as any;
    if (typeof phase.getPokemon !== "function") {
      return null;
    }
    const pokemon = phase.getPokemon() as Pokemon;
    const newMove = allMoves[phase.moveId as MoveId];
    const actions: LegalAction[] = pokemon.getMoveset().map((m, i) => ({ id: `forget:${i}`, label: `${m.getMove().name} 잊고 ${newMove.name} 배우기` }));
    actions.push({ id: "skip", label: `${newMove.name} 배우지 않기` });
    return { kind: "learn_move", phase: phaseName, actions, context: { pokemon: pokemon.name, newMove: newMove.name, newMoveId: MoveId[newMove.id] } };
  }
  if ((mode === UiMode.CONFIRM || mode === UiMode.OPTION_SELECT) && handler.config?.options?.length && phaseName !== "TitlePhase") {
    const options = handler.config.options as { label: string }[];
    const actions = options
      .map((o, i) => ({ id: `opt:${i}`, label: stripTags(o.label) }))
      .filter(a => !["능력치를 본다", "포켓몬도감", "Summary", "Pokédex"].includes(a.label));
    return { kind: mode === UiMode.CONFIRM ? "confirm" : "option", phase: phaseName, actions };
  }
  if (mode === UiMode.MYSTERY_ENCOUNTER && phaseName === "MysteryEncounterPhase") {
    const enc = globalScene.currentBattle.mysteryEncounter as any;
    const opts = enc?.options ?? [];
    return {
      kind: "option",
      phase: phaseName,
      actions: opts.map((o: any, i: number) => ({ id: `me:${i}`, label: stripTags(String(o?.dialogue?.buttonLabel ?? `선택지 ${i + 1}`)) })),
    };
  }
  return null;
}

function commandDecision(): Decision {
  const phase = globalScene.phaseManager.getCurrentPhase() as any;
  const fieldIndex = phase.getFieldIndex();
  const pokemon = globalScene.getPlayerField()[fieldIndex];
  const actions: LegalAction[] = [];
  pokemon.getMoveset().forEach((m, i) => {
    if (m && m.isUsable(pokemon)[0]) {
      actions.push({ id: `move:${i}`, label: `${m.getMove().name} (PP ${m.getMovePp() - m.ppUsed}/${m.getMovePp()})` });
    }
  });
  if (actions.length === 0) {
    actions.push({ id: "struggle", label: "발버둥" });
  }
  globalScene.getPlayerParty().forEach((p, i) => {
    if (i >= globalScene.currentBattle.getBattlerCount() && p.isAllowedInBattle() && !p.isFainted()) {
      actions.push({ id: `switch:${i}`, label: `교체: ${p.name}` });
    }
  });
  return { kind: "command", phase: "CommandPhase", actions, context: { fieldIndex } };
}

function partyDecision(kind: Decision["kind"], handler: any): Decision {
  const party = globalScene.getPlayerParty();
  const filter = handler.selectFilter as ((p: Pokemon) => string | null) | undefined;
  const actions: LegalAction[] = [];
  party.forEach((p, i) => {
    if (kind === "release") {
      actions.push({ id: `party:${i}`, label: `${p.name} 놓아주기 (Lv${p.level})` });
    } else if (kind === "faint_switch") {
      if (i >= globalScene.currentBattle.getBattlerCount() && !p.isFainted() && p.isAllowedInBattle()) {
        actions.push({ id: `party:${i}`, label: p.name });
      }
    } else if (!filter || filter(p) === null) {
      if (handler.partyUiMode === PartyUiMode.MOVE_MODIFIER) {
        const moveFilter = handler.moveSelectFilter as ((m: unknown) => string | null) | undefined;
        p.moveset.forEach((m, j) => {
          if (m && (!moveFilter || moveFilter(m) === null)) {
            actions.push({ id: `party:${i}:${PartyOption.MOVE_1 + j}`, label: `${p.name} - ${m.getMove().name}` });
          }
        });
      } else {
        actions.push({ id: `party:${i}`, label: p.name });
      }
    }
  });
  if (kind !== "faint_switch") {
    actions.push({ id: "cancel", label: "취소" });
  }
  return { kind, phase: globalScene.phaseManager.getCurrentPhase().phaseName, actions };
}

// #endregion

// #region geometry

function boundsOf(obj: any, minWidth = 0): Box | null {
  if (!obj || typeof obj.getBounds !== "function") {
    return null;
  }
  const b = obj.getBounds();
  if (!b || !Number.isFinite(b.x) || b.width <= 0 || b.height <= 0) {
    return null;
  }
  return { x: b.x, y: b.y, w: Math.max(b.width, minWidth), h: b.height };
}

/** A reward option container also holds hidden sprites: frame just the item icon and its name. */
function rewardBounds(opt: any): Box | null {
  const parts = [opt?.item, opt?.itemText].map(o => (o?.visible ? boundsOf(o) : null)).filter((b): b is Box => !!b);
  if (parts.length === 0) {
    return boundsOf(opt);
  }
  const x = Math.min(...parts.map(b => b.x));
  const y = Math.min(...parts.map(b => b.y));
  const r = Math.max(...parts.map(b => b.x + b.w));
  const btm = Math.max(...parts.map(b => b.y + b.h));
  return { x, y, w: r - x, h: btm - y };
}

/** The command menu (Fight / Ball / Pokemon / Run) is a 2x2 grid of text objects. */
function commandTextBounds(cmd: any, index: number): Box | null {
  const texts = (cmd.commandsContainer?.list ?? []).filter((o: any) => o.type === "Text" || o.text !== undefined);
  return boundsOf(texts[index]) ?? boundsOf(cmd.cursorObj, 200);
}

/** Option lists (confirm, option select) are a single multi-line text: split it into rows. */
function optionRowBounds(h: any, row: number): Box | null {
  const text = h.optionSelectText;
  const count = h.config?.options?.length ?? 0;
  const b = boundsOf(text);
  if (!b || count === 0) {
    return boundsOf(h.cursorObj, 200);
  }
  const rowH = b.h / count;
  return { x: b.x, y: b.y + rowH * row, w: b.w, h: rowH };
}

// #endregion

// #region helpers

function makeStarters(species: SpeciesId[]) {
  const startingLevel = globalScene.gameMode.getStartingLevel();
  return species.map(speciesId => {
    const s = speciesDataRegistry.getSpecies(speciesId);
    const p = new PlayerPokemon(s, startingLevel, undefined, 0);
    return {
      speciesId,
      shiny: p.shiny,
      variant: p.variant,
      formIndex: p.formIndex,
      ivs: p.ivs,
      abilityIndex: p.abilityIndex,
      passive: false,
      nature: p.getNature(),
      pokerus: p.pokerus,
      moveset: getStarterMoves(speciesId as any, p.formIndex).slice(0, 4),
    };
  });
}

function stripTags(s: string): string {
  return s.replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
}

function wait(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function waitFor(cond: () => unknown, timeout = 15000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeout) {
      throw new Error("UI did not respond in time");
    }
    await wait(20);
  }
}

// #endregion

/** Jingles the public build keeps (the party-heal scene waits for bw/heal to finish). */
const KEPT_BGM = new Set(["bw/heal", "bw/evolution", "bw/evolution_fanfare", "bw/minor_fanfare"]);

export function installAgent(): void {
  if (localStorage.getItem("prLang") !== LANG) {
    localStorage.setItem("prLang", LANG);
    location.reload();
    return;
  }
  // The public build ships without background music: don't request tracks that are not there.
  if ((import.meta.env as any).VITE_PRAI_NO_BGM === "1") {
    const orig = AudioManager.prototype.playBgm;
    AudioManager.prototype.playBgm = function (this: AudioManager, bgmName?: string, ...rest: any[]) {
      const name = bgmName ?? globalScene?.currentBattle?.getBgmOverride?.() ?? globalScene?.arena?.bgm;
      if (!name || !KEPT_BGM.has(name)) {
        this.fadeOutBgm?.(500, true);
        return null;
      }
      return (orig as any).call(this, bgmName, ...rest);
    } as any;
  }
  const start = () => {
    if (!globalScene?.ui) {
      setTimeout(start, 300);
      return;
    }
    const agent = new Agent();
    agent.install();
    (window as any).__praiAgent = agent;
    (window as any).__praiState = () => {
      const ui = globalScene.ui as any;
      const h = ui?.getHandler();
      return {
        phase: globalScene.phaseManager.getCurrentPhase()?.phaseName,
        mode: UiMode[ui?.mode],
        handler: h?.constructor?.name,
        awaiting: h?.awaitingActionInput,
        frame: globalScene.game.loop.frame,
        busy: agent.busy,
        tweens: (globalScene.tweens as any).getTweens?.().length,
        timers: (globalScene.time as any)._active?.length,
        onAction: Boolean(h?.onActionInput),
        text: h?.message?.text?.slice?.(0, 60),
        battleAnim: (globalScene as any).moveAnimations,
      };
    };
  };
  start();
}
