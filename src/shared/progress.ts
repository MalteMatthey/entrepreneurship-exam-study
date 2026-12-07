import { invalid, isBoolean, isCount, isObject, isOneOf, ok, type Dict, type Result } from "./decode.ts";
import { decodeSavedExams, type ExamAttempt } from "./exams.ts";
import { isProgressId, isProgressRecordId, isProgressSignature } from "./ids.ts";

export { isProgressId, isProgressRecordId };

export const progressApiPath = "/api/progress";
export const maxProgressBodyBytes = 1024 * 1024;

/** Only the app of this progress version may save; older tabs get a 410 and reload. */
export const currentProgressVersion = "8";

/**
 * The main bank of this release: all writes need this revision. Kept here rather than read from questions.json,
 * which would put the whole bank into the Netlify function; `tests/content/bank.test.ts` pins it to questions.json.
 */
export const currentBank = { id: "tum-entrepreneurship-study-ws2627-reviewed", revision: "be1f6f69573c2e61" } as const;

export function isCurrentProgressRelease(version: unknown, bankRevision: unknown): boolean {
  return version === currentProgressVersion && bankRevision === currentBank.revision;
}

export const intervals = [2, 4, 7, 14, 21] as const;
export const maximumFixedInterval = 365;
const maximumGrowingInterval: number = intervals[4];
const reviewModes = ["fixed", "growing"] as const;

// S3 keys are limited to 1024 bytes. The base64url bank ID follows the 64-byte profile hash.
export const maxBankBytes = Math.floor(((1024 - "profiles//.json".length - 64) * 3) / 4);

export function isProgressBankId(value: unknown): value is string {
  return isProgressId(value) && new TextEncoder().encode(value).length <= maxBankBytes;
}

export interface ReviewSettings {
  readonly mode: (typeof reviewModes)[number];
  readonly days: number;
  readonly retry: boolean;
  readonly updatedAt: number;
}

export interface SamplingPreference {
  readonly enabled: boolean;
  readonly updatedAt: number;
}

const defaultSamplingPreference: SamplingPreference = Object.freeze({ enabled: true, updatedAt: 0 });
const samplingDefaults = { sampling: defaultSamplingPreference, examSamples: defaultSamplingPreference };
type SamplingPreferenceName = keyof typeof samplingDefaults;
export type SamplingPreferences = Readonly<Record<SamplingPreferenceName, SamplingPreference>>;
const samplingPreferenceNames = Object.keys(samplingDefaults).filter((name): name is SamplingPreferenceName =>
  Object.hasOwn(samplingDefaults, name)
);

export const defaultReviewSettings: ReviewSettings = Object.freeze({
  mode: "growing",
  days: maximumGrowingInterval,
  retry: true,
  updatedAt: 0
});

export function reviewDaysLimit(mode: ReviewSettings["mode"]): number {
  return mode === "fixed" ? maximumFixedInterval : maximumGrowingInterval;
}

export function decodeSavedReviewSettings(value: unknown): ReviewSettings | null {
  if (!isObject(value) || Object.keys(value).length !== 4) return null;
  const { mode, days, retry, updatedAt } = value;
  if (!isOneOf(reviewModes, mode) || !isCount(days) || days < 1 || days > reviewDaysLimit(mode)) return null;
  if (!isBoolean(retry) || !isCount(updatedAt) || updatedAt <= 0) return null;
  return { mode, days, retry, updatedAt };
}

export function defaultSamplingPreferences(): SamplingPreferences {
  return mapSamplingPreferences(name => ({ ...samplingDefaults[name] }));
}

function decodeSamplingPreference(value: unknown): SamplingPreference | null {
  if (!isObject(value) || Object.keys(value).length !== 2) return null;
  const { enabled, updatedAt } = value;
  return isBoolean(enabled) && isCount(updatedAt) ? { enabled, updatedAt } : null;
}

export function decodeSamplingPreferences(value: unknown): Partial<SamplingPreferences> {
  const decoded: Partial<Record<SamplingPreferenceName, SamplingPreference>> = {};
  if (!isObject(value)) return decoded;
  for (const name of samplingPreferenceNames) {
    const preference = decodeSamplingPreference(value[name]);
    if (preference !== null) decoded[name] = preference;
  }
  return decoded;
}

function completeSamplingPreferences(value: Partial<SamplingPreferences>): value is SamplingPreferences {
  return samplingPreferenceNames.every(name => value[name] !== undefined);
}

export function decodeSavedSamplingPreferences(value: unknown): SamplingPreferences | null {
  if (!isObject(value) || Object.keys(value).length !== samplingPreferenceNames.length) return null;
  const decoded = decodeSamplingPreferences(value);
  return completeSamplingPreferences(decoded) ? decoded : null;
}

function mapSamplingPreferences(select: (name: SamplingPreferenceName) => SamplingPreference): SamplingPreferences {
  const preferences = { ...samplingDefaults };
  for (const name of samplingPreferenceNames) preferences[name] = select(name);
  return preferences;
}

