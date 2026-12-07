import type { ExamAttempt } from "../../shared/exams.ts";
import type { BankIndex } from "../core/bank.ts";
import { mergeProgressData, snapshotToIncoming, type RemoteProgress } from "../core/progress-data.ts";
import type { SamplingPreferences, StudyState } from "../core/types.ts";
import { tabViewText } from "../core/view-state.ts";
import {
  applyProgressData,
  clearProfileProgress,
  emptyProgressData,
  readProgress,
  writeRecoveredProgress,
  writeTabState,
  type PersistState,
  type StoredRead
} from "./local-progress.ts";
import type { BrowserStorage } from "./ports.ts";
import type { ProfileKeys } from "./storage-keys.ts";

export type RecoveryResult = "recovered" | "changed" | "stale" | "storage-unavailable";

export interface CorruptRecovery {
  readonly isCurrent: () => boolean;
  replace(remote: RemoteProgress | null): Promise<RecoveryResult>;
}

export interface RecoveryTarget {
  readonly bank: BankIndex;
  readonly keys: ProfileKeys;
  readonly study: StudyState;
  sampling: SamplingPreferences;
  exams: readonly ExamAttempt[];
  examsDirty: boolean;
  persist: PersistState;
  stale: "revision" | "bank-recovery" | null;
}

interface RecoveryDeps {
  readonly storage: BrowserStorage;
  isActive(): boolean;
  reconcile(read: StoredRead): "changed" | "stale";
  report(error: unknown): void;
  recovered(): void;
}

function recoverProgress(target: RecoveryTarget, deps: RecoveryDeps, remote: RemoteProgress | null): RecoveryResult {
  const { bank, keys, study } = target;
  const { storage } = deps;
  const data = remote
    ? mergeProgressData(emptyProgressData(), snapshotToIncoming(remote, bank)).data
    : emptyProgressData();
  const persisted = remote ? writeRecoveredProgress(storage, keys, bank, data) : clearProfileProgress(storage, keys);
  if (!persisted.ok) return "storage-unavailable";
  applyProgressData(study, data);
  target.sampling = data.sampling;
  target.exams = data.exams;
  target.examsDirty = false;
  target.persist = { kind: "ok", text: persisted.value };
  if (persisted.value !== null) writeTabState(storage.session, keys, tabViewText(study, bank), null);
  deps.recovered();
  return "recovered";
}

function recoverLocked(target: RecoveryTarget, deps: RecoveryDeps, text: string, remote: RemoteProgress | null) {
  if (target.stale) return "stale";
  const read = readProgress(deps.storage.local, target.keys.progress);
  if (read.kind === "unreadable") return "storage-unavailable";
  if (read.kind === "corrupt" && read.text === text) return recoverProgress(target, deps, remote);
  return deps.reconcile(read);
}

export function beginCorruptRecovery(target: RecoveryTarget, deps: RecoveryDeps): CorruptRecovery | null {
  if (target.persist.kind !== "corrupt-storage") return null;
  const { text } = target.persist;
  const isCurrent = () => deps.isActive() && target.persist.kind === "corrupt-storage" && target.persist.text === text;
  return {
    isCurrent,
    async replace(remote) {
      let outcome: RecoveryResult = "changed";
      const locked = await deps.storage.exclusive(target.keys.progress, () => {
        if (isCurrent()) outcome = recoverLocked(target, deps, text, remote);
      });
      if (locked.ok) return outcome;
      deps.report(locked.error);
      return "storage-unavailable";
    }
  };
}
