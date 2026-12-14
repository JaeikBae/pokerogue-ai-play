/**
 * The language model's prompt, built in the browser exactly as training built it:
 *  - observeFrame() = env/driver.ts observe() (same fields, same values, same JSON-visible keys)
 *  - renderState / buildMessages / parseAnswer / parseForecast = python/pokerogue_ai/prompt.py and forecast.py
 * Any change there must be mirrored here, or the model sees text it was never trained on.
 */
import { globalScene } from "#app/global-scene";
import { BattleType } from "#enums/battle-type";
import { MoveCategory } from "#enums/move-category";
import { MoveId } from "#enums/move-id";
import { PokemonType } from "#enums/pokemon-type";
import { SpeciesId } from "#enums/species-id";
import { Stat } from "#enums/stat";
import { StatusEffect } from "#enums/status-effect";
import { WeatherType } from "#enums/weather-type";
import { TerrainType } from "#data/terrain";
import type { Pokemon } from "#field/pokemon";
import type { Decision } from "./types";

// #region observation (env/driver.ts)

function describePokemon(p: Pokemon, isPlayer: boolean, slot: number) {
  return {
    slot,
    species: SpeciesId[p.species.speciesId],
    name: p.name,
    level: p.level,
    hp: isPlayer ? p.hp : undefined,
    maxHp: isPlayer ? p.getMaxHp() : undefined,
    hpRatio: Math.round(p.getHpRatio() * 1000) / 1000,
    fainted: p.isFainted(),
    onField: p.isOnField(),
    types: p.getTypes().map(t => PokemonType[t]),
    status: p.status?.effect ? StatusEffect[p.status.effect] : null,
    statStages: p.getStatStages?.(),
    stats: isPlayer ? [Stat.HP, Stat.ATK, Stat.DEF, Stat.SPATK, Stat.SPDEF, Stat.SPD].map(s => p.getStat(s)) : undefined,
    ability: p.getAbility()?.name,
    bossSegments: !isPlayer ? ((p as any).bossSegments ?? 0) : undefined,
    moves: isPlayer
      ? p.getMoveset().map(m => ({
          id: MoveId[m.moveId],
          name: m.getMove().name,
          type: PokemonType[m.getMove().type],
          power: m.getMove().power,
          accuracy: m.getMove().accuracy,
          category: MoveCategory[m.getMove().category],
          pp: m.getMovePp() - m.ppUsed,
        }))
      : undefined,
  };
}

export function observeFrame() {
  const battle = globalScene.currentBattle;
  return {
    wave: battle?.waveIndex,
    battleType: battle?.battleType,
    double: battle?.double,
    money: globalScene.money,
    weather: globalScene.arena?.weather?.weatherType ? WeatherType[globalScene.arena.weather.weatherType] : null,
    terrain: globalScene.arena?.terrain?.terrainType ? TerrainType[globalScene.arena.terrain.terrainType] : null,
    battleKind: battle ? BattleType[battle.battleType] : null,
    trainer: battle?.trainer?.getName?.() ?? null,
    party: globalScene.getPlayerParty().map((p, i) => describePokemon(p, true, i)),
    enemy: (globalScene.getEnemyField() ?? []).map((p, i) => describePokemon(p, false, i)),
    items: globalScene.modifiers.map(m => (m as any).type?.name ?? m.constructor.name),
    pokeballs: globalScene.pokeballCounts,
  };
}

// #endregion

// #region prompt (python/pokerogue_ai/prompt.py)

export const SYSTEM_PROMPT =
  "너는 포케로그(PokeRogue)를 플레이하는 AI다. 매 결정마다 먼저 '이유:'에 이번 선택의 판단 근거를 "
  + "짧고 구체적으로 쓰고, 다음 줄에 '예상 도달: 웨이브 N (클리어 확률 P%)'로 이번 런이 몇 웨이브까지 갈지와 "
  + "200웨이브를 클리어할 확률을 스스로 예측해 쓰고, "
  + "마지막 줄에 '행동: 번호' 형식으로 고른 선택지 번호 하나만 쓴다. "
  + "이유에 쓰는 숫자(위력, 상성 배율, 데미지 등)는 실제 게임 계산과 맞아야 하고, 이유와 행동이 서로 일치해야 한다.";

