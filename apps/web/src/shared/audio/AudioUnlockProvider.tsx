import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { noteFeedbackSound } from '@kga/ui';
import { isSpeechUrl, isToneUrl, speechText } from '../assets/placeholder';

/**
 * §11.4 — Safari blocks audio without a prior user gesture. A single provider
 * unlocks the AudioContext on the first tap of the session and thereafter
 * exposes a `play()` that is always permitted. Combined with §8's
 * gesture-triggered transition into ChildInstruction, no instruction audio can
 * be silently swallowed.
 */
interface AudioUnlockValue {
  unlocked: boolean;
  /** Call from within a user-gesture handler (e.g. the teacher's Start tap). */
  unlock: () => void;
  /** Resolves when playback finishes. Built-in tone profiles provide distinct cues when audio assets are unavailable. */
  play: (url: string) => Promise<void>;
  /**
   * Speaks Hebrew text via the browser's built-in TTS (SpeechSynthesis).
   * A stand-in narrator for subdomains whose real human recording has not
   * been produced yet — real speech instead of an abstract tone, with zero
   * asset pipeline. Resolves immediately if the browser has no TTS voice.
   */
  speak: (text: string, rate?: number) => Promise<void>;
  /** Cuts off whatever instruction audio is playing right now (clip or speech). */
  stop: () => void;
}

const AudioUnlockContext = createContext<AudioUnlockValue | null>(null);

/** The voice list loads asynchronously (empty on the first call in Chrome). */
function waitForVoices(synth: SpeechSynthesis): Promise<void> {
  if (synth.getVoices().length) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      synth.removeEventListener('voiceschanged', done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 1000);
    synth.addEventListener('voiceschanged', done);
  });
}

export function AudioUnlockProvider({ children }: { children: ReactNode }) {
  const ctxRef = useRef<AudioContext | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const currentRef = useRef<{ el: HTMLAudioElement; resolve: () => void } | null>(null);

  const getContext = useCallback((): AudioContext => {
    if (!ctxRef.current) {
      const Ctor: typeof AudioContext =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctxRef.current = new Ctor();
    }
    return ctxRef.current;
  }, []);

  const unlock = useCallback(() => {
    const ctx = getContext();
    void ctx.resume();
    // A zero-gain blip primes the pipeline inside the gesture.
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.01);
    // iPad Safari also refuses speech that was never started from a tap, so a
    // spoken line queued after a clip ends ("מי זה היה?") was silently
    // dropped. An empty utterance inside the gesture unlocks speech too.
    const synth = window.speechSynthesis;
    if (synth) {
      const primer = new SpeechSynthesisUtterance(' ');
      primer.volume = 0;
      synth.speak(primer);
    }
    setUnlocked(true);
  }, [getContext]);

  const playTone = useCallback(
    (seed: string) =>
      new Promise<void>((resolve) => {
        const ctx = getContext();
        const now = ctx.currentTime;
        const profiles: Record<string, { base: number; duration: number; type: OscillatorType }> = {
          dog: { base: 180, duration: 0.34, type: 'square' },
          cat: { base: 520, duration: 0.22, type: 'sine' },
          bird: { base: 920, duration: 0.42, type: 'triangle' },
          bell: { base: 740, duration: 0.7, type: 'sine' },
          car: { base: 120, duration: 0.65, type: 'sawtooth' },
        };
        let hash = 0;
        for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
        const profile = profiles[seed.toLowerCase()] ?? { base: 320 + (hash % 6) * 90, duration: 0.5, type: 'sine' as OscillatorType };
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = profile.type;
        osc.frequency.setValueAtTime(profile.base, now);
        if (profile.type === 'sawtooth') osc.frequency.exponentialRampToValueAtTime(profile.base * 1.8, now + profile.duration);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.18, now + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + profile.duration);
        osc.connect(gain).connect(ctx.destination);
        osc.start(now);
        osc.stop(now + profile.duration + 0.02);
        osc.onended = () => resolve();
      }),
    [getContext],
  );

  // Every speak/stop bumps this, so a line still waiting for its turn is
  // dropped once a newer one (or a stop) has superseded it.
  const speakSeqRef = useRef(0);
  // Chrome garbage-collects an utterance nobody references and then never
  // fires its onend, which would leave the board locked.
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);

  const speak = useCallback(
    (text: string, rate = 0.95) =>
      new Promise<void>((resolve) => {
        const synth = window.speechSynthesis;
        if (!synth) {
          resolve();
          return;
        }
        const seq = ++speakSeqRef.current;
        noteFeedbackSound(`speech: ${text}`);
        // Entering a game, the instruction is spoken right after the Start
        // tap's silent primer. Chrome silently drops an utterance queued in the
        // same tick as cancel() of a busy synth, and on the first call has no
        // voices yet — so the instruction only ever played from the speaker
        // button. Cancel, let the synth settle, and wait for the voice list.
        const busy = synth.speaking || synth.pending;
        synth.cancel(); // a stray utterance from a fast teacher tap must not overlap
        void Promise.all([
          new Promise((r) => setTimeout(r, busy ? 120 : 0)),
          waitForVoices(synth),
        ]).then(() => {
          if (speakSeqRef.current !== seq) {
            resolve();
            return;
          }
          const utterance = new SpeechSynthesisUtterance(text);
          utterance.lang = 'he-IL';
          utterance.rate = rate;
          const hebrewVoice = synth.getVoices().find((v) => v.lang.startsWith('he'));
          if (hebrewVoice) utterance.voice = hebrewVoice;
          const finish = () => {
            if (utteranceRef.current === utterance) utteranceRef.current = null;
            resolve();
          };
          utterance.onend = finish;
          utterance.onerror = finish;
          utteranceRef.current = utterance;
          synth.speak(utterance);
        });
      }),
    [],
  );

  const play = useCallback(
    async (url: string) => {
      if (!unlocked) unlock();
      if (isSpeechUrl(url)) {
        await speak(speechText(url));
        return;
      }
      if (isToneUrl(url)) {
        noteFeedbackSound(url);
        await playTone(decodeURIComponent(url.slice('tone:'.length)));
        return;
      }
      noteFeedbackSound(url);
      await new Promise<void>((resolve, reject) => {
        const el = new Audio(url);
        const finish = () => {
          if (currentRef.current?.el === el) currentRef.current = null;
          resolve();
        };
        currentRef.current = { el, resolve: finish };
        el.addEventListener('ended', finish);
        el.addEventListener('error', () => reject(new Error(`audio failed: ${url}`)));
        void el.play().catch(reject);
      });
    },
    [unlocked, unlock, playTone, speak],
  );

  const stop = useCallback(() => {
    const current = currentRef.current;
    currentRef.current = null;
    if (current) {
      current.el.pause();
      current.resolve();
    }
    speakSeqRef.current += 1;
    window.speechSynthesis?.cancel();
  }, []);


  const value = useMemo<AudioUnlockValue>(
    () => ({ unlocked, unlock, play, speak, stop }),
    [unlocked, unlock, play, speak, stop],
  );

  return <AudioUnlockContext.Provider value={value}>{children}</AudioUnlockContext.Provider>;
}

export function useAudioUnlock(): AudioUnlockValue {
  const value = useContext(AudioUnlockContext);
  if (!value) throw new Error('useAudioUnlock must be used within AudioUnlockProvider');
  return value;
}
