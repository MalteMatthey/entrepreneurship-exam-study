import { Buffer } from "node:buffer";
import { parseJson as parseUntrustedJson } from "../../shared/decode.ts";
import {
  decodeProgressDocument,
  isProgressBankId,
  progressSettingsOf,
  type ProgressDocument,
  type ProgressDocumentBody
} from "../../shared/progress.ts";
import {
  isJsonMediaType,
  jsonError,
  logError,
  maxBodyBytes,
  parseJson,
  progressMethod,
  readBoundedBody,
  responseHeaders,
  sha256Hex,
  syncKey,
  unavailable,
  type ErrorReporter
} from "./http.ts";

/** Where one profile keeps its progress on one bank. */
export interface ProgressSlot {
  readonly profile: string;
  readonly bank: string;
}

export interface ProgressStore {
  read(slot: ProgressSlot, signal: AbortSignal): Promise<ProgressDocument | null>;
  /** Saves `documentJson` only while the saved revision is still `revision` (0 meaning nothing saved yet). */
  write(slot: ProgressSlot, revision: number, documentJson: string, signal: AbortSignal): Promise<boolean>;
}

export function savedProgressDocument(revision: number, body: ProgressDocumentBody): ProgressDocument {
  return {
    revision: revision + 1,
    records: body.records,
    ...progressSettingsOf(body)
  };
}

export function savedProgressJson(revision: number, body: ProgressDocumentBody): string {
  return JSON.stringify(savedProgressDocument(revision, body));
}

export function parseSavedProgress(json: string): ProgressDocument {
  const progress = decodeProgressDocument(parseJson(json, "Saved progress"));
  if (!progress.ok || progress.value.revision === 0) throw new Error("Invalid saved progress");
  return progress.value;
}

/** The document a PUT sends, or the 415, 413 or 400 that refuses it. A body stream that fails to read throws. */
async function readProgress(request: Request): Promise<ProgressDocument | Response> {
  if (!isJsonMediaType(request.headers.get("Content-Type"))) return jsonError(415, "expected_json");
  const body = await readBoundedBody(request);
  if (!body) return jsonError(413, "progress_too_large");
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return jsonError(400, "invalid_progress");
  }
  const parsed = parseUntrustedJson(decoded);
  if (!parsed.ok) return jsonError(400, "invalid_progress");
  const progress = decodeProgressDocument(parsed.value);
  return progress.ok && progress.value.revision < Number.MAX_SAFE_INTEGER
    ? progress.value
    : jsonError(400, "invalid_progress");
}

/** The method and slot of a request, or the 405, 401 or 400 that refuses it. */
function admit(request: Request): { method: "GET" | "PUT"; slot: ProgressSlot } | Response {
  const method = progressMethod(request.method);
  if (method instanceof Response) return method;
  const key = syncKey(request);
  if (key instanceof Response) return key;
  const banks = new URL(request.url).searchParams.getAll("bank");
  const [bank] = banks;
  if (banks.length !== 1 || !isProgressBankId(bank)) return jsonError(400, "invalid_bank");
  return { method, slot: { profile: sha256Hex(key), bank } };
}

async function readSaved(
  store: ProgressStore,
  slot: ProgressSlot,
  signal: AbortSignal,
  allowExams: boolean
): Promise<Response> {
  const progress = (await store.read(slot, signal)) ?? { revision: 0, records: {} };
  if (!allowExams && progress.exams !== undefined) {
    return jsonError(410, "reload_after_bank_update");
  }
  return Response.json(progress, { headers: responseHeaders });
}

async function save(store: ProgressStore, slot: ProgressSlot, request: Request): Promise<Response> {
  const progress = await readProgress(request);
  if (progress instanceof Response) return progress;
  const next = savedProgressDocument(progress.revision, progress);
  const documentJson = JSON.stringify(next);
  if (Buffer.byteLength(documentJson, "utf8") > maxBodyBytes) return jsonError(413, "progress_too_large");
  if (!(await store.write(slot, progress.revision, documentJson, request.signal)))
    return jsonError(409, "revision_conflict");
  return Response.json(next, { headers: responseHeaders });
}

/** The progress API: GET reads a profile's progress on one bank, PUT replaces it with a conditional write. */
export async function handleProgress(
  request: Request,
  store: ProgressStore,
  onError: ErrorReporter = logError,
  options: { readonly allowExams?: boolean } = {}
): Promise<Response> {
  const admitted = admit(request);
  if (admitted instanceof Response) return admitted;
  const { method, slot } = admitted;
  try {
    return method === "GET"
      ? await readSaved(store, slot, request.signal, options.allowExams ?? true)
      : await save(store, slot, request);
  } catch (error) {
    return unavailable(error, onError);
  }
}
