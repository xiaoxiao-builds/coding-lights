import type { DatabaseSync } from "node:sqlite";

export function recoverStaleReadonlySqliteSnapshots(): void;

export function withStableReadonlySqliteSnapshot<Result>(
  databasePath: string,
  inspect: (database: DatabaseSync) => Result,
  options?: { maxFamilyBytes?: number },
): Result;
