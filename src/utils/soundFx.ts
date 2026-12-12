// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Crystal-Clear Synthesized Web Audio FX Engine
 * - Routes all game audio through a clean High-Pass + Low-Shelf + Low-Pass clarity
 *   contour and a DynamicsCompressorNode + smooth Master Gain so effects never clip or distort.
 * - Exposes `soundFx.muted` getter/setter synchronized cleanly with Speaker Mute toggle.
 */

class GameSoundFX {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private masterInput: AudioNode | null = null;
  private _muted = false;

  get muted(): boolean {
    return this._muted;
  }

  set muted(val: boolean) {
    this._muted = Boolean(val);
    if (this.masterGain && this.ctx) {
      const target = this._muted ? 0 : 0.88;
      try {
        if (this.ctx.state === 'running') {
          this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
        } else {
          this.masterGain.gain.value = target;
        }
      } catch {
        this.masterGain.gain.value = target;
      }
    }
  }

  private ensureMasterBus(): { ctx: AudioContext; input: AudioNode } | null {
    if (this._muted || typeof window === 'undefined') return null;
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return null;
      if (!this.ctx || this.ctx.state === 'closed') {
        this.ctx = new AudioCtx();
        this.masterGain = null;
        this.masterInput = null;
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      if (!this.masterInput || !this.masterGain) {
        const ctx = this.ctx;
        const highPass = ctx.createBiquadFilter();
        highPass.type = 'highpass';
        highPass.frequency.value = 85;
        highPass.Q.value = 0.7;

        const lowShelf = ctx.createBiquadFilter();
        lowShelf.type = 'lowshelf';
        lowShelf.frequency.value = 220;
        lowShelf.gain.value = -1.8;

        const lowPass = ctx.createBiquadFilter();
        lowPass.type = 'lowpass';
        lowPass.frequency.value = 9500;
        lowPass.Q.value = 0.7;

        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -18;
        compressor.knee.value = 16;
        compressor.ratio.value = 4;
        compressor.attack.value = 0.003;
        compressor.release.value = 0.14;

        const gain = ctx.createGain();
        gain.gain.value = this._muted ? 0 : 0.88;

        highPass.connect(lowShelf);
        lowShelf.connect(lowPass);
        lowPass.connect(compressor);
        compressor.connect(gain);
        gain.connect(ctx.destination);

        this.masterInput = highPass;
        this.masterGain = gain;
      }
      return { ctx: this.ctx, input: this.masterInput };
    } catch {
      return null;
    }
  }

  private tone(
    freq: number,
    duration = 0.08,
    type: OscillatorType = 'sine',
    gainVal = 0.06,
    delay = 0
  ) {
    const bus = this.ensureMasterBus();
    if (!bus) return;
    const { ctx, input } = bus;
    try {
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(gainVal, now + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + Math.max(0.02, duration));
      osc.connect(gain);
      gain.connect(input);
      osc.start(now);
      osc.stop(now + duration + 0.015);
    } catch {
      // Audio playback blocked before interaction
    }
  }

  playMove() {
    this.tone(440, 0.065, 'triangle', 0.065);
  }

  playTick() {
    this.tone(680, 0.035, 'triangle', 0.035);
  }

  playDice() {
    this.tone(320, 0.05, 'triangle', 0.055, 0);
    this.tone(410, 0.055, 'triangle', 0.055, 0.05);
  }

  playCapture() {
    this.tone(520, 0.075, 'triangle', 0.065, 0);
    this.tone(760, 0.11, 'sine', 0.075, 0.06);
  }

  playError() {
    this.tone(210, 0.12, 'triangle', 0.05);
  }

  playChatPing() {
    this.tone(660, 0.06, 'sine', 0.045, 0);
    this.tone(880, 0.09, 'sine', 0.05, 0.055);
  }

  playExplosion() {
    const bus = this.ensureMasterBus();
    if (!bus) return;
    const { ctx, input } = bus;
    try {
      const now = ctx.currentTime;
      // Short filtered white-noise burst + low punch drop
      const sampleCount = Math.floor(ctx.sampleRate * 0.24);
      const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < sampleCount; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (sampleCount * 0.32));
      }
      const noise = ctx.createBufferSource();
      noise.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(900, now);
      filter.frequency.exponentialRampToValueAtTime(160, now + 0.22);

      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.16, now);
      nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);

      noise.connect(filter);
      filter.connect(nGain);
      nGain.connect(input);
      noise.start(now);

      const boom = ctx.createOscillator();
      const bGain = ctx.createGain();
      boom.type = 'triangle';
      boom.frequency.setValueAtTime(150, now);
      boom.frequency.exponentialRampToValueAtTime(42, now + 0.22);
      bGain.gain.setValueAtTime(0.14, now);
      bGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.23);
      boom.connect(bGain);
      bGain.connect(input);
      boom.start(now);
      boom.stop(now + 0.24);
    } catch {
      // Ignore if blocked before interaction
    }
  }

  playWin() {
    this.tone(523.25, 0.12, 'triangle', 0.08, 0);
    this.tone(659.25, 0.12, 'triangle', 0.08, 0.1);
    this.tone(783.99, 0.18, 'triangle', 0.09, 0.2);
    this.tone(1046.5, 0.28, 'sine', 0.095, 0.32);
  }
}

export const soundFx = new GameSoundFX();
