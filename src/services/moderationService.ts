/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Isolated UGC Moderation & User Blocking Service for Google Play Store Compliance
 * - Submits reports directly to Firestore `moderation_reports` via `safeSetDoc`
 * - Persists `blockedUserIds` on both `jitgroup_profiles/{uid}` (merged safely) and
 *   local storage (`jit_blocked_users_{uid}`), syncing instantaneously across tabs/views.
 */

import { useEffect, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { safeSetDoc } from '../gaming/firestoreSafe';

export const REPORT_REASONS = [
  'Spam',
  'Harassment',
  'Inappropriate Content',
] as const;

export type ReportReason = (typeof REPORT_REASONS)[number];
export type ModerationTargetType = 'post' | 'reel' | 'chat' | 'user';

export interface ModerationReportPayload {
  reporterId: string;
  reporterName: string;
  targetType: ModerationTargetType;
  targetId: string;
  reportedUserId: string;
  reportedUserName?: string;
  reason: ReportReason;
  details?: string;
}

const BLOCKED_EVENT = 'jit-blocked-users-updated';

function getBlockedStorageKey(userId: string): string {
  return `jit_blocked_users_${userId}`;
}

export function readLocalBlockedUsers(userId?: string | null): string[] {
  if (!userId || typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(getBlockedStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? Array.from(new Set(parsed.filter((x) => typeof x === 'string' && x.trim().length > 0)))
      : [];
  } catch {
    return [];
  }
}

function writeLocalBlockedUsers(userId: string, blockedIds: string[]): void {
  if (!userId || typeof window === 'undefined') return;
  const clean = Array.from(new Set(blockedIds.filter((x) => typeof x === 'string' && x.trim().length > 0)));
  try {
    localStorage.setItem(getBlockedStorageKey(userId), JSON.stringify(clean));
  } catch {
    // Non-fatal storage error
  }
  window.dispatchEvent(
    new CustomEvent(BLOCKED_EVENT, { detail: { userId, blockedIds: clean } })
  );
}

export function clearLocalModerationForUser(userId?: string | null): void {
  if (!userId || typeof window === 'undefined') return;
  try {
    localStorage.removeItem(getBlockedStorageKey(userId));
  } catch {
    // Non-fatal
  }
  window.dispatchEvent(
    new CustomEvent(BLOCKED_EVENT, { detail: { userId, blockedIds: [] } })
  );
}

export async function submitModerationReport(
  payload: ModerationReportPayload
): Promise<{ success: boolean; reportId: string; error?: string }> {
  const cleanReporterId = (payload.reporterId || 'anonymous').replace(/[^a-zA-Z0-9_\-.@:]/g, '_');
  const cleanTargetId = (payload.targetId || 'unknown').replace(/[^a-zA-Z0-9_\-.@:]/g, '_');
  const reportId = `rep_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  try {
    await safeSetDoc(doc(db, 'moderation_reports', reportId), {
      id: reportId,
      reporterId: cleanReporterId.slice(0, 80),
      reporterName: (payload.reporterName || 'JIT Member').slice(0, 120),
      targetType: payload.targetType,
      targetId: cleanTargetId.slice(0, 140),
      reportedUserId: (payload.reportedUserId || 'unknown').slice(0, 80),
      reportedUserName: (payload.reportedUserName || 'JIT Member').slice(0, 120),
      reason: payload.reason,
      details: (payload.details || '').trim().slice(0, 500),
      status: 'open',
      createdAtMs: Date.now(),
    });
    return { success: true, reportId };
  } catch (err: any) {
    return {
      success: false,
      reportId,
      error: err?.message || 'Unable to submit report right now.',
    };
  }
}

export async function blockUserForCurrentUser(
  currentUserId: string,
  targetUserId: string
): Promise<string[]> {
  if (!currentUserId || !targetUserId || currentUserId === targetUserId) {
    return readLocalBlockedUsers(currentUserId);
  }
  const next = Array.from(new Set([...readLocalBlockedUsers(currentUserId), targetUserId]));
  writeLocalBlockedUsers(currentUserId, next);

  try {
    await safeSetDoc(
      doc(db, 'jitgroup_profiles', currentUserId),
      { blockedUserIds: next },
      { merge: true }
    );
  } catch {
    // Local block list remains active even if offline
  }
  return next;
}

export async function unblockUserForCurrentUser(
  currentUserId: string,
  targetUserId: string
): Promise<string[]> {
  if (!currentUserId || !targetUserId) {
    return readLocalBlockedUsers(currentUserId);
  }
  const next = readLocalBlockedUsers(currentUserId).filter((id) => id !== targetUserId);
  writeLocalBlockedUsers(currentUserId, next);

  try {
    await safeSetDoc(
      doc(db, 'jitgroup_profiles', currentUserId),
      { blockedUserIds: next },
      { merge: true }
    );
  } catch {
    // Local unblock remains active
  }
  return next;
}

export function useBlockedUsers(currentUserId?: string | null): string[] {
  const [blockedIds, setBlockedIds] = useState<string[]>(() =>
    readLocalBlockedUsers(currentUserId)
  );

  useEffect(() => {
    if (!currentUserId) {
      setBlockedIds([]);
      return;
    }

    setBlockedIds(readLocalBlockedUsers(currentUserId));

    const onUpdated = (evt: Event) => {
      const custom = evt as CustomEvent<{ userId: string; blockedIds: string[] }>;
      if (custom.detail?.userId === currentUserId) {
        setBlockedIds(custom.detail.blockedIds);
      }
    };
    window.addEventListener(BLOCKED_EVENT, onUpdated);

    const unsub = onSnapshot(
      doc(db, 'jitgroup_profiles', currentUserId),
      (snap) => {
        if (!snap.exists()) return;
        const remote = snap.data()?.blockedUserIds;
        if (Array.isArray(remote)) {
          const clean = Array.from(
            new Set(remote.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0))
          );
          const local = readLocalBlockedUsers(currentUserId);
          const merged = Array.from(new Set([...local, ...clean]));
          if (merged.length !== local.length) {
            writeLocalBlockedUsers(currentUserId, merged);
          } else {
            setBlockedIds(clean.length > 0 ? clean : local);
          }
        }
      },
      () => {
        // Non-fatal offline fallback
      }
    );

    return () => {
      window.removeEventListener(BLOCKED_EVENT, onUpdated);
      unsub();
    };
  }, [currentUserId]);

  return blockedIds;
}
