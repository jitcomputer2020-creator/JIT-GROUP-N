// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocial } from '../context/SocialContext';
import { NavTab } from '../types';
import { APP_CONFIG } from '../constants/branding';
import { AddReelModal } from '../components/modals/AddReelModal';
import { ResilientVideo } from '../components/common/ResilientVideo';
import { isVideoContentExpired } from '../lib/firebase';
import { extractYouTubeVideoId } from '../lib/mediaValidation';
import { moderatePublicContent } from '../services/aiClient';
import {
  Heart,
  MessageCircle,
  Share2,
  Volume2,
  VolumeX,
  Play,
  Pause,
  ChevronUp,
  ChevronDown,
  Plus,
  Music,
  Check,
  X,
  Video,
  ShieldAlert,
  Loader2,
  MoreHorizontal,
  Flag,
  Ban,
} from 'lucide-react';
import { useBlockedUsers } from '../services/moderationService';
import { ModerationActionModal, ModerationTarget } from '../components/compliance/ModerationActionModal';

interface ReelsViewProps {
  onNavigate: (tab: NavTab) => void;
}

export const ReelsView: React.FC<ReelsViewProps> = ({ onNavigate }) => {
  const { currentUser } = useAuth();
  const {
    reels,
    toggleLikeReel,
    addReelComment,
    setViewingUserId,
    isFriend,
    sendFriendRequest,
  } = useSocial();

  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [isMuted, setIsMuted] = useState(true);
  const [showComments, setShowComments] = useState(false);
  const [commentInput, setCommentInput] = useState('');
  const [isCheckingComment, setIsCheckingComment] = useState(false);
  const [commentModerationError, setCommentModerationError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [isAddReelOpen, setIsAddReelOpen] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [showReelMenu, setShowReelMenu] = useState(false);
  const [moderationTarget, setModerationTarget] = useState<ModerationTarget | null>(null);
  const blockedUserIds = useBlockedUsers(currentUser?.id);

  const videoRef = useRef<HTMLVideoElement>(null);
  const touchStartYRef = useRef<number | null>(null);

  const activeReels = reels.filter(
    (r) => !isVideoContentExpired(r) && !blockedUserIds.includes(r.creatorId)
  );
  const safeIndex = Math.min(currentIndex, Math.max(0, activeReels.length - 1));
  const currentReel = activeReels[safeIndex] || activeReels[0];

  const handleNextReel = () => {
    setCurrentTime(0);
    setDuration(0);
    if (currentIndex < activeReels.length - 1) {
      setCurrentIndex(currentIndex + 1);
    } else {
      setCurrentIndex(0); // loop
    }
  };

  const handlePrevReel = () => {
    if (currentIndex > 0) {
      setCurrentTime(0);
      setDuration(0);
      setCurrentIndex(currentIndex - 1);
    }
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartYRef.current = e.touches[0]?.clientY ?? null;
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartYRef.current === null) return;
    const endY = e.changedTouches[0]?.clientY ?? touchStartYRef.current;
    const deltaY = touchStartYRef.current - endY;
    touchStartYRef.current = null;
    if (Math.abs(deltaY) > 48) {
      if (deltaY > 0) handleNextReel();
      else handlePrevReel();
    }
  };

  const togglePlay = () => {
    const el = videoRef.current;
    if (!el) return;
    if (!el.paused) {
      el.pause();
      setIsPlaying(false);
    } else {
      el.play().catch(() => {});
      setIsPlaying(true);
    }
  };

  const handleSeekReel = (e: React.ChangeEvent<HTMLInputElement>) => {
    e.stopPropagation();
    const el = videoRef.current;
    if (!el) return;
    const next = Number(e.target.value);
    if (Number.isFinite(next)) {
      el.currentTime = next;
      setCurrentTime(next);
    }
  };

  const toggleMute = () => {
    if (videoRef.current) {
      videoRef.current.muted = !isMuted;
      setIsMuted(!isMuted);
    }
  };

  const handleShare = () => {
    if (!currentReel) return;
    setCopied(true);
    navigator.clipboard.writeText(`${window.location.origin}/#reel-${currentReel.id}`);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleAddComment = async () => {
    const clean = commentInput.trim();
    if (!clean || !currentReel || isCheckingComment) return;
    setCommentModerationError(null);
    setIsCheckingComment(true);
    try {
      const verdict = await moderatePublicContent(clean, 'comment');
      if (!verdict.allowed || verdict.severity === 'block') {
        setCommentModerationError(
          verdict.reason || 'Comment blocked by JIT Content Guard due to abusive language or spam.'
        );
        return;
      }
      addReelComment(currentReel.id, clean);
      setCommentInput('');
    } finally {
      setIsCheckingComment(false);
    }
  };

  const handleCreatorClick = (creatorId: string) => {
    setViewingUserId(creatorId);
    onNavigate('profile');
  };

  if (!currentReel) {
    return (
      <div className="flex flex-col justify-center items-center h-[calc(100vh-140px)] min-h-[500px] text-center p-6">
        <Video className="w-12 h-12 text-slate-400 mb-2" />
        <p className="text-sm font-bold text-slate-700 dark:text-slate-300">No reels found</p>
        <button
          onClick={() => setIsAddReelOpen(true)}
          className="mt-3 px-4 py-2 bg-purple-600 text-white rounded-xl text-xs font-bold"
        >
          Upload First Reel
        </button>
        <AddReelModal isOpen={isAddReelOpen} onClose={() => setIsAddReelOpen(false)} />
      </div>
    );
  }

  const commentsList = currentReel.comments || [];
  const isYouTubeReel = Boolean(extractYouTubeVideoId(currentReel.videoUrl || currentReel.mediaUrl));

  return (
    <div className="flex justify-center items-center h-[calc(100dvh-132px)] sm:h-[calc(100vh-140px)] min-h-[440px] px-1 sm:px-0">
      <div
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        className="relative w-full max-w-[min(380px,100%)] h-full max-h-[680px] rounded-3xl overflow-hidden bg-black shadow-2xl border border-slate-800 flex flex-col justify-between"
      >
        {/* Top Floating Bar */}
        <div className="absolute top-4 inset-x-3 sm:inset-x-4 z-20 flex items-center justify-between text-white drop-shadow-md">
          <div className="flex items-center gap-1.5 sm:gap-2">
            <span className="text-xs font-black uppercase tracking-wider bg-black/65 px-2.5 py-1 rounded-xl">
              JIT Reels
            </span>
            <span className="text-[11px] text-white/80">
              {safeIndex + 1}/{activeReels.length}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setIsAddReelOpen(true)}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-[11px] font-bold shadow-sm transition-all"
            >
              <Plus className="w-3.5 h-3.5 stroke-[3]" />
              <span>Create</span>
            </button>
            <button
              onClick={toggleMute}
              className="p-2 rounded-full bg-black/65 hover:bg-black/80 transition-colors"
            >
              {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
            {currentReel.creatorId !== currentUser?.id && (
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowReelMenu((prev) => !prev);
                  }}
                  className="p-2 rounded-full bg-black/65 hover:bg-black/80 transition-colors"
                  aria-label="Reel options"
                >
                  <MoreHorizontal className="w-4 h-4" />
                </button>
                {showReelMenu && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="absolute right-0 top-10 z-30 w-44 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xl py-1.5 text-xs text-slate-800 dark:text-slate-200 drop-shadow-none"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setShowReelMenu(false);
                        setModerationTarget({
                          targetType: 'reel',
                          targetId: currentReel.id,
                          reportedUserId: currentReel.creatorId,
                          reportedUserName: currentReel.creatorName,
                          initialMode: 'report',
                        });
                      }}
                      className="w-full px-3 py-2 text-left flex items-center gap-2 hover:bg-amber-50 dark:hover:bg-amber-950/40 text-amber-600 dark:text-amber-400"
                    >
                      <Flag className="w-3.5 h-3.5" />
                      <span>Report Post / User</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowReelMenu(false);
                        setModerationTarget({
                          targetType: 'reel',
                          targetId: currentReel.id,
                          reportedUserId: currentReel.creatorId,
                          reportedUserName: currentReel.creatorName,
                          initialMode: 'block',
                        });
                      }}
                      className="w-full px-3 py-2 text-left flex items-center gap-2 hover:bg-red-50 dark:hover:bg-red-950/40 text-red-600 dark:text-red-400"
                    >
                      <Ban className="w-3.5 h-3.5" />
                      <span>Block User</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Video Element */}
        <div
          className="relative w-full h-full cursor-pointer flex items-center justify-center bg-slate-950"
          onClick={togglePlay}
        >
          <ResilientVideo
            key={currentReel.id}
            videoRef={videoRef}
            src={currentReel.videoUrl || currentReel.mediaUrl}
            poster={currentReel.thumbnailUrl}
            controls={false}
            autoPlay
            loop
            muted={isMuted}
            playsInline
            onLoadedData={() => {
              const el = videoRef.current;
              if (el) {
                setDuration(el.duration || 0);
                setIsPlaying(!el.paused);
              } else {
                setIsPlaying(true);
              }
            }}
            className="w-full h-full object-contain sm:object-cover"
          />

          {/* Track playback progress seamlessly */}
          {!isYouTubeReel && (
            <ReelProgressSync
              videoRef={videoRef}
              reelId={currentReel.id}
              onTimeUpdate={(t, d, playing) => {
                setCurrentTime(t);
                if (d > 0) setDuration(d);
                setIsPlaying(playing);
              }}
            />
          )}

          {!isYouTubeReel && !isPlaying && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/40">
              <div className="w-16 h-16 rounded-full bg-black/65 border border-white/20 flex items-center justify-center">
                <Play className="w-8 h-8 text-white fill-white ml-1" />
              </div>
            </div>
          )}

          {/* Bottom Gradient Scrim */}
          <div className="absolute inset-x-0 bottom-0 h-52 bg-gradient-to-t from-black/90 via-black/45 to-transparent pointer-events-none" />
        </div>

        {/* Right Floating Action Rails */}
        <div className="absolute right-3 bottom-20 z-20 flex flex-col items-center gap-4 text-white">
          {/* Creator Avatar (Click to visit profile) */}
          <div
            className="relative cursor-pointer group"
            onClick={() => handleCreatorClick(currentReel.creatorId)}
            title="View creator profile"
          >
            <img
              src={currentReel.creatorAvatar || APP_CONFIG.logoUrl}
              alt={currentReel.creatorName}
              className="w-10 h-10 rounded-full object-cover border-2 border-white group-hover:scale-105 transition-transform"
            />
            {currentReel.creatorId !== currentUser?.id && !isFriend(currentReel.creatorId) && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  sendFriendRequest(currentReel.creatorId, {
                    fullName: currentReel.creatorName,
                    avatarUrl: currentReel.creatorAvatar,
                  });
                }}
                className="absolute -bottom-1 -right-1 p-0.5 bg-blue-600 rounded-full text-white"
                title="Connect"
              >
                <Plus className="w-3 h-3 stroke-[3]" />
              </button>
            )}
          </div>

          {/* Like */}
          <button
            onClick={() => toggleLikeReel(currentReel.id)}
            className="flex flex-col items-center gap-1 group"
          >
            <div className={`p-2.5 rounded-full bg-black/65 group-hover:scale-110 transition-transform ${currentReel.isLiked ? 'text-red-500' : 'text-white'}`}>
              <Heart className={`w-5 h-5 ${currentReel.isLiked ? 'fill-current' : ''}`} />
            </div>
            <span className="text-[10px] font-bold font-mono">{currentReel.likesCount}</span>
          </button>

          {/* Comments */}
          <button onClick={() => setShowComments(true)} className="flex flex-col items-center gap-1 group">
            <div className="p-2.5 rounded-full bg-black/65 group-hover:scale-110 transition-transform text-white">
              <MessageCircle className="w-5 h-5" />
            </div>
            <span className="text-[10px] font-bold font-mono">{commentsList.length > 0 ? commentsList.length : currentReel.commentsCount}</span>
          </button>

          {/* Share */}
          <button onClick={handleShare} className="flex flex-col items-center gap-1 group">
            <div className="p-2.5 rounded-full bg-black/65 group-hover:scale-110 transition-transform text-white">
              {copied ? <Check className="w-5 h-5 text-emerald-400" /> : <Share2 className="w-5 h-5" />}
            </div>
            <span className="text-[10px] font-bold font-mono">{copied ? 'Copied' : currentReel.sharesCount}</span>
          </button>

          {/* Compact Mobile Prev/Next Reel Controls */}
          <div className="flex sm:hidden flex-col gap-1.5 pt-1">
            <button
              type="button"
              onClick={handlePrevReel}
              disabled={currentIndex === 0}
              className="p-2 rounded-full bg-black/70 text-white disabled:opacity-30 active:scale-95"
              aria-label="Previous Reel"
            >
              <ChevronUp className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleNextReel}
              className="p-2 rounded-full bg-black/70 text-white active:scale-95"
              aria-label="Next Reel"
            >
              <ChevronDown className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Bottom Caption, Music & Custom Playback Controls */}
        <div className="absolute left-3.5 right-16 bottom-3 z-20 text-white pointer-events-auto space-y-2">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span
                onClick={() => handleCreatorClick(currentReel.creatorId)}
                className="text-xs font-bold cursor-pointer hover:underline"
              >
                {currentReel.creatorName}
              </span>
            </div>
            <p className="text-xs leading-snug line-clamp-2 text-white/90 mb-1.5">
              {currentReel.caption}
            </p>
            <div className="flex items-center gap-1.5 text-[10px] text-white/75">
              <Music className="w-3 h-3 text-emerald-400 shrink-0" />
              <span className="truncate">{currentReel.musicTitle}</span>
            </div>
          </div>

          {/* Custom Scrubber & Play/Pause Control Strip */}
          {!isYouTubeReel && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="flex items-center gap-2 bg-black/70 px-2.5 py-1.5 rounded-xl border border-white/10"
            >
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? 'Pause reel' : 'Play reel'}
                className="w-6 h-6 flex items-center justify-center rounded-md hover:bg-white/15 shrink-0"
              >
                {isPlaying ? <Pause className="w-3.5 h-3.5 fill-white" /> : <Play className="w-3.5 h-3.5 fill-white ml-0.5" />}
              </button>
              <input
                type="range"
                min={0}
                max={duration > 0 ? duration : 100}
                step={0.1}
                value={Math.min(currentTime, duration > 0 ? duration : 100)}
                onChange={handleSeekReel}
                aria-label="Seek reel playback"
                className="flex-1 h-1 rounded-full appearance-none cursor-pointer accent-purple-400"
                style={{
                  background: `linear-gradient(to right, #a855f7 ${
                    duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0
                  }%, rgba(255,255,255,0.25) ${
                    duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0
                  }%)`,
                }}
              />
              <span className="text-[10px] font-mono tabular-nums text-white/80 shrink-0">
                {Math.floor(currentTime / 60)}:{String(Math.floor(currentTime % 60)).padStart(2, '0')}
              </span>
            </div>
          )}
        </div>

        {/* Up / Down Navigation Controls */}
        <div className="hidden sm:flex absolute -right-14 top-1/2 -translate-y-1/2 flex-col gap-2 z-20">
          <button
            onClick={handlePrevReel}
            disabled={currentIndex === 0}
            className="p-3 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-md text-slate-700 dark:text-slate-200 disabled:opacity-40 hover:scale-105 transition-all"
            title="Previous Reel"
          >
            <ChevronUp className="w-5 h-5" />
          </button>
          <button
            onClick={handleNextReel}
            className="p-3 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-md text-slate-700 dark:text-slate-200 hover:scale-105 transition-all"
            title="Next Reel"
          >
            <ChevronDown className="w-5 h-5" />
          </button>
        </div>

        {/* Comments Drawer */}
        {showComments && (
          <div className="absolute inset-x-0 bottom-0 h-3/5 bg-slate-900 rounded-t-3xl z-30 p-4 flex flex-col text-white animate-in slide-in-from-bottom">
            <div className="flex items-center justify-between pb-2 border-b border-slate-800 mb-3">
              <span className="text-xs font-bold uppercase tracking-wider">
                Comments ({commentsList.length})
              </span>
              <button onClick={() => setShowComments(false)} className="p-1 text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-2.5 text-xs text-slate-300 pr-1 no-scrollbar">
              {commentsList.length === 0 ? (
                <p className="text-center text-slate-400 text-xs py-4">No comments yet. Be first to comment!</p>
              ) : (
                commentsList.map((c) => (
                  <div key={c.id} className="p-2 rounded-xl bg-slate-800/60">
                    <div className="flex items-center justify-between">
                      <p
                        onClick={() => handleCreatorClick(c.authorId)}
                        className="font-bold text-white text-[11px] cursor-pointer hover:underline"
                      >
                        {c.authorName}
                      </p>
                      <span className="text-[10px] text-slate-400">{c.createdAt}</span>
                    </div>
                    <p className="text-[11px] text-slate-300 mt-0.5">{c.content}</p>
                  </div>
                ))
              )}
            </div>

            {commentModerationError && (
              <div
                role="alert"
                aria-live="polite"
                className="mt-2 p-2 rounded-xl bg-red-950/80 border border-red-500/60 text-red-200 text-[11px] flex items-center gap-1.5"
              >
                <ShieldAlert className="w-3.5 h-3.5 text-red-400 shrink-0" />
                <span>{commentModerationError}</span>
              </div>
            )}

            <div className="mt-2 pt-2 border-t border-slate-800 flex gap-2">
              <input
                type="text"
                placeholder="Add a comment..."
                value={commentInput}
                onChange={(e) => {
                  setCommentInput(e.target.value);
                  if (commentModerationError) setCommentModerationError(null);
                }}
                onKeyDown={(e) => e.key === 'Enter' && handleAddComment()}
                className="flex-1 px-3 py-1.5 text-xs bg-slate-800 rounded-xl focus:outline-none focus:ring-1 focus:ring-blue-500 text-white placeholder:text-slate-500"
              />
              <button
                onClick={handleAddComment}
                disabled={!commentInput.trim() || isCheckingComment}
                className="px-3 py-1.5 bg-blue-600 disabled:opacity-40 rounded-xl text-xs font-semibold hover:bg-blue-700 inline-flex items-center gap-1"
              >
                {isCheckingComment ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Send'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Upload Reel Modal */}
      <AddReelModal
        isOpen={isAddReelOpen}
        onClose={() => setIsAddReelOpen(false)}
      />

      <ModerationActionModal
        target={moderationTarget}
        currentUserId={currentUser?.id || ''}
        currentUserName={currentUser?.fullName || 'JIT Member'}
        onClose={() => setModerationTarget(null)}
      />
    </div>
  );
};

interface ReelProgressSyncProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  reelId: string;
  onTimeUpdate: (time: number, duration: number, isPlaying: boolean) => void;
}

const ReelProgressSync: React.FC<ReelProgressSyncProps> = ({
  videoRef,
  reelId,
  onTimeUpdate,
}) => {
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    const sync = () => {
      onTimeUpdate(el.currentTime || 0, el.duration || 0, !el.paused && !el.ended);
    };
    el.addEventListener('timeupdate', sync);
    el.addEventListener('loadedmetadata', sync);
    el.addEventListener('play', sync);
    el.addEventListener('pause', sync);
    sync();
    return () => {
      el.removeEventListener('timeupdate', sync);
      el.removeEventListener('loadedmetadata', sync);
      el.removeEventListener('play', sync);
      el.removeEventListener('pause', sync);
    };
  }, [videoRef, reelId]);

  return null;
};
