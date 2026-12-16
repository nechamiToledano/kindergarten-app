import { useState } from 'react';
import type { GameConfig } from '@kga/contracts';
import { MIN_TOUCH_TARGET_PX } from '@kga/ui';
import { useAudioUnlock } from '../../shared/audio/AudioUnlockProvider';
import type { GameComponentProps } from '../types';
import { SubmitButton } from '../ui';

type Config = Extract<GameConfig, { gameType: 'SEQUENTIAL_TAP' }>;

/**
 * Spec §4.5 — the prompt names a sequence of colours; the child taps the pads in
 * that order. Answer: the ordered list of tapped pad ids. A pad may be tapped
 * more than once, so taps just accumulate until the expected length is reached.
 */
export function SequentialTap({ config, disabled, onAnswer }: GameComponentProps<Config>) {
  const { play } = useAudioUnlock();
  const [taps, setTaps] = useState<string[]>([]);
  const [rejectedPad, setRejectedPad] = useState<string | null>(null);
  const full = taps.length >= config.correctSequence.length;
  // Picture cards (a morning routine, a story): each card is used once and
  // lands in a numbered slot, so the child sees the order being built.
  const pictureMode = config.pads.every((pad) => Boolean(pad.imageUrl));
  const used = new Set(pictureMode ? taps : []);

  const tap = (id: string) => {
    if (disabled || full || used.has(id)) return;
    if (config.validateEachStep && id !== config.correctSequence[taps.length]) {
      void play('/assets/audio/sfx-wrong.wav');
      setRejectedPad(id);
      window.setTimeout(() => setRejectedPad((cur) => (cur === id ? null : cur)), 500);
      return;
    }
    void play('/assets/audio/sfx-soft-button-click.wav');
    setTaps((cur) => [...cur, id]);
  };

  return (
    <div style={{ display: 'grid', gap: '1.5rem', justifyItems: 'center' }}>
      {pictureMode ? (
        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', justifyContent: 'center' }}>
          {config.correctSequence.map((_, i) => {
            const pad = config.pads.find((p) => p.id === taps[i]);
            return (
              <div key={i} className="sequence-slot" aria-label={`מקום ${i + 1}`}>
                {pad ? (
                  <img src={pad.imageUrl} alt={pad.label ?? pad.id} draggable={false} className="game-framed-image" />
                ) : (
                  <span aria-hidden="true">{i + 1}</span>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div style={{ display: 'flex', gap: '1rem', minBlockSize: 44, fontSize: 22, fontWeight: 700 }}>
          {taps.length === 0
            ? '—'
            : taps.map((id, i) => (
                <span key={i}>{config.pads.find((p) => p.id === id)?.label ?? id}</span>
              ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: '1.5rem', flexWrap: 'wrap', justifyContent: 'center' }}>
        {config.pads.map((pad) => (
          <button
            key={pad.id}
            type="button"
            aria-label={pad.label ?? pad.id}
            disabled={disabled || full || used.has(pad.id)}
            onClick={() => tap(pad.id)}
            className={`game-tap-pad${rejectedPad === pad.id ? ' shake' : ''}${pictureMode ? ' is-picture' : ''}${used.has(pad.id) ? ' is-used' : ''}`}
            style={{
              inlineSize: 'clamp(90px, 18vw, 140px)',
              blockSize: 'clamp(90px, 18vw, 140px)',
              minInlineSize: MIN_TOUCH_TARGET_PX,
              minBlockSize: MIN_TOUCH_TARGET_PX,
              background: pad.color,
              backgroundImage: pad.imageUrl ? `url("${pad.imageUrl}")` : undefined,
              backgroundSize: 'cover',
              border: pad.imageUrl ? 'var(--play-image-frame)' : undefined,
              cursor: disabled || full ? 'default' : 'pointer',
            }}
          />
        ))}
      </div>
      <div style={{ display: 'flex', gap: '1rem' }}>
        <button
          type="button"
          disabled={disabled || taps.length === 0}
          onClick={() => setTaps([])}
          style={{
            minBlockSize: MIN_TOUCH_TARGET_PX,
            paddingInline: '1.5rem',
            fontSize: 18,
            borderRadius: 14,
            border: '2px solid var(--border)',
            background: 'var(--code-bg)',
            cursor: disabled || taps.length === 0 ? 'default' : 'pointer',
          }}
        >
          נקה
        </button>
        <SubmitButton disabled={disabled || !full} onClick={() => onAnswer(taps)}>
          אישור
        </SubmitButton>
      </div>
    </div>
  );
}