const TYPE_KO: Record<string, string> = {
  NORMAL: "노말", FIRE: "불꽃", WATER: "물", ELECTRIC: "전기", GRASS: "풀", ICE: "얼음",
  FIGHTING: "격투", POISON: "독", GROUND: "땅", FLYING: "비행", PSYCHIC: "에스퍼", BUG: "벌레",
  ROCK: "바위", GHOST: "고스트", DRAGON: "드래곤", DARK: "악", STEEL: "강철", FAIRY: "페어리",
  STELLAR: "스텔라", UNKNOWN: "???",
};
const STATUS_KO: Record<string, string> = {
  POISON: "독", TOXIC: "맹독", PARALYSIS: "마비", SLEEP: "잠듦", FREEZE: "얼음", BURN: "화상", FAINT: "기절",
};
const CATEGORY_KO: Record<string, string> = { PHYSICAL: "물리", SPECIAL: "특수", STATUS: "변화" };
const KIND_KO: Record<string, string> = {
  command: "이번 턴 행동 선택", target: "공격 대상 선택", faint_switch: "기절한 포켓몬 대신 내보낼 포켓몬 선택",
  reward: "웨이브 보상 선택", item_target: "아이템을 쓸 포켓몬 선택", release: "놓아줄 포켓몬 선택",
  learn_move: "새 기술 배우기", confirm: "예/아니오 선택", option: "선택지 고르기",
};
const BATTLE_KO: Record<string, string> = { WILD: "야생 배틀", TRAINER: "트레이너 배틀", MYSTERY_ENCOUNTER: "미스터리 이벤트", CLEAR: "클리어" };
const STAT_KO = ["공격", "방어", "특공", "특방", "스피드", "명중", "회피"];

const get = <T>(m: Record<string, T>, k: any, dflt: T): T => (k != null && Object.hasOwn(m, k) ? m[k] : dflt);
/** Python's round(): halves go to the even neighbour. */
function pyRound(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : r;
}
const pyStr = (v: any): string => (v === null || v === undefined ? "None" : v === true ? "True" : v === false ? "False" : String(v));

function types(ts: string[] | undefined | null): string {
  return (ts ?? []).map(t => get(TYPE_KO, t, t)).join("/");
}

function stages(st: number[] | undefined | null): string {
  const out = (st ?? []).flatMap((s, i) => (s && i < STAT_KO.length ? [`${STAT_KO[i]}${s > 0 ? "+" : ""}${s}`] : []));
  return out.length ? ` 능력변화[${out.join(", ")}]` : "";
}

function move(m: any): string {
  const power = m.power ?? -1;
  const p = power && power > 0 ? `위력 ${power}` : "변화기";
  const acc = m.accuracy ?? -1;
  const a = acc && acc > 0 ? `, 명중 ${acc}` : "";
  return `${m.name}(${pyStr(get(TYPE_KO, m.type, m.type))}/${get(CATEGORY_KO, m.category, "")}, ${p}${a}, PP ${pyStr(m.pp)})`;
}

function mon(p: any, mine: boolean): string {
  const hp = mine && p.hp !== undefined ? `HP ${p.hp}/${p.maxHp}` : `HP ${pyRound((p.hpRatio ?? 0) * 100)}`;
  const st = p.status || "";
  const status = get(STATUS_KO, st, st);
  let s = `${p.name} Lv${p.level} (${types(p.types)}) ${hp}${mine && p.hp !== undefined ? "" : "%"}`;
  if (p.fainted) {
    s += " 기절";
  } else if (status) {
    s += ` 상태:${status}`;
  }
  if (p.ability) {
    s += ` 특성:${p.ability}`;
  }
  if (p.bossSegments) {
    s += ` 보스(실드 ${p.bossSegments})`;
  }
  s += stages(p.statStages);
  if (mine && p.stats?.length) {
    const t = p.stats;
    s += ` 능력치[HP${t[0]} 공${t[1]} 방${t[2]} 특공${t[3]} 특방${t[4]} 스피드${t[5]}]`;
  }
  return s;
}

export type Obs = ReturnType<typeof observeFrame>;

