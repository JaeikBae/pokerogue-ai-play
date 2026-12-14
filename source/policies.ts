import { globalScene } from "#app/global-scene";
import { allMoves } from "#data/data-lists";
import { MoveId } from "#enums/move-id";
import { PokemonType } from "#enums/pokemon-type";
import type { Decision } from "./types";

const TYPE_KO: Record<string, string> = {
  NORMAL: "노말", FIRE: "불꽃", WATER: "물", ELECTRIC: "전기", GRASS: "풀", ICE: "얼음", FIGHTING: "격투", POISON: "독",
  GROUND: "땅", FLYING: "비행", PSYCHIC: "에스퍼", BUG: "벌레", ROCK: "바위", GHOST: "고스트", DRAGON: "드래곤", DARK: "악",
  STEEL: "강철", FAIRY: "페어리", STELLAR: "스텔라", UNKNOWN: "???",
};
const typeKo = (t: PokemonType) => TYPE_KO[PokemonType[t]] ?? PokemonType[t];

export interface PolicyChoice {
  index: number;
  /** The policy's forecast for this run: final wave and chance to clear wave 200 (language model only). */
  forecast?: { wave: number; clear: number };
  /** Why this action was chosen, in plain words (shown in the viewer). */
  reason: string;
  /**
   * Optional weight per action (same order as `d.actions`, sums to 1).
   * "model": the policy's own output probabilities (e.g. LLM action-token logprobs normalized over legal actions).
   * "rule": the baseline's score share; not a probability, shown under a different name.
   */
  probs?: number[];
  probSource?: "model" | "rule";
}

function shares(scores: number[]): number[] {
  const pos = scores.map(s => Math.max(s, 0));
  const sum = pos.reduce((a, b) => a + b, 0);
  return sum > 0 ? pos.map(s => s / sum) : pos;
}

/**
 * Baseline heuristic: attack with the move that deals the most expected damage
 * (power x STAB x type effectiveness x accuracy), switch only when forced, take the first reward.
 */
export function greedyChoice(d: Decision): PolicyChoice {
  if (d.kind === "command") {
    const me = globalScene.getPlayerField()[(d.context as any)?.fieldIndex ?? 0];
    const foes = globalScene.getEnemyField().filter(f => f && !f.isFainted());
    const foe = foes.sort((a, b) => a.getHpRatio() - b.getHpRatio())[0];
    let best = -1;
    let bestScore = -Infinity;
    let bestWhy = "";
    const scores = d.actions.map(() => 0);
    d.actions.forEach((a, i) => {
      if (!a.id.startsWith("move:")) {
        return;
      }
      const pm = me.getMoveset()[Number(a.id.split(":")[1])];
      const move = pm.getMove();
      let score = Math.max(move.power, 0);
      let why = "";
      if (score > 0 && foe) {
        const eff = foe.getAttackTypeEffectiveness(move.type, { source: me } as any) ?? 1;
        const stab = me.isOfType(move.type) ? 1.5 : 1;
        const acc = (move.accuracy > 0 ? move.accuracy : 100) / 100;
        score *= eff * stab * acc;
        why = `${move.name}: 위력 ${move.power} × 상성 ${eff}${stab > 1 ? " × 자속 1.5" : ""} × 명중 ${acc} = ${Math.round(score)}, 상대 ${foe.name} (${foe.getTypes().map(typeKo).join("/")})`;
      } else {
        score = 1 + Math.random(); // status move: low priority
        why = `${move.name}: 변화기 (쓸 만한 공격기 없음)`;
      }
      scores[i] = score;
      if (score > bestScore) {
        bestScore = score;
        best = i;
        bestWhy = why;
      }
    });
    if (best >= 0) {
      return { index: best, reason: `기대 데미지가 가장 큼. ${bestWhy}`, probs: shares(scores), probSource: "rule" };
    }
    return { index: 0, reason: "쓸 수 있는 기술이 없어 첫 번째 행동 선택" };
  }
  if (d.kind === "learn_move") {
    // Status moves have power -1 (or 0): say "변화기" instead of a meaningless number.
    const powerText = (p: number) => (p > 0 ? `위력 ${p}` : "변화기");
    // Replace the weakest damaging move if the new move hits harder; otherwise skip.
    const ctx = d.context as { pokemon: string; newMove: string; newMoveId: string };
    const phase = globalScene.phaseManager.getCurrentPhase() as any;
    const pokemon = phase.getPokemon();
    const newPower = allMoves[MoveId[ctx.newMoveId as keyof typeof MoveId]]?.power ?? 0;
    const moves = pokemon.getMoveset().map((m: any) => m.getMove());
    const powers: number[] = moves.map((m: any) => m.power);
    const weakest = powers.indexOf(Math.min(...powers));
    if (newPower > powers[weakest]) {
      return {
        index: weakest,
        reason: `${ctx.newMove}(${powerText(newPower)})가 ${moves[weakest].name}(${powerText(powers[weakest])})보다 강함`,
      };
    }
    return { index: d.actions.length - 1, reason: `${ctx.newMove}(${powerText(newPower)})가 지금 기술들보다 강하지 않음` };
  }
  if (d.kind === "target") {
    // Hit the enemy with the lowest HP.
    let best = 0;
    let bestHp = Infinity;
    const field = globalScene.getEnemyField();
    d.actions.forEach((a, i) => {
      const t = Number(a.id.split(":")[1]);
      const p = field.find(f => f.getBattlerIndex() === t);
      if (t >= 2 && p && !p.isFainted() && p.getHpRatio() < bestHp) {
        bestHp = p.getHpRatio();
        best = i;
      }
    });
    return { index: best, reason: `HP가 가장 낮은 상대 공격 (${Math.round(bestHp * 100)}%)` };
  }
  if (d.kind === "faint_switch") {
    return { index: 0, reason: "기절하지 않은 첫 번째 포켓몬 내보내기" };
  }
  if (d.kind === "reward") {
    // TMs open a learn-move prompt the baseline may refuse, which would loop back here; prefer other items.
    const tm = ((d.context as any)?.tm ?? []) as boolean[];
    const i = d.actions.findIndex(a => a.id.startsWith("reward:") && !tm[Number(a.id.split(":")[1])]);
    if (i >= 0) {
      return { index: i, reason: `기술머신이 아닌 첫 보상 선택: ${d.actions[i].label.split(":")[0]}` };
    }
    return { index: d.actions.length - 1, reason: "기술머신뿐이라 건너뛰기" };
  }
  if (d.kind === "confirm" && d.phase === "CheckSwitchPhase") {
    return { index: d.actions.length - 1, reason: "웨이브 시작 교체 제안: 기본 정책은 교체하지 않고 그대로 싸움" };
  }
  return { index: 0, reason: "기본 정책: 첫 번째 선택지" };
}

/** Back-compat helper used by the smoke test. */
export function greedyPolicy(d: Decision, _obs: unknown): number {
  return greedyChoice(d).index;
}
