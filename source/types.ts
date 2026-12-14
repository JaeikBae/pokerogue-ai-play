// Shared decision types for the headless driver and the in-browser agent.

export type DecisionKind =
  | "command" // fight / switch / ball during a turn
  | "target" // doubles: choose the target of a single-target move
  | "faint_switch" // choose who to send out after a faint
  | "reward" // pick an item after a wave
  | "item_target" // choose which pokemon receives an item
  | "release" // party full after a catch: choose who to release
  | "learn_move" // moveset full: forget a move or skip the new one
  | "confirm" // yes / no prompt
  | "option" // generic option list (mystery encounters, etc.)
  | "game_over";

export interface LegalAction {
  /** Short machine-readable id, e.g. `move:0`, `switch:2`, `reward:1`, `skip`. */
  id: string;
  /** Human-readable label for LLMs and logs. */
  label: string;
}

export interface Decision {
  kind: DecisionKind;
  phase: string;
  actions: LegalAction[];
  /** Free-form context for this decision (prompt text, reward descriptions, ...). */
  context?: unknown;
}
