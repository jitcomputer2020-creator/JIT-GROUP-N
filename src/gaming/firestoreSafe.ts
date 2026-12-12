// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Central Firestore Write Sanitizer & Safe Wrapper
 * - Recursively eliminates ALL nested arrays (Array inside Array) by converting
 *   nested arrays into indexed maps (`{ "0": ..., "1": ... }`) so Firestore NEVER throws
 *   `"Nested arrays are not supported"`.
 * - Strips all `undefined` object properties and converts non-finite numbers (`NaN`, `Infinity`) to `0`.
 * - Preserves Firestore FieldValue sentinels (`serverTimestamp()`, `deleteField()`, etc.).
 */

import {
  DocumentReference,
  SetOptions,
  Transaction,
  setDoc,
  updateDoc,
} from 'firebase/firestore';

function isFirestoreSentinel(val: unknown): boolean {
  if (!val || typeof val !== 'object' || Array.isArray(val) || val instanceof Date) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== null && proto !== Object.prototype) {
    return true;
  }
  return '_methodName' in (val as Record<string, unknown>);
}

export function hasNestedArrays(value: unknown, insideArray = false): boolean {
  if (Array.isArray(value)) {
    if (insideArray) return true;
    return value.some((item) => hasNestedArrays(item, true));
  }
  if (value && typeof value === 'object' && !isFirestoreSentinel(value) && !(value instanceof Date)) {
    return Object.values(value).some((v) => hasNestedArrays(v, false));
  }
  return false;
}

export function sanitizeForFirestore<T = any>(value: T, insideArray = false): T {
  if (value === undefined) {
    return (insideArray ? null : undefined) as T;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return (Number.isFinite(value) ? value : 0) as T;
  }
  if (value instanceof Date) {
    return value.toISOString() as unknown as T;
  }
  if (isFirestoreSentinel(value)) {
    return value;
  }

  if (Array.isArray(value)) {
    // Firestore forbids Array<Array<...>>. Convert nested arrays into indexed maps.
    if (insideArray) {
      const indexedMap: Record<string, any> = {};
      value.forEach((item, idx) => {
        const cleanItem = sanitizeForFirestore(item, false);
        indexedMap[String(idx)] = cleanItem === undefined ? null : cleanItem;
      });
      return indexedMap as unknown as T;
    }
    return value.map((item) => {
      const cleanItem = sanitizeForFirestore(item, true);
      return cleanItem === undefined ? null : cleanItem;
    }) as unknown as T;
  }

  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      const sanitized = sanitizeForFirestore(v, false);
      if (sanitized !== undefined) {
        out[k] = sanitized;
      }
    }
    return out as T;
  }

  return String(value) as unknown as T;
}

export async function safeSetDoc<T extends Record<string, any>>(
  ref: DocumentReference<any>,
  data: T,
  options?: SetOptions
): Promise<void> {
  const clean = sanitizeForFirestore(data, false);
  if (options) {
    await setDoc(ref, clean, options);
  } else {
    await setDoc(ref, clean);
  }
}

export async function safeUpdateDoc(
  ref: DocumentReference<any>,
  data: Record<string, any>
): Promise<void> {
  const clean = sanitizeForFirestore(data, false);
  await updateDoc(ref, clean);
}

export function safeTxSet<T extends Record<string, any>>(
  tx: Transaction,
  ref: DocumentReference<any>,
  data: T,
  options?: SetOptions
): void {
  const clean = sanitizeForFirestore(data, false);
  if (options) {
    tx.set(ref, clean, options);
  } else {
    tx.set(ref, clean);
  }
}

export function safeTxUpdate(
  tx: Transaction,
  ref: DocumentReference<any>,
  data: Record<string, any>
): void {
  const clean = sanitizeForFirestore(data, false);
  tx.update(ref, clean);
}
