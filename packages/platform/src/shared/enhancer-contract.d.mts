export interface SourceHealth {
  source: string;
  status: "available" | "unavailable" | "disabled";
}
export type HealthObserver = (health: SourceHealth) => void;
export function sourceHealth(source: string, status: SourceHealth["status"], onHealth?: HealthObserver): SourceHealth;
export function runEnhancer<T>(source: string, observe?: (() => T | Promise<T>) | null, onHealth?: HealthObserver):
  Promise<{health: SourceHealth; value?: T}>;
export function observeEnhancer<T>(source: string, observe?: (() => T) | null | false, onHealth?: HealthObserver):
  {health: SourceHealth; value?: T};
