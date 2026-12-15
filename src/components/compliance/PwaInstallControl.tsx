/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * In-App PWA Install & Smart Direct APK Download Control
 * - Captures `beforeinstallprompt` globally on load
 * - Checks `/jit-group.apk` via HEAD (ignoring SPA text/html rewrites)
 * - Triggers direct APK download + install guide when available, or seamlessly
 *   triggers native PWA install / friendly "Install JIT GROUP on Your Phone" modal
 */

import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Download,
  Smartphone,
  X,
  CheckCircle2,
  Share,
  MoreVertical,
  Sparkles,
} from 'lucide-react';
import { APP_CONFIG } from '../../constants/branding';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

let sharedDeferredPrompt: BeforeInstallPromptEvent | null = null;
let sharedIsInstalled = false;
const promptSubscribers = new Set<() => void>();

function notifyPromptSubscribers() {
  promptSubscribers.forEach((fn) => fn());
}

if (typeof window !== 'undefined') {
  sharedIsInstalled =
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;

  window.addEventListener('beforeinstallprompt', (e: Event) => {
    e.preventDefault();
    sharedDeferredPrompt = e as BeforeInstallPromptEvent;
    notifyPromptSubscribers();
  });

  window.addEventListener('appinstalled', () => {
    sharedIsInstalled = true;
    sharedDeferredPrompt = null;
    notifyPromptSubscribers();
  });
}

export function usePWAInstall() {
  const [, setTick] = useState(0);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    const ua = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(ua));
    const sub = () => setTick((t) => t + 1);
    promptSubscribers.add(sub);
    return () => {
      promptSubscribers.delete(sub);
    };
  }, []);

  const install = async () => {
    if (!sharedDeferredPrompt) return false;
    await sharedDeferredPrompt.prompt();
    const { outcome } = await sharedDeferredPrompt.userChoice;
    if (outcome === 'accepted') {
      sharedIsInstalled = true;
      sharedDeferredPrompt = null;
      notifyPromptSubscribers();
      return true;
    }
    return false;
  };

  return {
    isInstallable: Boolean(sharedDeferredPrompt),
    isInstalled: sharedIsInstalled,
    isIOS,
    install,
  };
}

