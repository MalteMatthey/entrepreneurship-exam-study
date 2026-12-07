import { isString } from "./decode.ts";

const invalidIdCharacters = /[\p{Cc}\p{Cs}]/u;
const objectPropertyNames = new Set(Object.getOwnPropertyNames(Object.prototype));
export const maxSignatureLength = 1024;

export function isProgressId(value: unknown): value is string {
  return isString(value) && value.length <= 256 && value.trim().length > 0 && !invalidIdCharacters.test(value);
}

export function isProgressRecordId(value: unknown): value is string {
  return isProgressId(value) && !objectPropertyNames.has(value) && !value.startsWith("@study/");
}

export function isProgressSignature(value: unknown): value is string {
  return isString(value) && value.length > 0 && value.length <= maxSignatureLength;
}