export function renderState(obs: Obs, d: Decision): string {
  const lines: string[] = [];
  let head = `웨이브 ${pyStr(obs.wave)} · ${get(BATTLE_KO, obs.battleKind, obs.battleKind || "")}`;
  if (obs.double) {
    head += " · 더블 배틀";
  }
  if (obs.trainer) {
    head += ` · 트레이너: ${obs.trainer}`;
  }
  head += ` · 돈 ₽${obs.money ?? 0}`;
  if (obs.weather) {
    head += ` · 날씨: ${obs.weather}`;
  }
  if (obs.terrain) {
    head += ` · 필드: ${obs.terrain}`;
  }
  lines.push(head);

  const party = obs.party ?? [];
  const field = party.filter(p => p.onField);
  const bench = party.filter(p => !p.onField);
  lines.push("[내 필드]");
  for (const p of field) {
    lines.push(`- ${mon(p, true)}`);
    for (const m of p.moves ?? []) {
      lines.push(`    · ${move(m)}`);
    }
  }
  if (bench.length) {
    lines.push("[대기 포켓몬]");
    for (const p of bench) {
      lines.push(`- ${mon(p, true)} 기술: ${(p.moves ?? []).map(m => m.name).join(", ")}`);
    }
  }
  const enemies = (obs.enemy ?? []).filter(e => e.onField);
  if (enemies.length) {
    lines.push("[상대 필드]");
    for (const e of enemies) {
      lines.push(`- ${mon(e, false)}`);
    }
  }
  if (obs.items?.length) {
    lines.push(`[보유 아이템] ${obs.items.map(i => String(i)).join(", ")}`);
  }

  lines.push("");
  lines.push(`결정: ${get(KIND_KO, d.kind, d.kind)}`);
  const ctx = (d.context ?? {}) as any;
  if (ctx.text) {
    lines.push(`상황: ${ctx.text}`);
  }
  if ((d.kind === "command" || d.kind === "target") && obs.double && "fieldIndex" in ctx && ctx.fieldIndex < field.length) {
    lines.push(`행동할 포켓몬: ${field[ctx.fieldIndex].name}`);
  }
  if (d.kind === "learn_move" && ctx.newMove) {
    lines.push(`${pyStr(ctx.pokemon)}이(가) ${ctx.newMove}을(를) 배우려 한다. 기술은 4개까지다.`);
  }
  lines.push("선택지:");
  d.actions.forEach((a, i) => lines.push(`${i + 1}. ${a.label}`));
  return lines.join("\n");
}

const USER_SUFFIX = "\n\n이유를 먼저 쓰고, 다음 줄에 '예상 도달: 웨이브 N (클리어 확률 P%)', 마지막 줄에 '행동: 번호'를 써라.";

export function buildMessages(obs: Obs, d: Decision): { role: "system" | "user"; content: string }[] {
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: renderState(obs, d) + USER_SUFFIX },
  ];
}

const FORECAST_RE = /예상\s*도달\s*[:：]?\s*(?:웨이브\s*)?(\d{1,3})(?:[^\n%]*?클리어\s*확률\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*%)?/g;
const LINE_RE = /^\s*예상\s*도달\s*[:：].*$/gm; // same as Python's re.M version (\s may eat a blank line)

export function parseForecast(text: string): { wave: number | null; clear: number | null } {
  const m = [...text.matchAll(FORECAST_RE)];
  if (!m.length) {
    return { wave: null, clear: null };
  }
  const last = m[m.length - 1];
  const w = Number(last[1]);
  let clear: number | null = null;
  if (last[2] !== undefined) {
    const v = Number(last[2]);
    clear = v >= 0 && v <= 100 ? v / 100 : null;
  }
  return { wave: w >= 1 && w <= 200 ? w : null, clear };
}

export function parseAnswer(text: string, nActions: number): { reason: string; index: number | null } {
  const m = [...text.matchAll(/행동\s*[:：]\s*(\d+)/g)];
  if (!m.length) {
    return { reason: text.trim(), index: null };
  }
  const last = m[m.length - 1];
  let reason = text.slice(0, last.index).trim();
  if (reason.startsWith("이유")) {
    reason = reason.replace(/^이유\s*[:：]\s*/, "");
  }
  reason = reason.replace(LINE_RE, "").trim();
  const k = Number(last[1]) - 1;
  return { reason: reason.trim(), index: k >= 0 && k < nActions ? k : null };
}

// #endregion
