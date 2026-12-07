// Storage key names are part of the persistence contract; renaming one drops saved browser state.
import { ok, type Result } from "../../shared/decode.ts";
import { encodeStorageId } from "../core/fingerprint.ts";
import type { BrowserStorage, StorageFailure } from "./ports.ts";

export const preferenceNames = [
  "sidebarCollapsed",
  "sourcesOpen",
  "slidePreview",
  "shortcuts",
  "questionOrder",
  "reviewsPaused",
  "includeOptionalPapers",
  "chartView",
  "tourSeen",
  "theme"
] as const;
export type PreferenceName = (typeof preferenceNames)[number];
const sharedPreferences: readonly PreferenceName[] = [
  "sidebarCollapsed",
  "slidePreview",
  "sourcesOpen",
  "shortcuts",
  "questionOrder",
  "reviewsPaused",
  "includeOptionalPapers",
  "theme"
];

export interface ProfileKeys {
  readonly progress: string;
  readonly samples: string;
  readonly pending: string;
  readonly exams: string;
  readonly activeExam: string;
}

export interface StorageKeys {
  readonly prefix: string;
  readonly device: string;
  readonly customBank: string;
  readonly preferences: Readonly<Record<PreferenceName, string>>;
  profile(deviceKey: string, bankId: string): ProfileKeys;
}

export function storageKeys(prefix: string, courseBankId: string): StorageKeys {
  return {
    prefix: `${prefix}-`,
    device: `${prefix}-device-sync-v1`,
    customBank: `${prefix}-custom-bank-v2/${encodeStorageId(courseBankId)}`,
    preferences: {
      sidebarCollapsed: `${prefix}-sidebar-v1`,
      sourcesOpen: `${prefix}-show-sources-v1`,
      slidePreview: `${prefix}-slide-preview-v1`,
      shortcuts: `${prefix}-study-shortcuts-v1`,
      questionOrder: `${prefix}-question-order-v1`,
      reviewsPaused: `${prefix}-reviews-paused-v1`,
      includeOptionalPapers: `${prefix}-include-optional-papers-v1`,
      chartView: `${prefix}-chart-view-v1`,
      tourSeen: `${prefix}-quick-tour-v2`,
      theme: `${prefix}-theme-v1`
    },
    profile(deviceKey, bankId) {
      const progress = `${prefix}-study-profile-v2/${deviceKey}/${encodeStorageId(bankId)}`;
      return {
        progress,
        samples: `${progress}/scenario-samples`,
        pending: `${progress}/pending-progress`,
        exams: `${progress}/exams`,
        activeExam: `${progress}/active-exam`
      };
    }
  };
}

export type StorageChange =
  | { readonly kind: "cleared" }
  | { readonly kind: "preference"; readonly name: PreferenceName }
  | { readonly kind: "device" }
  | { readonly kind: "custom-bank" }
  | { readonly kind: "progress" }
  | { readonly kind: "active-exam" }
  | { readonly kind: "other" };

function classifyProfileKey(key: string, profile: ProfileKeys | null): StorageChange {
  if (!profile) return { kind: "other" };
  if (key === profile.progress || key === profile.samples || key === profile.exams) return { kind: "progress" };
  return key === profile.activeExam ? { kind: "active-exam" } : { kind: "other" };
}

export function classifyStorageChange(
  keys: StorageKeys,
  key: string | null,
  profile: ProfileKeys | null
): StorageChange {
  if (key === null) return { kind: "cleared" };
  const name = sharedPreferences.find(preference => keys.preferences[preference] === key);
  if (name) return { kind: "preference", name };
  if (key === keys.device) return { kind: "device" };
  if (key === keys.customBank) return { kind: "custom-bank" };
  return classifyProfileKey(key, profile);
}

export function clearAppKeys(
  storage: Pick<BrowserStorage, "local" | "session">,
  prefix: string
): Result<null, StorageFailure> {
  for (const store of [storage.local, storage.session]) {
    const listed = store.keys();
    if (!listed.ok) return listed;
    for (const key of listed.value) {
      if (!key.startsWith(prefix)) continue;
      const removed = store.remove(key);
      if (!removed.ok) return removed;
    }
  }
  return ok(null);
}
