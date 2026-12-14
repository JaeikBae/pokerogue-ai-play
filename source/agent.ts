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
import { getBiomeName } from "#utils/common";
import { PokemonType } from "#enums/pokemon-type";
import { StatusEffect } from "#enums/status-effect";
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
import { getPokeballName } from "#data/pokeball";
import { greedyChoice, type PolicyChoice } from "./policies";
import { BrowserModel, MODEL_LABEL, chatml } from "./llm";
import { buildMessages, observeFrame } from "./prompt";

/** Decision kinds in the model's training data (python/distill.py play records); the rest use the rule policy. */
const MODEL_KINDS = new Set(["command", "target", "reward", "item_target", "learn_move", "faint_switch"]);
import { type Forecast, ForecastLog, estimateForecast } from "./forecast";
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
  /** After a ⏭ step (or a new run), messages keep advancing until the next decision shows up. */
  stepFlow = false;
  stepTokens = 0;
  /** The AI always runs at full pace (user's choice); only the game's own animation speed is selectable. */
  readonly speed = SPEEDS.length - 1;
  busy = false;
  lastMsgAt = 0;
  runs: { wave: number; result: string }[] = [];
  private overlay!: HTMLDivElement;
  private boxEl!: HTMLDivElement;
  private tagEl!: HTMLDivElement;
  private panel!: HTMLDivElement;
  private battleEl!: HTMLDivElement;
  private decEl!: HTMLDivElement;
  private modelEl!: HTMLDivElement;
  private model = new BrowserModel(() => this.renderModel());
  private histEl!: HTMLOListElement;
  private runsEl!: HTMLDivElement;
  private history: { wave: number | string; kind: string; label: string; pct: number | null; fc: number | null }[] = [];
  private lastBattleHtml = "";
  private fcLog = new ForecastLog();
  private fcEl!: HTMLDivElement;
  private statusEl!: HTMLSpanElement;
  private canvas: HTMLCanvasElement | null = null;
  private wantNewRun = false;
  private ended = false;

  install() {
    this.buildUi();
    // ?praiGameSpeed=5 (a multiplier from GAME_SPEEDS) wins over the remembered choice, for automated tests.
    const qs = new URLSearchParams(location.search).get("praiGameSpeed");
    const fromUrl = qs ? GAME_SPEEDS.findIndex(x => x.label === `${qs}×`) : -1;
    const g = fromUrl >= 0 ? fromUrl : Number(localStorage.getItem("praiGameSpeed") ?? 1);
    this.setGameSpeed(g >= 0 && g < GAME_SPEEDS.length ? g : 1);
    setInterval(() => this.loop(), 40);
    // Never leave an action box on a screen that has moved on (e.g. the learn-move confirm box over the
    // following "어느 기술을 잊게 하고싶은가?" message, where it would sit on the HP bar).
    setInterval(() => {
      if (this.boxMode !== null && globalScene.ui?.mode !== this.boxMode) {
        this.boxMode = null;
        this.hideBox();
      }
    }, 50);
    // Read-only state for automated UI tests (Playwright): which screen and phase the game is on.
    (window as any).praiDebug = () => ({
      mode: UiMode[globalScene.ui?.mode],
      phase: globalScene.phaseManager?.getCurrentPhase()?.phaseName,
      optionsMode: (globalScene.ui?.getHandler() as any)?.optionsMode,
      rec: this.previewTarget ? { kind: this.previewTarget.d.kind, id: this.previewTarget.action.id, mode: UiMode[this.previewTarget.mode] } : null,
      model: { state: this.model.state, ...this.model.stats, last: this.model.last },
    });
    /** The decision on screen as the env driver's frame, plus the exact model prompt (for parity checks with prompt.py). */
    (window as any).praiFrame = () => {
      const d = detectDecision(false);
      if (!d) {
        return null;
      }
      const obs = observeFrame();
      return { frame: JSON.parse(JSON.stringify({ obs, decision: d })), prompt: chatml(buildMessages(obs, d)) };
    };
    setInterval(() => this.renderBattle(), 400);
    window.addEventListener("resize", () => this.hideBox());
  }

  // #region UI

  private buildUi() {
    const css = document.createElement("style");
    css.textContent = `
      body { padding-right: 396px !important; background: #0b0d12; }
      #prai-bar, #prai-panel { --bg: rgba(18,22,32,.94); --well: #0d1118; --line: #283043; --fg: #e8ebf2; --mut: #8b93a7;
        --acc: #6ea8ff; --pick: #ffd23f; --ok: #4ade80; --bad: #f87171;
        font: 13px/1.45 system-ui, "Malgun Gothic", "Apple SD Gothic Neo", sans-serif; color: var(--fg); box-sizing: border-box; }
      #prai-bar *, #prai-panel * { box-sizing: border-box; }
      #prai-bar { position: fixed; top: 10px; right: 10px; width: 376px; z-index: 9999; display: flex; flex-direction: column; gap: 8px;
        background: var(--bg); border: 1px solid var(--line); border-radius: 12px; padding: 10px; box-shadow: 0 6px 20px rgba(0,0,0,.45); }
      #prai-bar .row { display: flex; align-items: center; gap: 6px; }
      #prai-bar button { font: inherit; color: var(--fg); background: #232a3a; border: 1px solid #343d52; border-radius: 8px;
        padding: 5px 10px; cursor: pointer; white-space: nowrap; transition: background .12s, border-color .12s; }
      #prai-bar button:hover { border-color: var(--acc); }
      #prai-confirm { background: #2b2414; border: 1px solid #6b5a20; border-radius: 8px; padding: 8px; color: #ffe8a3; font-size: 12px; }
      #prai-confirm .row { display: flex; gap: 6px; margin-top: 6px; }
      #prai-bar button:disabled { opacity: .35; cursor: default; border-color: #343d52; }
      #prai-bar button.on { background: var(--acc); color: #0b1020; border-color: var(--acc); font-weight: 700; }
      #prai-bar button.main { flex: 1; font-weight: 600; }
      #prai-bar button.icon { padding: 5px 8px; }
      #prai-bar .lbl { width: 58px; flex: none; font-size: 11px; color: var(--mut); }
      #prai-bar .seg { flex: 1; display: flex; gap: 2px; padding: 2px; background: var(--well); border: 1px solid var(--line); border-radius: 9px; }
      #prai-bar .seg button { flex: 1; padding: 3px 0; border: 0; background: transparent; color: var(--mut); border-radius: 7px; }
      #prai-bar .seg button:hover { color: var(--fg); background: #1c2230; }
      #prai-bar .seg button.on { background: var(--acc); color: #0b1020; }
      #prai-status { display: flex; align-items: center; gap: 7px; font-size: 12px; color: #b8c0d4; padding: 2px 2px 0; min-height: 18px; }
      #prai-status::before { content: ""; flex: none; width: 8px; height: 8px; border-radius: 50%; background: #596175; }
      #prai-status[data-state="run"]::before { background: var(--ok); box-shadow: 0 0 6px var(--ok); }
      #prai-status[data-state="end"]::before { background: var(--pick); }
      #prai-status[data-state="err"]::before { background: var(--bad); }
      #prai-status[data-state="err"] { color: var(--bad); }
      #prai-box { position: fixed; z-index: 9998; border: 4px solid #ffc400; border-radius: 4px; box-shadow: 0 0 0 2px rgba(0,0,0,.6); pointer-events: none;
        background: rgba(255,200,40,.38); display: none; transition: all .12s ease; }
      #prai-box.preview { animation: prai-pulse .9s ease-in-out infinite alternate; }
      #prai-tag.preview { background: #1b2233; color: #ffd23f; border: 1px solid #ffd23f; white-space: normal; line-height: 1.35; }
      #prai-tag.preview .r { display: block; color: #e8ebf2; font-weight: 400; font-size: 12px; margin-top: 2px; }
      @keyframes prai-pulse { from { background: rgba(255,200,40,.22); } to { background: rgba(255,200,40,.45); } }
      #prai-tag { position: fixed; z-index: 9999; pointer-events: none; display: none; max-width: 420px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        background: #ffd23f; color: #1a1400; font: 600 13px system-ui, "Malgun Gothic", sans-serif; padding: 4px 8px;
        border-radius: 5px; box-shadow: 0 2px 8px rgba(0,0,0,.45); }
      #prai-panel { position: fixed; right: 10px; top: 150px; bottom: 10px; z-index: 9999; width: 376px; overflow-y: auto;
        display: flex; flex-direction: column; gap: 8px; scrollbar-width: thin; scrollbar-color: #343d52 transparent; }
      #prai-panel .card { flex: none; background: var(--bg); border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px;
        box-shadow: 0 6px 20px rgba(0,0,0,.35); }
      #prai-panel h4 { display: flex; align-items: center; gap: 6px; margin: 0 0 8px; font-size: 11px; color: var(--mut);
        font-weight: 600; letter-spacing: .05em; }
      #prai-panel h4 .sp { flex: 1; }
      #prai-panel .badge { font-size: 10px; letter-spacing: 0; padding: 1px 7px; border-radius: 999px; background: #262c3a; color: #b8c0d4; font-weight: 600; }
      #prai-panel .badge.rule { background: #3b3112; color: var(--pick); }
      #prai-panel .badge.model { background: #132f4a; color: var(--acc); }
      #prai-panel .hint { color: var(--mut); }
      #prai-panel .side { font-size: 10px; color: var(--mut); letter-spacing: .08em; margin: 2px 0 4px; }
      #prai-panel .mon { margin-bottom: 7px; }
      #prai-panel .mon .top { display: flex; align-items: center; gap: 6px; }
      #prai-panel .mon .nm { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #prai-panel .mon .lv { color: var(--mut); font-size: 11px; }
      #prai-panel .mon .sp { flex: 1; }
      #prai-panel .mon .hpn { font-size: 11px; color: #b8c0d4; font-variant-numeric: tabular-nums; }
      #prai-panel .ty { font-size: 10px; line-height: 15px; padding: 0 5px; border-radius: 4px; color: #fff; text-shadow: 0 1px 1px rgba(0,0,0,.4); }
      #prai-panel .st { font-size: 10px; line-height: 15px; padding: 0 5px; border-radius: 4px; background: #4a2d5c; color: #f0d8ff; }
      #prai-panel .hp { height: 6px; margin-top: 3px; background: #262c3a; border-radius: 3px; overflow: hidden; }
      #prai-panel .hp span { display: block; height: 100%; border-radius: 3px; transition: width .35s ease; }
      #prai-panel .hp.g span { background: var(--ok); }
      #prai-panel .hp.y span { background: #facc15; }
      #prai-panel .hp.r span { background: var(--bad); }
      #prai-panel .party { display: flex; gap: 4px; margin-top: 2px; }
      #prai-panel .party i { flex: 1; height: 5px; border-radius: 3px; background: #262c3a; overflow: hidden; position: relative; }
      #prai-panel .party i b { position: absolute; inset: 0 auto 0 0; border-radius: 3px; }
      #prai-panel .divider { height: 1px; background: var(--line); margin: 8px 0 6px; }
      #prai-panel .chosen { font-size: 15px; font-weight: 700; color: var(--pick); }
      #prai-panel .fc { margin-top: 6px; font-size: 12px; color: #c9cfdd; }
      #prai-panel .fc .muted { color: #8b93a7; }
      #prai-panel .why { margin-top: 6px; padding: 6px 9px; background: var(--well); border-left: 3px solid var(--pick); border-radius: 4px; color: #d4d9e4; }
      #prai-panel .psrc { margin-top: 8px; font-size: 11px; color: var(--mut); }
      #prai-panel .cands { list-style: none; margin: 4px 0 0; padding: 0; }
      #prai-panel .cands li { padding: 4px 0; color: #b8c0d4; }
      #prai-panel .cands .top { display: flex; gap: 8px; }
      #prai-panel .cands .lbl { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #prai-panel .cands .pct { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--mut); }
      #prai-panel .cands li.pick { color: var(--pick); font-weight: 600; }
      #prai-panel .cands li.pick .pct { color: var(--pick); }
      #prai-panel .pbar { height: 5px; margin-top: 3px; background: #262c3a; border-radius: 3px; overflow: hidden; }
      #prai-panel .pbar span { display: block; height: 100%; background: #4b6a9c; border-radius: 3px; }
      #prai-panel li.pick .pbar span { background: var(--pick); }
      #prai-panel .hist { list-style: none; margin: 0; padding: 0; max-height: 190px; overflow-y: auto; scrollbar-width: thin; }
      #prai-panel .hist li { display: flex; gap: 8px; font-size: 12px; padding: 3px 0; border-bottom: 1px solid #1f2533; color: #c4cad8; }
      #prai-panel .hist li:first-child { color: var(--fg); }
      #prai-panel .hist .w { flex: none; width: 34px; color: var(--mut); font-variant-numeric: tabular-nums; }
      #prai-panel .hist .k { flex: none; width: 80px; color: var(--mut); white-space: nowrap; }
      #prai-panel .hist .a { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #prai-panel .hist .p { flex: none; color: var(--mut); font-size: 11px; font-variant-numeric: tabular-nums; }
      #prai-panel .runs { display: flex; flex-wrap: wrap; gap: 4px; }
      #prai-panel .chip { font-size: 11px; padding: 1px 8px; border-radius: 999px; background: #262c3a; }
      #prai-panel .chip.win { background: #133222; color: var(--ok); }
      #prai-panel .chip.lose { background: #3a1919; color: var(--bad); }
      #prai-panel .note { font-size: 11px; color: var(--mut); margin-top: 6px; }
      #prai-panel .prai-preview { background: #2b2a14; border: 1px solid #6b6420; color: #ffe27a; border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; font-size: 12px; }
      #prai-panel .why.ans div + div { margin-top: 2px; }
      #prai-panel .why.ans b { color: var(--mut); font-weight: 600; }
      #prai-panel .wmeter { height: 6px; margin-top: 4px; background: #262c3a; border-radius: 3px; overflow: hidden; }
      #prai-panel .wmeter span { display: block; height: 100%; border-radius: 3px; background: var(--acc); transition: width .35s ease; }
      #prai-panel .wlive { display: flex; align-items: baseline; justify-content: space-between; font-size: 12px; color: var(--mut); }
      #prai-panel .wlive b { font-size: 17px; color: var(--fg); }
      #prai-panel .wsub { display: flex; justify-content: space-between; font-size: 10px; color: var(--mut); margin: 2px 0 6px; }
      #prai-panel .cstats { display: flex; gap: 6px; margin: 6px 0 8px; }
      #prai-panel .cstats div { flex: 1; background: var(--well); border-radius: 8px; padding: 6px 8px; display: flex; flex-direction: column; }
      #prai-panel .cstats b { font-size: 16px; }
      #prai-panel .cstats span { font-size: 10px; color: var(--mut); }
      #prai-panel .keys { font-size: 11px; color: var(--mut); margin-top: 6px; }
      #prai-panel kbd { font: 10px ui-monospace, monospace; padding: 0 4px; border: 1px solid #3a4256; border-bottom-width: 2px; border-radius: 4px; color: #c4cad8; }    `;
    document.head.appendChild(css);

    const bar = document.createElement("div");
    bar.id = "prai-bar";
    const row = () => {
      const r = document.createElement("div");
      r.className = "row";
      bar.appendChild(r);
      return r;
    };
    const btn = (parent: HTMLElement, label: string, onClick: () => void, title = "", cls = "") => {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = title;
      b.className = cls;
      b.onclick = () => {
        onClick();
        b.blur();
      };
      parent.appendChild(b);
      return b;
    };
    const top = row();
    btn(top, "새 게임", () => this.newRun(), "새 런 시작", "main");
    const stepBtn = btn(top, "⏭ 한 단계", () => this.step(), "결정 하나만 진행 (Shift+→)", "main");
    stepBtn.id = "prai-step";
    const autoBtn = btn(top, "▶ 자동", () => this.toggleAuto(), "자동 진행 / 일시정지", "main");
    autoBtn.id = "prai-auto";
    // Sound starts muted (remembered per browser); the game's music keeps playing while paused otherwise.
    const muted = () => localStorage.getItem("praiMuted") !== "0";
    const soundBtn = btn(top, "", () => {
      localStorage.setItem("praiMuted", muted() ? "0" : "1");
      applySound();
    }, "게임 소리 켜기 / 끄기", "icon");
    const applySound = () => {
      globalScene.sound.mute = muted();
      soundBtn.textContent = muted() ? "🔇" : "🔊";
      soundBtn.title = muted() ? "소리 꺼짐 · 눌러서 켜기" : "소리 켜짐 · 눌러서 끄기";
    };
    applySound();
    const segRow = (title: string) => {
      const r = row();
      const l = document.createElement("span");
      l.className = "lbl";
      l.textContent = title;
      r.appendChild(l);
      const seg = document.createElement("div");
      seg.className = "seg";
      r.appendChild(seg);
      return seg;
    };
    const gameSeg = segRow("게임 속도");
    GAME_SPEEDS.forEach((s, i) => {
      const b = btn(gameSeg, s.label, () => this.setGameSpeed(i), `게임 애니메이션 속도 ${s.label}`);
      b.dataset.gspeed = String(i);
    });
    this.statusEl = document.createElement("span");
    this.statusEl.id = "prai-status";
    this.statusEl.textContent = "대기 중";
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
    const card = (html: string) => {
      const c = document.createElement("div");
      c.className = "card";
      c.innerHTML = html;
      this.panel.appendChild(c);
      return c;
    };
    this.battleEl = card(`<h4>배틀 상황</h4><div class="hint">게임이 시작되면 양쪽 포켓몬이 여기 보여요.</div>`) as HTMLDivElement;
    this.decEl = card(`<h4>AI 판단</h4><div class="hint">"새 게임"을 누르면 AI가 플레이를 시작해요.</div>`) as HTMLDivElement;
    this.modelEl = card("") as HTMLDivElement;
    this.renderModel();
    void this.model.load();
    const hist = card(`<h4>최근 결정<span class="sp"></span><span class="badge" id="prai-hcount">0</span></h4>`);
    this.histEl = document.createElement("ol");
    this.histEl.className = "hist";
    hist.appendChild(this.histEl);
    this.fcEl = card(`<h4>예측 vs 실제 결과</h4><div class="hint">게임이 끝나면 예측한 도달 웨이브와 실제 도달 웨이브를 비교해요.</div>`) as HTMLDivElement;
    const info = card(`<h4>지난 판</h4>`);
    this.runsEl = document.createElement("div");
    this.runsEl.className = "runs";
    this.runsEl.innerHTML = `<span class="hint">아직 없어요</span>`;
    info.appendChild(this.runsEl);
    info.insertAdjacentHTML("beforeend", `
      <div class="keys"><kbd>Shift</kbd>+<kbd>→</kbd> 한 단계 진행</div>
      <div class="note">AI는 강화학습(GRPO 10회)한 4B 모델을 0.6B로 증류한 언어 모델이에요. 브라우저에서 WebGPU로 직접 돌아가고,
      모델을 쓸 수 없거나 답이 형식에 안 맞으면 간단한 규칙(기대 데미지가 가장 큰 기술 등)으로 대신 골라요.</div>
      <div class="note">비공식 비상업 팬 프로젝트 · 게임: PokeRogue (pagefaultgames, AGPL-3.0)</div>`);
    document.body.appendChild(this.panel);    // The control bar wraps to several rows; start the panel right below it.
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
    this.refreshState();
  }

  private step() {
    this.stepTokens = 1;
  }

  private newRun() {
    const phaseName = globalScene.phaseManager?.getCurrentPhase()?.phaseName ?? "";
    const inRun = !!globalScene.currentBattle && !this.ended
      && !["TitlePhase", "LoginPhase", "SelectGenderPhase", "GameOverPhase", "PostGameOverPhase"].includes(phaseName);
    if (inRun) {
      this.askAbandon();
      return;
    }
    this.wantNewRun = true;
    this.ended = false;
  }

  /** Small confirm inside the control bar (window.confirm would block the page). Auto play pauses while open. */
  private askAbandon() {
    if (document.getElementById("prai-confirm")) {
      return;
    }
    const wasAuto = this.auto;
    if (wasAuto) {
      this.toggleAuto();
    }
    const wave = globalScene.currentBattle?.waveIndex ?? "-";
    const box = document.createElement("div");
    box.id = "prai-confirm";
    box.innerHTML = `<div>진행 중인 런(웨이브 ${wave})을 버리고 새로 시작할까요?</div>`;
    const row = document.createElement("div");
    row.className = "row";
    const mk = (label: string, cls: string, fn: () => void) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.className = cls;
      b.onclick = () => {
        box.remove();
        fn();
        b.blur();
      };
      row.appendChild(b);
    };
    mk("새로 시작", "main on", () => this.abandonRun());
    mk("취소", "main", () => {
      if (wasAuto && !this.auto) {
        this.toggleAuto();
      }
    });
    box.appendChild(row);
    this.overlay.firstElementChild?.after(box);
  }

  /** Drop the current run the way the game's own "save and quit" leaves it (without saving), then start fresh. */
  private abandonRun() {
    this.previewSig = "";
    this.previewTarget = null;
    this.hideBox();
    this.stepTokens = 0;
    this.stepFlow = false;
    this.stopTeaching = false;
    this.wantNewRun = true;
    this.ended = false;
    this.setStatus("지금 런을 끝내고 새 게임을 준비하는 중…");
    globalScene.reset(true);
  }

  private setStatus(text: string) {
    this.statusEl.textContent = text;
    this.refreshState();
  }

  private showBox(box: Box | null, tag: string, preview = false, reason = "") {
    // An action box belongs to the screen it was drawn on; preview boxes are recomputed every tick instead.
    this.boxMode = preview ? null : (globalScene.ui?.mode ?? null);
    this.boxEl.classList.toggle("preview", preview);
    this.tagEl.classList.toggle("preview", preview);
    const c = this.getCanvas();
    if (!box && preview && c && tag) {
      const r = c.getBoundingClientRect();
      this.boxEl.style.display = "none";
      this.tagEl.textContent = tag;
      if (reason) {
        const sp = document.createElement("span");
        sp.className = "r";
        sp.textContent = `이유: ${reason}`;
        this.tagEl.appendChild(sp);
      }
      this.tagEl.style.display = "block";
      this.tagEl.style.maxWidth = `${Math.min(420, r.width - 16)}px`;
      Object.assign(this.tagEl.style, { left: `${r.left + 8}px`, top: `${r.top + 8}px` });
      return;
    }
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
    if (preview && reason) {
      const r = document.createElement("span");
      r.className = "r";
      r.textContent = `이유: ${reason}`;
      this.tagEl.appendChild(r);
    }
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
  /** The previewed / recommended pick, and the UI mode of the screen the decision was found on. */
  private boxMode: UiMode | null = null;
  private previewTarget: { d: Decision; action: LegalAction; reason: string; mode: UiMode } | null = null;
  private previewAt = 0;
  private stuckSince = 0;
  private pickSource: "model" | "rule" | undefined;

  private renderPanel(d: Decision, pick: number, reason: string, probs?: number[], source?: "model" | "rule", preview = false,
    forecast?: { wave: number; clear: number }) {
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
    const wave = globalScene.currentBattle?.waveIndex ?? "-";
    const kind = kindLabel[d.kind] ?? d.kind;
    const srcBadge = source === "model"
      ? `<span class="badge model">${MODEL_LABEL}</span>`
      : `<span class="badge rule">규칙 기반</span>`;
    const pickLabel = d.actions[pick]?.label ?? "";
    const fc: Forecast | null = forecast ?? estimateForecast();
    this.decEl.innerHTML = `
      <h4>AI 판단 · ${esc(kind)}<span class="sp"></span>${srcBadge}</h4>
      <div class="chosen">▶ ${esc(pickLabel)}</div>
      <div class="why ans"><div><b>이유:</b> ${esc(reason || "-")}</div>${
        fc ? `<div><b>예상 도달:</b> 웨이브 ${fc.wave} (클리어 확률 ${(fc.clear * 100).toFixed(1)}%)</div>` : ""
      }<div><b>행동:</b> ${pick + 1}</div></div>
      ${fc ? `<div class="psrc">${forecast
        ? "예상 도달 · 클리어 확률: 모델이 직접 예측"
        : "예상 도달 · 클리어 확률: 기록 기반 추정 · 규칙 AI는 예측하지 않아서, 비슷한 상황의 400판이 실제로 간 곳을 보여줘요 (SFT 정답과 같은 방식)"}</div>` : ""}
      ${probs ? `<div class="psrc">${source === "model" ? "모델 출력 확률" : "규칙 점수 비중 (확률 아님)"}</div>` : ""}
      <ol class="cands">${d.actions
        .map((a, i) => {
          const pct = probs ? Math.round((probs[i] ?? 0) * 100) : null;
          return `<li class="${i === pick ? "pick" : ""}"><div class="top"><span class="lbl">${esc(a.label)}</span>${
            pct === null ? "" : `<span class="pct">${pct}%</span>`
          }</div>${pct === null ? "" : `<div class="pbar"><span style="width:${pct}%"></span></div>`}</li>`;
        })
        .join("")}</ol>`;
    if (preview) {
      return;
    }
    if (fc && typeof wave === "number") {
      this.fcLog.note(wave, fc);
      this.renderForecast();
    }
    const pickPct = probs ? Math.round((probs[pick] ?? 0) * 100) : null;
    this.history.unshift({ wave, kind, label: pickLabel, pct: pickPct, fc: fc?.wave ?? null });
    this.history.length = Math.min(this.history.length, 40);
    this.histEl.innerHTML = this.history
      .map(h => `<li><span class="w">W${h.wave}</span><span class="k">${esc(h.kind)}</span><span class="a">${esc(h.label)}</span>${
        h.fc === null ? "" : `<span class="p" title="예상 도달 웨이브">→W${h.fc}</span>`
      }</li>`)
      .join("");
    const cnt = document.getElementById("prai-hcount");
    if (cnt) {
      cnt.textContent = String(this.history.length);
    }
  }

  /** Both sides of the current battle (names, levels, types, HP) and the party, refreshed a few times a second. */
  private renderBattle() {
    let html = "";
    try {
      const battle = globalScene?.currentBattle;
      const party = globalScene?.getPlayerParty?.() ?? [];
      if (!battle || party.length === 0) {
        html = `<h4>배틀 상황</h4><div class="hint">게임이 시작되면 양쪽 포켓몬이 여기 보여요.</div>`;
      } else {
        const live = estimateForecast();
        const biome = globalScene.arena ? getBiomeName(globalScene.arena.biomeId) : "";
        const trainer = battle.trainer?.getName?.();
        const enemies = (globalScene.getEnemyField() ?? []).filter(p => p && !p.isFainted());
        const mine = (globalScene.getPlayerField() ?? []).filter(p => p && !p.isFainted());
        html = `<h4>웨이브 ${battle.waveIndex}${biome ? ` · ${esc(biome)}` : ""}<span class="sp"></span>${
          trainer ? `<span class="badge">${esc(trainer)}</span>` : battle.double ? `<span class="badge">더블 배틀</span>` : ""
        }</h4>
          ${live ? `<div class="wlive" title="기록 기반 추정 (비슷한 상황의 400판)"><span>예상 도달 (실시간 추정)</span><b>웨이브 ${live.wave}</b></div>
          <div class="wmeter"><span style="width:${Math.min(100, (battle.waveIndex / Math.max(live.wave, 1)) * 100)}%"></span></div>
          <div class="wsub"><span>지금 웨이브 ${battle.waveIndex}</span><span>클리어 확률 ${(live.clear * 100).toFixed(1)}%</span></div>` : ""}
          <div class="side">상대</div>${enemies.map(p => monHtml(p, false)).join("") || `<div class="hint">-</div>`}
          <div class="side">내 포켓몬</div>${mine.map(p => monHtml(p, true)).join("") || `<div class="hint">-</div>`}
          <div class="side" style="margin-top:8px">파티 ${party.filter(p => !p.isFainted()).length}/${party.length}</div>
          <div class="party" title="파티 체력">${party
            .map(p => {
              const r = p.isFainted() ? 0 : p.getHpRatio();
              return `<i title="${esc(p.name)} ${Math.round(r * 100)}%"><b style="width:${Math.round(r * 100)}%;background:${hpColor(r)}"></b></i>`;
            })
            .join("")}</div>`;
      }
    } catch {
      return;
    }
    if (html !== this.lastBattleHtml) {
      this.lastBattleHtml = html;
      this.battleEl.innerHTML = html;
    }
  }

  /** Forecast vs outcome: this run's forecast curve, and the error GRPO scores once a run ends. */
  private renderForecast() {
    const cur = this.fcLog.current();
    if (!cur || !cur.points.length) {
      return;
    }
    const pts = cur.points;
    const maxW = Math.max(10, ...pts.map(p => Math.max(p[0], p[1])), cur.final ?? 0) + 2;
    const W = 340;
    const H = 110;
    const x = (w: number) => 26 + ((w - 1) / Math.max(maxW - 1, 1)) * (W - 34);
    const y = (w: number) => H - 16 - ((w - 1) / Math.max(maxW - 1, 1)) * (H - 26);
    const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(" ");
    const ticks = [1, Math.round(maxW / 2), maxW].map(t => `<text x="2" y="${y(t) + 3}" fill="#6b7385" font-size="9">W${t}</text>`).join("");
    const actual = cur.final !== undefined
      ? `<line x1="26" x2="${W - 8}" y1="${y(cur.final)}" y2="${y(cur.final)}" stroke="#f87171" stroke-dasharray="4 3"/>
         <text x="${W - 8}" y="${y(cur.final) - 3}" fill="#f87171" font-size="10" text-anchor="end">실제 W${cur.final}</text>`
      : "";
    const svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" style="display:block">
      ${ticks}
      <line x1="${x(1)}" y1="${y(1)}" x2="${x(maxW)}" y2="${y(maxW)}" stroke="#3a4256" stroke-dasharray="2 3"/>
      ${actual}
      <path d="${line}" fill="none" stroke="#6ea8ff" stroke-width="2"/>
      ${pts.map(p => `<circle cx="${x(p[0])}" cy="${y(p[1])}" r="2.2" fill="#6ea8ff"><title>웨이브 ${p[0]}에서 예측: W${p[1]} (클리어 ${(p[2] * 100).toFixed(1)}%)</title></circle>`).join("")}
      <text x="${W - 8}" y="${H - 3}" fill="#6b7385" font-size="9" text-anchor="end">진행한 웨이브 →</text>
    </svg>`;
    const done = this.fcLog.runs.filter(r => r.final !== undefined);
    const err = this.fcLog.waveError();
    const brier = this.fcLog.clearBrier();
    this.fcEl.innerHTML = `<h4>예측 vs 실제 결과<span class="sp"></span><span class="badge">${done.length}판 채점</span></h4>
      <div class="side">이번 판: 웨이브마다 예측한 도달 웨이브 (파랑) · 점선 대각선 = 지금 웨이브</div>
      ${svg}
      ${done.length ? `<div class="cstats">
        <div><b>${err === null ? "-" : err.toFixed(1)}</b><span>도달 웨이브 평균 오차</span></div>
        <div><b>${brier === null ? "-" : brier.toFixed(3)}</b><span>클리어 확률 Brier</span></div>
      </div>
      <div class="runs">${done
        .slice(-10)
        .reverse()
        .map(r => `<span class="chip ${r.cleared ? "win" : "lose"}">첫 예측 W${r.points[0][1]} → 실제 W${r.final}</span>`)
        .join("")}</div>` : ""}
      <div class="note">GRPO에서는 모델이 직접 쓴 예측을 이렇게 채점해요: 도달 웨이브 오차(|예측-실제|/20)와 클리어 확률 Brier. 0에 가까울수록 정확해요.</div>`;
  }

  private renderRuns() {
    this.runsEl.innerHTML = this.runs
      .slice(-12)
      .map(r => `<span class="chip ${r.result === "클리어" ? "win" : "lose"}">W${r.wave} ${r.result}</span>`)
      .join("");
  }

  /** Status dot: green while auto play runs, amber after a game over, red on an error. */
  private refreshState() {
    const t = this.statusEl?.textContent ?? "";
    const state = t.startsWith("오류") ? "err" : t.startsWith("게임 종료") ? "end" : this.auto ? "run" : "idle";
    this.statusEl.dataset.state = state;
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

    if (phaseName === "GameOverPhase" && !this.ended) {
      this.ended = true;
      const wave = globalScene.currentBattle?.waveIndex ?? 0;
      const won = Boolean((phase as any).isVictory);
      this.runs.push({ wave, result: won ? "클리어" : "패배" });
      this.renderRuns();
      this.fcLog.end(wave, won);
      this.renderForecast();
      this.setStatus(`게임 종료: 웨이브 ${wave} ${won ? "클리어" : "패배"} · 다시 하려면 "새 게임"`);
      // One run per start: auto play stops here instead of starting another run.
      if (this.auto) {
        this.toggleAuto();
      }
      this.stepTokens = 0;
    }

    // The AI presses buttons only while auto play runs or a ⏭ step is under way; otherwise the human
    // plays and the AI just keeps showing its recommendation for whatever screen is up.
    const stepping = this.auto || this.stepTokens > 0 || this.stepFlow;
    const intro = phaseName === "SelectGenderPhase";

    // "Press A to continue" messages: advance at the chosen pace.
    if (
      (ui.mode === UiMode.MESSAGE || ui.mode === UiMode.EVOLUTION_SCENE || ui.mode === UiMode.EGG_HATCH_SCENE)
      && handler?.awaitingActionInput
      && stepping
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
    if (!stepping && !intro) {
      this.recommendTick(phaseName);
      return;
    }
    const d = detectDecision();
    // The one-time intro (gender question) is answered automatically so a fresh browser can start.
    if (!d && (this.auto || this.stepFlow) && !this.ended) {
      this.watchdog(phaseName, ui, handler);
    } else {
      this.stuckSig = "";
    }
    if (!d) {
      return;
    }
    // A ⏭ step ends at the next decision: show the recommendation there and wait (next tick).
    if (!this.auto && this.stepTokens <= 0 && !intro) {
      this.stepFlow = false;
      return;
    }
    this.previewSig = "";
    this.previewTarget = null;
    if (!intro) {
      this.stepTokens = Math.max(0, this.stepTokens - 1);
      this.stepFlow = !this.auto;
    }
    this.busy = true;
    try {
      const choice = await this.decide(d);
      if (this.ended || detectDecision(false)?.actions.map(a => a.id).join() !== d.actions.map(a => a.id).join()) {
        return; // the screen changed while the model was thinking (e.g. the human picked)
      }
      const action = d.actions[choice.index];
      this.renderPanel(d, choice.index, choice.reason, choice.probs, choice.probSource, false, choice.forecast);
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

  /** The model's pick when it is loaded and answers in form; otherwise the rule policy (and the panel says why). */
  private rewardSeen = new Map<string, number>();

  private async decide(d: Decision): Promise<PolicyChoice & { note?: string }> {
    // A reward whose use is cancelled (e.g. Memory Mushroom, then "don't learn") comes back on the same screen;
    // the third time in a wave, skip it instead of going round again.
    if (d.kind === "reward") {
      const key = `${globalScene.currentBattle?.waveIndex}|${d.actions.map(a => a.label).join("|")}`;
      const n = (this.rewardSeen.get(key) ?? 0) + 1;
      if (this.rewardSeen.size > 50) {
        this.rewardSeen.clear();
      }
      this.rewardSeen.set(key, n);
      const skip = d.actions.findIndex(a => a.id === "skip");
      if (n >= 3 && skip >= 0) {
        return { index: skip, reason: "같은 보상 화면이 반복돼서(아이템 사용이 취소됨) 이번 보상은 건너뛰어요." };
      }
    }
    // Only the decision kinds the model was trained on go to it. Yes/no prompts ("switch before the next wave?",
    // "leave without an item?"), release and mystery-event options never (or almost never) came up in the env
    // driver's runs, and before a run starts (the one-time gender question) there is no game state at all.
    if (this.model.state === "ready" && globalScene.currentBattle && MODEL_KINDS.has(d.kind)) {
      try {
        const a = await this.model.choose(d);
        this.renderModel();
        if (a) {
          return { index: a.index, reason: a.reason, forecast: a.forecast, probSource: "model" };
        }
        const c = greedyChoice(d);
        return { ...c, reason: `(모델 답이 형식에 맞지 않아 규칙으로 대신 골랐어요) ${c.reason}` };
      } catch (e) {
        console.error("[pokerogue-ai] model failed", e);
      }
    }
    return greedyChoice(d);
  }

  private renderModel() {
    const m = this.model;
    if (!this.modelEl) {
      return;
    }
    const pct = Math.round(m.progress * 100);
    const s = m.stats;
    const body = {
      idle: `<div class="hint">모델 준비 중…</div>`,
      nogpu: `<div class="hint">이 브라우저는 WebGPU를 지원하지 않아 규칙 기반 AI로 플레이해요. (Chrome·Edge 최신 버전 권장)</div>`,
      loading: `<div class="hint">처음 한 번만 모델 파일(약 330MB)을 받아요. 받는 동안은 규칙 기반 AI가 대신 플레이해요.</div>
        <div class="pbar"><span style="width:${pct}%"></span></div><div class="hint">${pct}% · ${esc(m.progressText.slice(0, 90))}</div>`,
      ready: `<div class="hint">브라우저에서 실행 중 · 결정 ${s.n}번${s.n ? ` · 평균 ${Math.round(s.totalMs / s.n)}ms` : ""}${
        s.invalid ? ` · 형식 오류 ${s.invalid}번(규칙으로 대체)` : ""}</div>`,
      error: `<div class="hint">모델을 불러오지 못해 규칙 기반 AI로 플레이해요. (${esc(m.error.slice(0, 120))})</div>`,
    }[m.state];
    const badge = m.state === "ready" ? `<span class="badge model">${MODEL_LABEL}</span>` : `<span class="badge rule">규칙 기반</span>`;
    this.modelEl.innerHTML = `<h4>AI 모델<span class="sp"></span>${badge}</h4>${body}`;
  }

  private think(): Promise<void> {
    return wait(SPEEDS[this.speed].think);
  }

  // #endregion

  // #region acting through the real UI

  /** Step mode: box the element the next step will press, on the screen that is showing now. moveCursor puts
   * the game's own cursor there too (done once per decision). The first screen of a multi-screen action is
   * boxed (e.g. "싸운다" for a move); the tag names the final choice. */
  /**
   * Whenever the AI is not pressing (auto off, between steps), the human may play. Each time a new decision shows up (also a new turn with the
   * same options) the AI's pick is computed once and pointed at, without touching the game's cursor. While the
   * human is inside the sub-menus of a battle command (fight / party / ball), the recommendation stays and the
   * box moves to the matching entry there; it clears once the game moves on to something that is no decision.
   */
  private recommendTick(phaseName: string) {
    const ui = globalScene.ui;
    let d = phaseName === "SelectGenderPhase" ? null : detectDecision(false);
    // Human went straight into the move / party / ball menu of a new turn: still recommend for this turn.
    if (!d && phaseName === "CommandPhase" && [UiMode.FIGHT, UiMode.PARTY, UiMode.BALL].includes(ui.mode)
      && (!this.previewTarget || this.previewTarget.d.kind !== "command")) {
      d = commandDecision();
    }
    if (d) {
      const turn = globalScene.currentBattle?.turn ?? 0;
      const sig = `A|${phaseName}|${d.kind}|${turn}|${d.actions.map(a => `${a.id}=${a.label}`).join(",")}`;
      if (sig !== this.previewSig) {
        this.previewSig = sig;
        const mode = globalScene.ui.mode;
        if (this.model.state === "ready") {
          this.setStatus(`웨이브 ${globalScene.currentBattle?.waveIndex ?? "-"} · AI 생각 중…`);
        }
        void this.decide(d).then(c => {
          if (this.previewSig !== sig) {
            return; // already moved on
          }
          this.renderPanel(d, c.index, c.reason, c.probs, c.probSource, true, c.forecast);
          const note = document.createElement("div");
          note.className = "prai-preview";
          note.textContent = `AI 추천: "${d.actions[c.index].label}"`;
          this.decEl.prepend(note);
          this.previewTarget = { d, action: d.actions[c.index], reason: c.reason, mode };
          this.setStatus(`웨이브 ${globalScene.currentBattle?.waveIndex ?? "-"} · AI 추천 (⏭ 한 단계 / 직접 선택)`);
          this.previewAt = 0;
        });
      }
    } else {
      const t = this.previewTarget;
      const inSubmenu = !!t && phaseName === t.d.phase && ui.mode !== UiMode.MESSAGE;
      if (!inSubmenu) {
        if (this.previewSig || this.previewTarget) {
          this.previewSig = "";
          this.previewTarget = null;
          this.hideBox();
        }
        return;
      }
    }
    // Follow menus as they open and slide.
    if (Date.now() - this.previewAt > 200) {
      this.previewAt = Date.now();
      this.showPreviewBox(false, "AI 추천");
    }
  }

  private showPreviewBox(moveCursor: boolean, prefix = "다음") {
    const t = this.previewTarget;
    if (!t) {
      return;
    }
    const { d, action } = t;
    const h = globalScene.ui.getHandler() as any;
    const [kind, arg] = action.id.split(":");
    const n = Number(arg);
    const cur = (i: number) => {
      if (moveCursor) {
        h.setCursor?.(i);
      }
    };
    let box: Box | null = null;
    const mode = globalScene.ui.mode;
    // Sub-screens reached from the decision's own screen (move list, party option menu, summary, ...):
    // the box follows the recommendation into them instead of disappearing.
    if (mode === UiMode.MESSAGE) {
      // A message between screens (e.g. "어느 기술을 잊게 하고싶은가?"): nothing of the pick is on screen.
      this.hideBox();
      return;
    }
    let sub = this.submenuBox(d, kind, n, mode, h);
    if (sub === undefined && mode !== t.mode) {
      sub = null; // another screen we don't map: tag only, never the old screen's bounds
    }
    try {
      switch (sub !== undefined ? "sub" : d.kind) {
        case "sub":
          box = sub ?? null;
          break;
        case "command": {
          const idx = kind === "move" || kind === "struggle" ? Command.FIGHT : kind === "ball" ? Command.BALL : Command.POKEMON;
          cur(idx);
          box = commandTextBounds(h, idx);
          break;
        }
        case "target": {
          cur(n);
          box = boundsOf([...globalScene.getPlayerField(), ...globalScene.getEnemyField()].find(f => f.getBattlerIndex() === n));
          break;
        }
        case "faint_switch":
        case "release":
        case "item_target":
          if (kind !== "cancel") {
            cur(n);
            box = boundsOf(h.partySlots?.[n]);
          }
          break;
        case "reward":
          if (kind !== "skip") {
            if (moveCursor) {
              h.setRowCursor?.(1);
            }
            cur(n);
            box = rewardBounds(h.options?.[n]);
          }
          break;
        case "learn_move": {
          const row = kind !== "skip" ? 0 : 1;
          cur(row);
          box = optionRowBounds(h, row);
          break;
        }
        case "confirm":
        case "option":
          cur(n);
          box = kind === "me" ? boundsOf(h.optionsContainer?.list?.[n]) : optionRowBounds(h, n);
          break;
      }
    } catch {
      box = null;
    }
    this.showBox(box, `${prefix} ▶ ${action.label.split(":")[0]}`, true, t.reason);
  }

  /**
   * Box for a screen that is not the decision's own one, or undefined when the current screen is the
   * decision's own screen (the caller then boxes it as usual). null = nothing to box here (tag only).
   */
  private submenuBox(d: Decision, kind: string, n: number, mode: UiMode, h: any): Box | null | undefined {
    if (d.kind === "command") {
      if (mode === UiMode.COMMAND) {
        return undefined;
      }
      if (mode === UiMode.FIGHT) {
        return kind === "move" || kind === "struggle" ? boundsOf(h.movesContainer?.list?.[kind === "struggle" ? 0 : n]) : null;
      }
      if (mode === UiMode.PARTY) {
        if (kind !== "switch") {
          return null;
        }
        return h.optionsMode ? topOptionBounds(h) : boundsOf(h.partySlots?.[n]);
      }
      return null; // ball list, target select, ...: the tag still says what the AI picked
    }
    if (d.kind === "faint_switch" || d.kind === "release" || d.kind === "item_target") {
      // "포켓몬을 어떻게 하겠습니까?" option menu on top of the party list: the AI takes the first option.
      return mode === UiMode.PARTY && h.optionsMode ? topOptionBounds(h) : undefined;
    }
    if (d.kind === "learn_move" && mode === UiMode.SUMMARY) {
      return kind === "skip" ? null : boundsOf(h.moveRowsContainer?.list?.[n]) ?? boundsOf(h.moveCursorObj, 200);
    }
    return undefined;
  }

  private async perform(d: Decision, action: LegalAction, reason: string) {
    this.previewTarget = null;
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
    if (q.has("praiReward")) {
      // Debug: ?praiReward=MEMORY_MUSHROOM offers that reward after every wave.
      (activeOverrides as any).ITEM_REWARD_OVERRIDE = [{ name: q.get("praiReward") }];
    }
    const starters = makeStarters([SpeciesId.BULBASAUR, SpeciesId.CHARMANDER, SpeciesId.SQUIRTLE]);
    scene.seed = Math.random().toString(36).slice(2, 12);
    scene.resetSeed();
    const selectStarterPhase = new SelectStarterPhase();
    scene.phaseManager.pushNew("EncounterPhase", false);
    selectStarterPhase.initBattle(starters as any);
    this.setStatus("새 게임 시작");
    // Messages of the new run's start advance by themselves up to the first decision.
    this.stepFlow = !this.auto;
    if (!this.auto && this.stepTokens === 0) {
      this.decEl.innerHTML = `<h4>AI 판단</h4><div class="hint">결정마다 AI 추천과 이유가 여기와 게임 화면에 떠요. "⏭ 한 단계" / "▶ 자동"으로 AI에게 맡기거나 직접 선택하세요.</div>`;
    }
  }

  // #endregion
}

// #region decision detection (mirrors env/driver.ts, read-only)

function detectDecision(act = true): Decision | null {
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
      if (act) {
        handler.processInput(Button.ACTION);
      }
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
      context: { fieldIndex: handler.fieldIndex },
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
    return { kind: mode === UiMode.CONFIRM ? "confirm" : "option", phase: phaseName, actions, context: { text: lastMessage() } };
  }
  if (mode === UiMode.MYSTERY_ENCOUNTER && phaseName === "MysteryEncounterPhase") {
    const enc = globalScene.currentBattle.mysteryEncounter as any;
    const opts = enc?.options ?? [];
    return {
      kind: "option",
      phase: phaseName,
      actions: opts.map((o: any, i: number) => ({ id: `me:${i}`, label: stripTags(String(o?.dialogue?.buttonLabel ?? `option ${i + 1}`)) })),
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
  // Same actions, labels and order as env/driver.ts (the model was trained on those prompts).
  const trapped = !pokemon.isTrapped ? false : pokemon.isTrapped();
  if (!trapped) {
    globalScene.getPlayerParty().forEach((p, i) => {
      if (i >= globalScene.currentBattle.getBattlerCount() && p.isAllowedInBattle() && !p.isFainted()) {
        actions.push({ id: `switch:${i}`, label: `교체: ${p.name}` });
      }
    });
  }
  const battle = globalScene.currentBattle;
  if (battle.battleType === 0 /* WILD */ && !battle.isBattleMysteryEncounter?.()) {
    const counts = globalScene.pokeballCounts;
    for (const ball of Object.keys(counts).map(Number)) {
      if (counts[ball] > 0) {
        actions.push({ id: `ball:${ball}`, label: `${getPokeballName(ball)} 던지기 (${counts[ball]}개)` });
      }
    }
  }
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
      } else if (handler.partyUiMode === PartyUiMode.REMEMBER_MOVE_MODIFIER) {
        // Memory Mushroom: pick a pokemon and a move to remember (as env/driver.ts; without it the game loops
        // back to the reward screen after a bare pokemon pick).
        (p.getLearnableLevelMoves() as unknown as [number, MoveId][]).forEach((lm, j) => {
          const moveId = Array.isArray(lm) ? lm[1] : (lm as unknown as MoveId);
          actions.push({ id: `party:${i}:${j}`, label: `${p.name} - ${allMoves[moveId]?.name} 다시 배우기` });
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

function lastMessage(): string {
  const h = globalScene.ui.getMessageHandler?.() as any;
  return stripTags(String(h?.message?.text ?? ""));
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

// #region side panel helpers

function esc(s: string): string {
  return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

const TYPE_KO: Record<string, [string, string]> = {
  NORMAL: ["노말", "#9fa19f"], FIRE: ["불꽃", "#e62829"], WATER: ["물", "#2980ef"], GRASS: ["풀", "#3fa129"],
  ELECTRIC: ["전기", "#d9a800"], ICE: ["얼음", "#3dc7ef"], FIGHTING: ["격투", "#ff8000"], POISON: ["독", "#9141cb"],
  GROUND: ["땅", "#915121"], FLYING: ["비행", "#6fa8e0"], PSYCHIC: ["에스퍼", "#ef4179"], BUG: ["벌레", "#91a119"],
  ROCK: ["바위", "#a29b70"], GHOST: ["고스트", "#704170"], DRAGON: ["드래곤", "#5060e1"], DARK: ["악", "#624d4e"],
  STEEL: ["강철", "#5f9bb0"], FAIRY: ["페어리", "#e060e0"], STELLAR: ["스텔라", "#40b5a5"],
};

const STATUS_KO: Partial<Record<StatusEffect, string>> = {
  [StatusEffect.POISON]: "독",
  [StatusEffect.TOXIC]: "맹독",
  [StatusEffect.PARALYSIS]: "마비",
  [StatusEffect.SLEEP]: "잠듦",
  [StatusEffect.FREEZE]: "얼음",
  [StatusEffect.BURN]: "화상",
};

function hpColor(r: number): string {
  return r > 0.5 ? "#4ade80" : r > 0.2 ? "#facc15" : "#f87171";
}

function monHtml(p: Pokemon, isPlayer: boolean): string {
  const r = Math.max(0, Math.min(1, p.getHpRatio()));
  const pct = Math.round(r * 100);
  const types = p
    .getTypes()
    .map(t => TYPE_KO[PokemonType[t]])
    .filter(Boolean)
    .map(([ko, color]) => `<span class="ty" style="background:${color}">${ko}</span>`)
    .join("");
  const st = p.status?.effect ? STATUS_KO[p.status.effect] : undefined;
  const boss = !isPlayer && ((p as any).bossSegments ?? 0) > 1 ? `<span class="st" style="background:#5c2d2d;color:#ffd0d0">보스</span>` : "";
  const hpText = isPlayer ? `${p.hp}/${p.getMaxHp()}` : `${pct}%`;
  return `<div class="mon"><div class="top"><span class="nm">${esc(p.name)}</span><span class="lv">Lv.${p.level}</span>${types}${
    st ? `<span class="st">${st}</span>` : ""
  }${boss}<span class="sp"></span><span class="hpn">${hpText}</span></div><div class="hp ${r > 0.5 ? "g" : r > 0.2 ? "y" : "r"}"><span style="width:${pct}%"></span></div></div>`;
}

// #endregion

/** The top entry of the party screen's option menu (보낸다 / 사용한다 / ...), which the AI's pick confirms. */
function topOptionBounds(h: any): Box | null {
  const texts = ((h.optionsContainer?.list ?? []) as any[]).filter(o => typeof o?.text === "string" && o.text.trim() && o.visible !== false);
  if (!texts.length) {
    return null;
  }
  const top = texts.reduce((a, b) => (b.y < a.y ? b : a));
  return boundsOf(top, 60);
}