export const PwaInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 text-xs font-semibold">
        <Smartphone className="w-3.5 h-3.5" /> App Installed
      </span>
    );
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={install}
        className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[44px] rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-sm transition-colors"
      >
        <Download className="w-3.5 h-3.5" />
        <span>Install JIT GROUP App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[44px] rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold transition-colors"
        >
          <Smartphone className="w-3.5 h-3.5" />
          <span>Install on iOS</span>
        </button>

        {showIOSGuide && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
            onClick={() => setShowIOSGuide(false)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 shadow-2xl space-y-3"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Install JIT GROUP on iOS
                </h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                1. Tap the <strong>Share</strong> icon in Safari&apos;s toolbar.
                <br />
                2. Scroll down and select <strong>Add to Home Screen</strong>.
              </p>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="w-full py-2.5 rounded-xl bg-slate-900 dark:bg-slate-800 text-white text-xs font-bold"
              >
                Got It
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};

async function checkRealApkExists(): Promise<boolean> {
  try {
    const res = await fetch('/jit-group.apk', { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) return false;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    // Ignore Vite/Vercel SPA rewrites that serve index.html with 200 OK
    if (ct.includes('text/html') || ct.includes('application/xhtml')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const DownloadAppApkButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [checking, setChecking] = useState(false);
  const [modalMode, setModalMode] = useState<'apk_downloading' | 'install_phone' | null>(null);

  useEffect(() => {
    if (!modalMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setModalMode(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modalMode]);

  const handleDownloadOrInstall = async () => {
    if (checking) return;
    setChecking(true);

    try {
      const apkReady = isIOS ? false : await checkRealApkExists();
      if (apkReady) {
        const link = document.createElement('a');
        link.href = '/jit-group.apk';
        link.download = 'jit-group.apk';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setModalMode('apk_downloading');
        return;
      }

      if (isInstallable) {
        const accepted = await install();
        if (accepted) return;
      }

      setModalMode('install_phone');
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleDownloadOrInstall}
        disabled={checking}
        title="Download JIT GROUP App (APK) or Install on Phone"
        className="inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-3 min-h-[32px] sm:min-h-[36px] py-1 sm:py-1.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 active:scale-[0.98] text-white text-[11px] sm:text-xs font-bold shadow-sm shadow-emerald-600/20 transition-all shrink-0 whitespace-nowrap disabled:opacity-60"
      >
        <Download className={`w-3.5 h-3.5 shrink-0 ${checking ? 'animate-bounce' : ''}`} />
        <span className="hidden md:inline">Download App (APK)</span>
        <span className="hidden sm:inline md:hidden">Get App (APK)</span>
        <span className="sm:hidden">APK</span>
      </button>

      {modalMode &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 animate-in fade-in"
            onClick={() => setModalMode(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 shadow-2xl space-y-4"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <img
                    src={APP_CONFIG.logoUrl}
                    alt="JIT GROUP"
                    className="w-10 h-10 rounded-xl object-contain bg-white p-1 border border-slate-200 shadow-sm shrink-0"
                  />
                  <div>
                    <h3 className="text-sm font-black text-slate-900 dark:text-white">
                      {modalMode === 'apk_downloading'
                        ? 'Downloading JIT GROUP APK'
                        : 'Install JIT GROUP on Your Phone'}
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Full-screen App · Fast &amp; Ad-Free
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setModalMode(null)}
                  className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  aria-label="Close install dialog"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {modalMode === 'apk_downloading' ? (
                <div className="space-y-3">
                  <div className="p-3.5 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 flex items-start gap-2.5 leading-relaxed">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    <span>
                      Downloading JIT GROUP APK... Open the downloaded file and allow &apos;Install from this source&apos; if prompted.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setModalMode(null)}
                    className="w-full py-2.5 rounded-xl bg-slate-900 dark:bg-slate-800 text-white text-xs font-bold"
                  >
                    Got It
                  </button>
                </div>
              ) : (
                <div className="space-y-3.5">
                  {isInstalled ? (
                    <div className="p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2 font-semibold">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span>JIT GROUP is already installed on your device!</span>
                    </div>
                  ) : (
                    <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                      Add <strong>JIT GROUP</strong> to your home screen for instant 1-tap full-screen launch, voice calls, Reels, and 6 multiplayer games:
                    </p>
                  )}

                  {isInstallable && !isInstalled && (
                    <button
                      type="button"
                      onClick={async () => {
                        const ok = await install();
                        if (ok) setModalMode(null);
                      }}
                      className="w-full py-3 rounded-2xl bg-gradient-to-r from-emerald-600 to-blue-600 hover:from-emerald-700 hover:to-blue-700 text-white text-xs font-bold shadow-md flex items-center justify-center gap-2 transition-all"
                    >
                      <Sparkles className="w-4 h-4" />
                      <span>Add to Home Screen / Install App</span>
                    </button>
                  )}

                  <div className="space-y-2 text-xs">
                    <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80 space-y-1">
                      <p className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                        <Smartphone className="w-3.5 h-3.5 text-emerald-600" />
                        <span>Android (Chrome)</span>
                      </p>
                      <p className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center gap-1 flex-wrap">
                        Tap <MoreVertical className="w-3.5 h-3.5 inline text-slate-500" /> menu in top-right →{' '}
                        <strong>Install app</strong> or <strong>Add to Home screen</strong>.
                      </p>
                    </div>

                    <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80 space-y-1">
                      <p className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                        <Share className="w-3.5 h-3.5 text-blue-600" />
                        <span>iPhone / iPad (Safari)</span>
                      </p>
                      <p className="text-[11px] text-slate-600 dark:text-slate-300">
                        Tap <strong>Share</strong> in Safari&apos;s toolbar → scroll down and tap{' '}
                        <strong>Add to Home Screen</strong>.
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setModalMode(null)}
                    className="w-full py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold transition-colors"
                  >
                    Close
                  </button>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
