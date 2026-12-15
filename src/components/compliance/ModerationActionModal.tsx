/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Isolated Report & Block Modal for Feed Posts, Reels, and Direct Chats
 */

import React, { useState } from 'react';
import { Flag, Ban, X, CheckCircle2, AlertCircle } from 'lucide-react';
import {
  REPORT_REASONS,
  ReportReason,
  ModerationTargetType,
  submitModerationReport,
  blockUserForCurrentUser,
} from '../../services/moderationService';

export interface ModerationTarget {
  targetType: ModerationTargetType;
  targetId: string;
  reportedUserId: string;
  reportedUserName: string;
  initialMode: 'report' | 'block';
}

interface ModerationActionModalProps {
  target: ModerationTarget | null;
  currentUserId: string;
  currentUserName: string;
  onClose: () => void;
  onUserBlocked?: (blockedUserId: string) => void;
}

export const ModerationActionModal: React.FC<ModerationActionModalProps> = ({
  target,
  currentUserId,
  currentUserName,
  onClose,
  onUserBlocked,
}) => {
  const [reason, setReason] = useState<ReportReason>('Spam');
  const [details, setDetails] = useState('');
  const [alsoBlock, setAlsoBlock] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [doneMessage, setDoneMessage] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  if (!target) return null;

  const handleSubmitReport = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg('');
    const res = await submitModerationReport({
      reporterId: currentUserId || 'guest_reporter',
      reporterName: currentUserName || 'JIT Member',
      targetType: target.targetType,
      targetId: target.targetId,
      reportedUserId: target.reportedUserId,
      reportedUserName: target.reportedUserName,
      reason,
      details,
    });

    if (alsoBlock && currentUserId && target.reportedUserId) {
      await blockUserForCurrentUser(currentUserId, target.reportedUserId);
      onUserBlocked?.(target.reportedUserId);
    }

    setSubmitting(false);
    if (res.success) {
      setDoneMessage(
        alsoBlock
          ? `Report submitted and ${target.reportedUserName} has been blocked.`
          : 'Report submitted to JIT Safety Team. Thank you for helping keep the community safe.'
      );
      setTimeout(() => {
        setDoneMessage('');
        setDetails('');
        setAlsoBlock(false);
        onClose();
      }, 1500);
    } else {
      setErrorMsg(res.error || 'Could not submit report.');
    }
  };

  const handleConfirmBlock = async () => {
    if (!currentUserId || !target.reportedUserId) return;
    setSubmitting(true);
    await blockUserForCurrentUser(currentUserId, target.reportedUserId);
    setSubmitting(false);
    onUserBlocked?.(target.reportedUserId);
    setDoneMessage(`${target.reportedUserName} blocked. Their posts, reels, and messages are now hidden.`);
    setTimeout(() => {
      setDoneMessage('');
      onClose();
    }, 1200);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 animate-in fade-in"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 shadow-2xl space-y-4"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div
              className={`p-2 rounded-xl ${
                target.initialMode === 'block'
                  ? 'bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400'
                  : 'bg-amber-100 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400'
              }`}
            >
              {target.initialMode === 'block' ? (
                <Ban className="w-4 h-4" />
              ) : (
                <Flag className="w-4 h-4" />
              )}
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                {target.initialMode === 'block'
                  ? `Block ${target.reportedUserName}?`
                  : `Report ${target.targetType === 'chat' ? 'User' : target.targetType}`}
              </h3>
              <p className="text-[11px] text-slate-500 truncate max-w-[210px]">
                Account: {target.reportedUserName}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {doneMessage ? (
          <div className="p-3.5 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-700 dark:text-emerald-300 flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{doneMessage}</span>
          </div>
        ) : target.initialMode === 'block' ? (
          <div className="space-y-4">
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Blocking <strong>{target.reportedUserName}</strong> will immediately hide all of their posts, Reels, and direct messages from your view.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-xl text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmBlock}
                disabled={submitting}
                className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold"
              >
                {submitting ? 'Blocking...' : 'Block User'}
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmitReport} className="space-y-3">
            <div className="space-y-1.5">
              <label className="block text-[11px] font-bold text-slate-700 dark:text-slate-300">
                Select Reason
              </label>
              <div className="space-y-1.5">
                {REPORT_REASONS.map((item) => (
                  <label
                    key={item}
                    className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-xs cursor-pointer transition-colors ${
                      reason === item
                        ? 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-500 text-slate-900 dark:text-white font-semibold'
                        : 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <input
                      type="radio"
                      name="reportReason"
                      checked={reason === item}
                      onChange={() => setReason(item)}
                      className="text-amber-600 focus:ring-amber-500"
                    />
                    <span>{item}</span>
                  </label>
                ))}
              </div>
            </div>

            <textarea
              rows={2}
              maxLength={400}
              placeholder="Optional details for review..."
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              className="w-full p-2.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-amber-500 text-slate-900 dark:text-white resize-none"
            />

            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={alsoBlock}
                onChange={(e) => setAlsoBlock(e.target.checked)}
                className="rounded text-red-600 focus:ring-red-500"
              />
              <span>Also block {target.reportedUserName}</span>
            </label>

            {errorMsg && (
              <p className="text-xs text-red-600 dark:text-red-400 flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>{errorMsg}</span>
              </p>
            )}

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-xl text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="flex-1 py-2.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold"
              >
                {submitting ? 'Submitting...' : 'Submit Report'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