const wins = (incoming: SamplingPreference | undefined, current: SamplingPreference): incoming is SamplingPreference =>
  incoming !== undefined &&
  (incoming.updatedAt > current.updatedAt ||
    (incoming.updatedAt > 0 && incoming.updatedAt === current.updatedAt && !incoming.enabled && current.enabled));

export function mergeSamplingPreferences(
  current: SamplingPreferences,
  incoming: Partial<SamplingPreferences>
): { readonly value: SamplingPreferences; readonly changed: boolean } {
  const merged = mapSamplingPreferences(name => {
    const preference = incoming[name];
    return wins(preference, current[name]) ? preference : current[name];
  });
  const changed = samplingPreferenceNames.some(name => merged[name] !== current[name]);
  return { value: changed ? merged : current, changed };
}

export function samplingChoiceChanged(before: SamplingPreferences, after: SamplingPreferences): boolean {
  return samplingPreferenceNames.some(name => before[name].enabled !== after[name].enabled);
}

interface ProgressSettingFields {
  reviewSettings: ReviewSettings;
  sampling: SamplingPreferences;
  exams: readonly ExamAttempt[];
}
type SettingsName = keyof ProgressSettingFields;
export type ProgressSettings = Readonly<Partial<ProgressSettingFields>>;
// Declaration order is the order of the settings fields in serialized documents.
const savedSettingsDecoders: { [Name in SettingsName]: (value: unknown) => ProgressSettingFields[Name] | null } = {
  reviewSettings: decodeSavedReviewSettings,
  sampling: decodeSavedSamplingPreferences,
  exams: decodeSavedExams
};
const isSettingsName = (name: string): name is SettingsName => Object.hasOwn(savedSettingsDecoders, name);
const settingsNames = Object.keys(savedSettingsDecoders).filter(isSettingsName);
const documentKeys = new Set(["revision", "records", ...settingsNames]);

function hasOnlyProgressDocumentKeys(value: Readonly<Dict<unknown>>): boolean {
  return Object.keys(value).every(key => documentKeys.has(key));
}

export function hasProgressSettings(value: ProgressSettings): boolean {
  return settingsNames.some(name => value[name] !== undefined);
}

function setProgressSetting<Name extends SettingsName>(
  settings: Partial<ProgressSettingFields>,
  name: Name,
  value: ProgressSettingFields[Name]
): void {
  settings[name] = value;
}

/** Projects the settings in their serialized order without replacing the input values. */
export function progressSettingsOf(value: ProgressSettings, fallback?: ProgressSettings): ProgressSettings {
  const out: Partial<ProgressSettingFields> = {};
  for (const name of settingsNames) {
    const setting = fallback === undefined ? value[name] : (value[name] ?? fallback[name]);
    if (setting !== undefined) setProgressSetting(out, name, setting);
  }
  return out;
}

export function updatedProgressSettings(
  reviewSettings: ReviewSettings | null,
  sampling?: SamplingPreferences,
  exams?: readonly ExamAttempt[]
): ProgressSettings {
  return {
    ...(reviewSettings !== null && reviewSettings.updatedAt > 0 && { reviewSettings }),
    ...(sampling !== undefined && samplingPreferenceNames.some(name => sampling[name].updatedAt > 0) && { sampling }),
    ...(exams !== undefined && exams.length > 0 && { exams })
  };
}

/** Backups can omit an invalid section. The sync protocol requires every supplied section to be valid. */
export function decodeProgressSettings(
  value: Readonly<Dict<unknown>>,
  invalidField: "reject" | "omit"
): ProgressSettings | null {
  const out: Partial<ProgressSettingFields> = {};
  for (const name of settingsNames) {
    const raw = value[name];
    if (raw === undefined) continue;
    const setting = savedSettingsDecoders[name](raw);
    if (setting !== null) setProgressSetting(out, name, setting);
    else if (invalidField === "reject") return null;
  }
  return out;
}

export interface ProgressEntry {
  signature: string;
  record: Record<string, unknown>;
}

export interface ProgressDocumentBody extends ProgressSettings {
  records: Record<string, ProgressEntry>;
}

export interface ProgressDocument extends ProgressDocumentBody {
  revision: number;
}

const maxRecords = 4096;

function isProgressEntry(value: unknown): value is ProgressEntry {
  return (
    isObject(value) && Object.keys(value).length === 2 && isProgressSignature(value.signature) && isObject(value.record)
  );
}

function isProgressRecords(value: unknown): value is ProgressDocumentBody["records"] {
  if (!isObject(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= maxRecords && entries.every(([id, entry]) => isProgressRecordId(id) && isProgressEntry(entry))
  );
}

function isProgressDocument(value: unknown): value is ProgressDocument {
  if (!isObject(value) || !hasOnlyProgressDocumentKeys(value)) return false;
  const { revision, records } = value;
  return (
    typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 0 &&
    isProgressRecords(records) &&
    decodeProgressSettings(value, "reject") !== null
  );
}

/** Validate the wire structure without rewriting records or settings. */
export function decodeProgressDocument(value: unknown): Result<ProgressDocument> {
  return isProgressDocument(value) ? ok(value) : invalid("Invalid progress document");
}
