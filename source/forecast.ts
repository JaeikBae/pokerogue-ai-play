// Run forecast for the web demo: the same estimate the SFT labels use (python/pokerogue_ai/forecast.py,
// python/label_forecast.py), computed from the live game, plus a record of forecast vs. outcome per run
// (what GRPO scores the model's own forecast against).

import { globalScene } from "#app/global-scene";
import { FORECAST_TABLE } from "./forecast-table";

export const FINAL_WAVE = 200;

export interface Forecast {
  wave: number;
  clear: number;
}

interface Features {
  wave: number;
  myHp: number;
  alive: number;
  lvGap: number;
}

/** Same features as state_features() reads from the rendered prompt (whole party: field + bench). */
function features(): Features | null {
  const battle = globalScene?.currentBattle;
  const party = globalScene?.getPlayerParty?.() ?? [];
  if (!battle || party.length === 0) {
    return null;
  }
  let hp = 0;
  let max = 0;
  let alive = 0;
  for (const p of party) {
    hp += p.hp;
    max += p.getMaxHp();
    alive += p.hp > 0 ? 1 : 0;
  }
  return {
    wave: battle.waveIndex,
    myHp: max ? hp / max : 0,
    alive,
    lvGap: Math.max(...party.map(p => p.level)) - battle.waveIndex,
  };
}

/** ForecastTable.predict(): expected waves still to go (fine bucket shrunk toward coarse), survival product to 200. */
export function estimateForecast(): Forecast | null {
  const f = features();
  if (!f) {
    return null;
  }
  const t = FORECAST_TABLE as unknown as {
    k: number;
    total: [number, number];
    coarse: Record<string, [number, number]>;
    fine: Record<string, [number, number]>;
    hazard: number[];
  };
  const g = t.total[0] / Math.max(t.total[1], 1);
  const coarse = `${Math.min(Math.floor(f.wave / 5), 40)}`;
  const gap = f.lvGap <= -5 ? 0 : f.lvGap < 0 ? 1 : f.lvGap <= 3 ? 2 : 3;
  const fine = `${coarse}|${Math.min(Math.floor(f.myHp * 4), 3)}|${Math.min(f.alive, 6)}|${gap}`;
  const [cs, cn] = t.coarse[coarse] ?? [0, 0];
  const pc = (cs + t.k * g) / (cn + t.k);
  const [fs, fn] = t.fine[fine] ?? [0, 0];
  const togo = (fs + t.k * pc) / (fn + t.k);
  const wave = Math.min(FINAL_WAVE, Math.max(f.wave, Math.round(f.wave + togo)));
  let p = 1;
  for (let w = Math.max(f.wave, 1); w <= FINAL_WAVE; w++) {
    p *= 1 - (t.hazard[w] ?? 0.1);
  }
  return { wave, clear: Math.round(p * 1000) / 1000 };
}

export interface RunRecord {
  /** Forecast made at the first decision of each wave: [current wave, forecast final wave, clear chance]. */
  points: [number, number, number][];
  final?: number;
  cleared?: boolean;
}

/**
 * One record per run. GRPO scores the model's forecast once the run ends: final-wave error |pred - actual|
 * and a Brier score for the clear chance. The panel shows the same numbers for whatever forecast is shown.
 */
export class ForecastLog {
  runs: RunRecord[] = [];

  note(wave: number, fc: Forecast) {
    let cur = this.runs[this.runs.length - 1];
    if (!cur || cur.final !== undefined || (cur.points.length && wave < cur.points[cur.points.length - 1][0])) {
      if (cur && cur.final === undefined) {
        this.runs.pop(); // a new game started before the last one ended: no outcome to score
      }
      cur = { points: [] };
      this.runs.push(cur);
    }
    const last = cur.points[cur.points.length - 1];
    if (!last || last[0] !== wave) {
      cur.points.push([wave, fc.wave, fc.clear]);
    }
  }

  end(wave: number, cleared: boolean) {
    const cur = this.runs[this.runs.length - 1];
    if (cur && cur.final === undefined && cur.points.length) {
      cur.final = cleared ? FINAL_WAVE : wave;
      cur.cleared = cleared;
    }
  }

  current(): RunRecord | undefined {
    return this.runs[this.runs.length - 1];
  }

  /** Mean |forecast - actual final wave| over every recorded point of finished runs. */
  waveError(): number | null {
    const pts = this.runs.flatMap(r => (r.final === undefined ? [] : r.points.map(p => Math.abs(p[1] - r.final!))));
    return pts.length ? pts.reduce((a, b) => a + b, 0) / pts.length : null;
  }

  clearBrier(): number | null {
    const pts = this.runs.flatMap(r => (r.final === undefined ? [] : r.points.map(p => (p[2] - (r.cleared ? 1 : 0)) ** 2)));
    return pts.length ? pts.reduce((a, b) => a + b, 0) / pts.length : null;
  }
}
