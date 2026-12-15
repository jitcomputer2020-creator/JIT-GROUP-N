/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Public Privacy Policy, Terms & Community Guidelines Page (/privacy-policy)
 * and In-App Modal for Google Play Store Compliance
 */

import React, { useEffect } from 'react';
import {
  ShieldCheck,
  ArrowLeft,
  X,
  Phone,
  Mail,
  Mic,
  Coins,
  Trash2,
  Flag,
  Building2,
} from 'lucide-react';
import { APP_CONFIG } from '../../constants/branding';

interface PrivacyPolicyContentProps {
  compact?: boolean;
}

const PrivacyPolicyContent: React.FC<PrivacyPolicyContentProps> = ({ compact = false }) => (
  <div className={`space-y-5 text-slate-700 dark:text-slate-300 ${compact ? 'text-xs' : 'text-sm'} leading-relaxed`}>
    {/* Operator Disclosure */}
    <section className="p-4 rounded-2xl bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/80 dark:border-blue-900/60 space-y-2">
      <div className="flex items-center gap-2 font-bold text-slate-900 dark:text-white">
        <Building2 className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
        <span>App Operator & Official Contact</span>
      </div>
      <p>
        <strong>JIT GROUP</strong> is operated by{' '}
        <strong>Jharna Institute of Technology / JIT Computer Training Institute</strong>, Barasat, Kolkata, India.
      </p>
      <div className="flex flex-wrap gap-3 pt-1 text-xs font-semibold">
        <a
          href="mailto:jitcomputer2020@gmail.com"
          className="inline-flex items-center gap-1.5 text-blue-600 dark:text-blue-400 hover:underline"
        >
          <Mail className="w-3.5 h-3.5" /> jitcomputer2020@gmail.com
        </a>
        <a
          href="tel:+918961260151"
          className="inline-flex items-center gap-1.5 text-blue-600 dark:text-blue-400 hover:underline"
        >
          <Phone className="w-3.5 h-3.5" /> +91 8961260151
        </a>
      </div>
    </section>

    {/* 1. Data Collected */}
    <section className="space-y-2">
      <h3 className="font-bold text-slate-900 dark:text-white text-sm">
        1. Information We Collect & How It Is Used
      </h3>
      <ul className="list-disc pl-5 space-y-1.5">
        <li>
          <strong>Account & Identity:</strong> Your 10-digit normalized mobile phone number (used solely as your login key), display name, campus location (optional), and profile/cover photos.
        </li>
        <li>
          <strong>User-Generated Content (UGC):</strong> Social feed posts, short video Reels, comments, direct/group chat messages, and multiplayer game room chat messages that you choose to publish.
        </li>
        <li>
          <strong>Gaming & Leaderboards:</strong> Multiplayer match scores, win/loss history, and in-app activity streaks stored securely in Firebase Firestore (<code className="text-[11px]">jit-homepage</code>).
        </li>
      </ul>
      <p>
        We do <strong>not</strong> sell your phone number, profile photos, or chat history to third-party advertisers or data brokers.
      </p>
    </section>

    {/* 2. Device Permissions */}
    <section className="space-y-2">
      <h3 className="font-bold text-slate-900 dark:text-white text-sm flex items-center gap-2">
        <Mic className="w-4 h-4 text-emerald-500 shrink-0" />
        <span>2. Device Permissions (Microphone, Camera & Media)</span>
      </h3>
      <p>
        <strong>Microphone access</strong> is requested strictly when you turn on live voice chat during multiplayer games or initiate a voice/video call, and can be muted or revoked at any time with a single tap or from your device settings. Photo/video file selection is used only when you choose to upload a profile picture, post, or Reel.
      </p>
    </section>

    {/* 3. Virtual Rewards Policy */}
    <section className="space-y-2">
      <h3 className="font-bold text-slate-900 dark:text-white text-sm flex items-center gap-2">
        <Coins className="w-4 h-4 text-amber-500 shrink-0" />
        <span>3. Virtual Reward Points (No Real-Money Gambling)</span>
      </h3>
      <p>
        All reward points (<strong>Pts</strong>) earned in JIT GROUP games, daily check-ins, and campus events are <strong>100% free in-app virtual engagement points</strong>. JIT GROUP involves <strong>zero real-money gambling, zero cash deposits, and zero real-currency wagering</strong>. Points have no monetary value and cannot be exchanged for cash.
      </p>
    </section>

    {/* 4. Community Guidelines & UGC Safety */}
    <section className="space-y-2">
      <h3 className="font-bold text-slate-900 dark:text-white text-sm flex items-center gap-2">
        <Flag className="w-4 h-4 text-purple-500 shrink-0" />
        <span>4. Community Guidelines, Reporting & Blocking</span>
      </h3>
      <p>
        Users must not publish spam, harassment, hate speech, threats, or inappropriate/illegal media. Every Feed post, Reel, and direct Chat includes a{' '}
        <strong>•••</strong> moderation menu allowing you to{' '}
        <strong>Report Post / User</strong> directly to our safety review queue and{' '}
        <strong>Block User</strong> to immediately hide that user&apos;s posts, Reels, and messages.
      </p>
    </section>

    {/* 5. Account & Data Deletion */}
    <section className="space-y-2 p-4 rounded-2xl bg-red-50/70 dark:bg-red-950/30 border border-red-200/80 dark:border-red-900/60">
      <h3 className="font-bold text-red-700 dark:text-red-400 text-sm flex items-center gap-2">
        <Trash2 className="w-4 h-4 shrink-0" />
        <span>5. Permanent Account & Data Deletion</span>
      </h3>
      <p>
        You may permanently delete your account and cloud profile data anytime directly inside the app via{' '}
        <strong>Settings &amp; Privacy → Delete My Account &amp; Data Permanently</strong> (with 2-step{' '}
        <code className="text-[11px]">DELETE</code> confirmation). Accounts inactive for 180 consecutive days are also purged automatically. You can also request manual deletion by emailing{' '}
        <a href="mailto:jitcomputer2020@gmail.com" className="font-semibold underline">
          jitcomputer2020@gmail.com
        </a>{' '}
        or calling <strong>8961260151</strong>.
      </p>
    </section>
  </div>
);

interface PrivacyPolicyPageProps {
  onBack?: () => void;
}

export const PrivacyPolicyPage: React.FC<PrivacyPolicyPageProps> = ({ onBack }) => {
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 py-6 px-4 sm:px-6">
      <div className="max-w-3xl mx-auto space-y-5">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              if (onBack) {
                onBack();
              } else {
                window.location.href = '/';
              }
            }}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 shadow-sm transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to JIT GROUP</span>
          </button>
          <span className="text-[11px] font-semibold text-slate-500">
            Last Updated: December 2026
          </span>
        </div>

        <article className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-8 shadow-sm space-y-6">
          <header className="flex items-center gap-3.5 pb-5 border-b border-slate-100 dark:border-slate-800">
            <img
              src={APP_CONFIG.logoUrl}
              alt="JIT GROUP"
              className="w-12 h-12 rounded-2xl object-contain bg-white p-1 border border-slate-200 shadow-sm shrink-0"
            />
            <div>
              <div className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Google Play Compliance &amp; User Safety</span>
              </div>
              <h1 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white tracking-tight">
                JIT GROUP Privacy Policy &amp; Terms
              </h1>
            </div>
          </header>

          <PrivacyPolicyContent />
        </article>
      </div>
    </div>
  );
};

interface PrivacyPolicyModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const PrivacyPolicyModal: React.FC<PrivacyPolicyModalProps> = ({ isOpen, onClose }) => {
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 animate-in fade-in"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[88dvh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-2xl overflow-hidden"
      >
        <div className="shrink-0 flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white">
                Privacy Policy &amp; Community Guidelines
              </h3>
              <p className="text-[11px] text-slate-500">
                JIT GROUP · Jharna Institute of Technology (Barasat, Kolkata)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-xl text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close Privacy Policy"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          <PrivacyPolicyContent compact />
        </div>

        <div className="shrink-0 px-5 py-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 bg-slate-50 dark:bg-slate-950/60">
          <a
            href="/privacy-policy"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
          >
            Open Public URL (/privacy-policy)
          </a>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 text-white text-xs font-bold hover:bg-slate-800 dark:hover:bg-slate-700"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
