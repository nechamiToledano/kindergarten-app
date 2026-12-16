import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { GameConfig, Rating, RawAnswer } from '@kga/contracts';
import {
  MAX_ATTEMPTS,
  initialSessionState,
  previousPhase,
  sessionReducer,
  type SessionState,
} from '@kga/game-engine';
import { ConfettiBurst, RatingBar, useFeedbackScreen, type RatingValue } from '@kga/ui';
import { AssetPreloader } from '../../shared/assets/AssetPreloader';
import { isSpeechUrl, isToneUrl, speechText } from '../../shared/assets/placeholder';
import { useAudioUnlock } from '../../shared/audio/AudioUnlockProvider';
import { engineRegistry, gameComponents } from '../../games/registry';

export interface PlayableSubdomain {
  id: string;
  name: string;
  teacherInstruction: string;
  childInstruction: string;
  gameConfig: GameConfig;
  demoConfig?: GameConfig | null;
}

export interface SubdomainRunResult {
  subdomainId: string;
  rating: Rating;
  teacherNote: string | null;
  attemptsCount: number;
  rawAnswers: RawAnswer[];
}

const RATING_LABELS: Record<RatingValue, string> = {
  PRESENT: '✓ קיים',
  PRESENT_WITH_SUPPORT: '~ קיים עם תיווך',
  PARTIALLY_PRESENT: '~ קיים חלקית',
  ABSENT: '✕ לא קיים',
};

function promptAudioUrl(config: GameConfig): string | null {
  return 'promptAudioUrl' in config ? config.promptAudioUrl : null;
}

/** The full ordered clip list for a prompt — usually just one url, but a few
 * "which sound came first/last" prompts chain a second real sound after it. */
function promptAudioSequence(config: GameConfig): string[] {
  const first = promptAudioUrl(config);
  if (!first) return [];
  const rest = 'sequenceAudioUrls' in config ? config.sequenceAudioUrls ?? [] : [];
  return [first, ...rest];
}

const comparable = (text: string) => text.replace(/[\s.,?!:;׳״"'—–-]/g, '');

/**
 * The prompt clips minus the ones that only stand in for the spoken
 * instruction (a `tone:` placeholder, or a `say:` of the instruction text
 * itself). What is left is the sound the child is being tested on: an animal
 * cry, a drum, "first blue, then red". It gets its own speaker button.
 */
function stimulusSequence(config: GameConfig, childInstruction: string): string[] {
  const instruction = comparable(childInstruction);
  return promptAudioSequence(config).filter(
    (url) => !isToneUrl(url) && !(isSpeechUrl(url) && comparable(speechText(url)) === instruction),
  );
}

function SpeakerIcon({ slashed = false }: { slashed?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="speaker-icon">
      <path d="M4 9.5v5h3.6L13 19V5L7.6 9.5H4z" fill="currentColor" />
      {slashed ? (
        <path d="M16.5 9.5l5 5m0-5l-5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />
      ) : (
        <>
          <path className="speaker-wave speaker-wave-1" d="M16 9.2a4 4 0 010 5.6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />
          <path className="speaker-wave speaker-wave-2" d="M18.6 6.6a7.8 7.8 0 010 10.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />
        </>
      )}
    </svg>
  );
}

function NoteIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="speaker-icon">
      <path d="M9 17.5V6l10-2v11.5" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" fill="none" />
      <circle cx="6.5" cy="17.5" r="2.5" fill="currentColor" />
      <circle cx="16.5" cy="15.5" r="2.5" fill="currentColor" />
    </svg>
  );
}

export function GamePlayer({
  subdomain,
  onComplete,
  onExit,
}: {
  subdomain: PlayableSubdomain;
  onComplete: (result: SubdomainRunResult) => void;
  /** Leaves the game for the screen it was opened from. Shown on every phase. */
  onExit?: () => void;
}) {
  // A client note left mid-game names the subdomain, not just the session URL.
  useFeedbackScreen({
    subdomainId: subdomain.id,
    subdomainName: subdomain.name,
    gameType: subdomain.gameConfig.gameType,
  });

  const { config, plugin } = useMemo(() => {
    const cfg = subdomain.gameConfig;
    return { config: cfg, plugin: engineRegistry.get(cfg.gameType) };
  }, [subdomain]);

  const assets = useMemo(() => plugin.assetsOf(config), [plugin, config]);
  // Puzzle stations can also be run with a real wooden puzzle; the teacher then
  // rates what she saw instead of the child playing on the screen.
  const allowsPhysical = config.gameType === 'PUZZLE' || config.gameType === 'INSET_PUZZLE' || config.gameType === 'INSTRUCTION_PLACE';
  const Component = gameComponents[config.gameType];

  const demoConfig = subdomain.demoConfig ?? null;
  const DemoComponent = demoConfig ? gameComponents[demoConfig.gameType] : null;
  const demoAssets = useMemo(
    () => (demoConfig ? engineRegistry.get(demoConfig.gameType).assetsOf(demoConfig as never) : []),
    [demoConfig],
  );

  const { unlock, play, speak, stop } = useAudioUnlock();

  // The child's (or teacher's) mute choice sticks across games in the session
  // and reloads — it silences spoken instructions only, not the feedback sfx.
  const [muted, setMuted] = useState(() => {
    try {
      return localStorage.getItem('kga.instructionMuted') === '1';
    } catch {
      return false;
    }
  });
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const toggleMuted = () => {
    const next = !muted;
    mutedRef.current = next;
    setMuted(next);
    try {
      localStorage.setItem('kga.instructionMuted', next ? '1' : '0');
    } catch {
      /* storage unavailable — the choice just won't persist */
    }
    if (next && playingRef.current === 'instruction') window.speechSynthesis?.cancel();
  };

  const playPrompt = useCallback(
    (url: string | null) => {
      if (!url) return Promise.resolve();
      if (isSpeechUrl(url)) return speak(speechText(url));
      if (isToneUrl(url)) return speak(subdomain.childInstruction);
      return play(url).catch(() => undefined);
    },
    [play, speak, subdomain.childInstruction],
  );

  // The instruction and the sound being tested are separate: the instruction
  // is always spoken from its text (and is what mute silences), the stimulus
  // clips are the test itself and always play.
  const hasAudio = promptAudioSequence(config).length > 0;
  const stimulus = useMemo(
    () => stimulusSequence(config, subdomain.childInstruction),
    [config, subdomain.childInstruction],
  );

  // Every start/replay bumps the run id, so a sequence that was cut off by a
  // newer one stops instead of carrying on with its next clip.
  const runRef = useRef(0);
  const [playing, setPlaying] = useState<'instruction' | 'sound' | null>(null);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const [promptClipsDone, setPromptClipsDone] = useState(0);
  const [playingClip, setPlayingClip] = useState<number | null>(null);
  const [soundReplays, setSoundReplays] = useState(0);

  const speakInstruction = useCallback(
    async (run: number) => {
      if (runRef.current !== run) return;
      setPlaying('instruction');
      await speak(subdomain.childInstruction);
    },
    [speak, subdomain.childInstruction],
  );

  // A short silence between chained clips (e.g. drum … bell) so the two
  // sounds read as distinct beats instead of running into each other.
  const playStimulus = useCallback(
    async (run: number) => {
      setPromptClipsDone(0);
      for (const [i, url] of stimulus.entries()) {
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, 350));
        if (runRef.current !== run) return;
        setPlaying('sound');
        setPlayingClip(i);
        await playPrompt(url);
        if (runRef.current !== run) return;
        setPromptClipsDone(i + 1);
      }
      setPlayingClip(null);
    },
    [stimulus, playPrompt],
  );
  const [state, dispatch] = useReducer(sessionReducer, Boolean(demoConfig), initialSessionState);
  const [note, setNote] = useState('');
  const [pendingRating, setPendingRating] = useState<RatingValue | null>(null);

  // ChildInstruction — the instruction (unless muted), then the sound being
  // tested; started by the teacher's Start gesture, then the board unlocks.
  useEffect(() => {
    if (state.phase !== 'ChildInstruction') return;
    let cancelled = false;
    const run = ++runRef.current;
    const done = () => {
      if (cancelled) return;
      if (runRef.current === run) setPlaying(null);
      dispatch({ type: 'CHILD_AUDIO_FINISHED' });
    };
    if (!hasAudio) {
      done();
      return;
    }
    (async () => {
      if (!mutedRef.current) await speakInstruction(run);
      if (stimulus.length) await new Promise((resolve) => setTimeout(resolve, 300));
      await playStimulus(run);
    })().then(done, done);
    return () => {
      cancelled = true;
    };
  }, [state.phase, hasAudio, stimulus, speakInstruction, playStimulus]);

  // Feedback phases tick forward on a timer, each cued by its own sound effect
  // (Spec: "תגובה חזותית עם צליל ... לתשובה נכונה או שגויה").
  useEffect(() => {
    if (state.phase === 'WrongFeedback') {
      // The next attempt's board must start with no clips counted as played.
      setPromptClipsDone(0);
      void play('/assets/audio/sfx-wrong.wav');
      const t = setTimeout(() => dispatch({ type: 'CONTINUE_AFTER_WRONG' }), 1600);
      return () => clearTimeout(t);
    }
    if (state.phase === 'CorrectFeedback') {
      const lastAnswer = state.rawAnswers[state.rawAnswers.length - 1]?.value;
      const feedbackAudioUrl =
        lastAnswer && typeof lastAnswer === 'object' && 'feedbackAudioUrl' in lastAnswer
          ? (lastAnswer as { feedbackAudioUrl?: string }).feedbackAudioUrl
          : undefined;
      void play('/assets/audio/sfx-correct.wav');
      if (feedbackAudioUrl) void playPrompt(feedbackAudioUrl);
      const t = setTimeout(() => dispatch({ type: 'ADVANCE' }), feedbackAudioUrl ? 2200 : 1200);
      return () => clearTimeout(t);
    }
    if (state.phase === 'Exhausted') {
      const t = setTimeout(() => dispatch({ type: 'ADVANCE' }), 1200);
      return () => clearTimeout(t);
    }
  }, [state.phase, state.rawAnswers, play, playPrompt]);

  // Done — hand the result up once.
  const completedRef = useRef(false);
  useEffect(() => {
    if (state.phase !== 'Done' || !state.rating || completedRef.current) return;
    completedRef.current = true;
    onComplete({
      subdomainId: subdomain.id,
      rating: state.rating,
      teacherNote: state.teacherNote,
      attemptsCount: state.attempts,
      rawAnswers: state.rawAnswers,
    });
  }, [state.phase]);

  const handleAnswer = useCallback(
    (value: unknown) => {
      // An answer may arrive while the instruction is still being spoken.
      runRef.current += 1;
      stop();
      setPlaying(null);
      setPlayingClip(null);
      const outcome = plugin.score(config as never, value);
      dispatch({
        type: 'ANSWER',
        correct: outcome.correct,
        value: outcome.detail ? { value, ...outcome.detail } : value,
        at: new Date().toISOString(),
      });
    },
    [plugin, config, stop],
  );

  // "חזרה" goes one step back inside the game (board → demo → instructions);
  // it only leaves the game from the instructions screen or once it is scored.
  const back = () => {
    if (previousPhase(state)) {
      runRef.current += 1;
      stop();
      setPlaying(null);
      setPlayingClip(null);
      dispatch({ type: 'BACK' });
    } else {
      onExit?.();
    }
  };
  const exitButton =
    onExit || previousPhase(state) ? (
      <button type="button" className="game-back" onClick={back} aria-label="חזרה">
        <span aria-hidden="true">→</span> חזרה
      </button>
    ) : null;

  const start = () => {
    unlock();
    dispatch({ type: 'START' });
  };

  const confirmRating = () => {
    if (!pendingRating) return;
    dispatch({
      type: 'RATE',
      rating: pendingRating,
      teacherNote: state.phase === 'RatingFailure' && note.trim() ? note.trim() : null,
    });
  };

  return renderPhase();

  function renderPhase() {
    switch (state.phase) {
      case 'TeacherInstruction':
        return (
          <main className="game-screen game-screen-centered">
            <div className="game-topbar"><span className="game-topbar-start">{exitButton}<span className="game-brand">משחקים ולומדים</span></span><span className="game-step">הכנה למשחק</span></div>
            <div className="game-hero-card">
              <span className="game-hero-icon" aria-hidden="true">🎈</span>
              <span className="game-kicker">תרגול אישי</span>
              <h1>{subdomain.name}</h1>
              <div className="teacher-note">
                <span className="teacher-note-label">להנחיה</span>
                <p>{subdomain.teacherInstruction}</p>
              </div>
              <button type="button" onClick={start} className="game-submit-btn game-submit-btn-lg">מתחילים לשחק</button>
              {allowsPhysical && (
                <button
                  type="button"
                  className="teacher-note-label"
                  style={{ background: 'none', border: 0, textDecoration: 'underline', cursor: 'pointer' }}
                  onClick={() => dispatch({ type: 'DONE_PHYSICALLY', at: new Date().toISOString() })}
                >
                  מעדיפה להגיש פאזל אמיתי? מעבר ישיר לדירוג
                </button>
              )}
            </div>
          </main>
        );

      case 'Demo':
        return (
          <main className="game-screen game-screen-centered">
            <div className="game-topbar"><span className="game-topbar-start">{exitButton}<span className="game-brand">משחקים ולומדים</span></span><span className="game-step">דוגמה</span></div>
            <div className="game-instruction-corner">
              <div className="game-instruction-pill">בואו נראה דוגמה ביחד</div>
            </div>
            <div className="game-play-card">
              {demoConfig && DemoComponent && (
                <AssetPreloader assets={demoAssets}>
                  <DemoComponent config={demoConfig as never} disabled={false} onAnswer={() => dispatch({ type: 'DEMO_DONE' })} />
                </AssetPreloader>
              )}
            </div>
            <button
              type="button"
              className="game-submit-btn"
              onClick={() => dispatch({ type: 'DEMO_DONE' })}
            >
              עברנו על הדוגמה, בואו ננסה
            </button>
          </main>
        );

      // The instruction lives on the game's own screen: while it is being
      // spoken (ChildInstruction) the board is already visible but locked, then
      // it unlocks in place (Playing) with no screen change.
      case 'ChildInstruction':
      case 'Playing': {
        const listening = state.phase === 'ChildInstruction';
        // Both replays cut off whatever is playing and start at once: a tap on
        // a speaker always does what it shows, never toggles something else.
        const replayInstruction = () => {
          const run = ++runRef.current;
          stop();
          setPlayingClip(null);
          void speakInstruction(run).finally(() => {
            if (runRef.current === run) setPlaying(null);
          });
        };
        const replaySound = () => {
          const run = ++runRef.current;
          stop();
          setSoundReplays((n) => n + 1);
          void playStimulus(run).finally(() => {
            if (runRef.current === run) setPlaying(null);
          });
        };
        return (
          <main className="game-screen game-screen-centered">
            <div className="game-topbar">
              <span className="game-topbar-start">{exitButton}<span className="game-brand">משחקים ולומדים</span></span>
              <span className="game-progress-dots" aria-label={`נסיון ${state.attempts + 1} מתוך ${MAX_ATTEMPTS}`}>
                {Array.from({ length: MAX_ATTEMPTS }, (_, i) => (
                  <span key={i} className={`game-progress-dot ${i <= state.attempts ? 'is-done' : ''}`} />
                ))}
              </span>
            </div>
            <div className="game-instruction-corner">
              <div className="game-instruction-pill">{subdomain.childInstruction}</div>
              {hasAudio && (
                <div className="speaker-group">
                  <button
                    type="button"
                    className={`speaker-btn ${playing === 'instruction' ? 'is-playing' : ''}`}
                    onClick={replayInstruction}
                    aria-label="שמיעת ההוראה שוב"
                    title="שמיעת ההוראה שוב"
                  >
                    <SpeakerIcon />
                  </button>
                  {stimulus.length > 0 && (
                    <button
                      type="button"
                      className={`speaker-btn speaker-btn-sound ${playing === 'sound' ? 'is-playing' : ''}`}
                      onClick={replaySound}
                      aria-label="שמיעת הצליל שוב"
                      title="שמיעת הצליל שוב"
                    >
                      <NoteIcon />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`speaker-btn speaker-btn-mute ${muted ? 'is-muted' : ''}`}
                    onClick={toggleMuted}
                    aria-pressed={muted}
                    aria-label={muted ? 'הפעלת הקראת ההוראות' : 'השתקת הקראת ההוראות'}
                    title={muted ? 'הפעלת הקראת ההוראות' : 'השתקת הקראת ההוראות'}
                  >
                    <SpeakerIcon slashed />
                  </button>
                  {/* The mute choice persists across games and reloads, so a
                      single stray tap silently stopped every instruction. */}
                  {muted && (
                    <button type="button" className="speaker-muted-note" onClick={toggleMuted}>
                      ההקראה מושתקת · לחצו להפעלה
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="game-play-card">
              <AssetPreloader assets={assets}>
                <Component
                  config={config as never}
                  disabled={false}
                  instructionPlaying={listening}
                  attempt={state.attempts}
                  promptClipsDone={promptClipsDone}
                  playingClip={playing === 'sound' ? playingClip : null}
                  soundReplays={soundReplays}
                  onAnswer={handleAnswer}
                />
              </AssetPreloader>
            </div>
          </main>
        );
      }

      case 'WrongFeedback':
        return (
          <main className="game-screen game-screen-centered feedback wrong shake">
            <span className="feedback-mark feedback-wrong-mark" aria-hidden="true">×</span>
            <p style={{ fontSize: 24 }}>ננסה שוב</p>
          </main>
        );

      case 'CorrectFeedback':
        return (
          <main className="game-screen game-screen-centered feedback correct">
            <ConfettiBurst pieces={16} />
            <span className="feedback-mark feedback-correct-mark" aria-hidden="true">✓</span>
          </main>
        );

      case 'Exhausted':
        return (
          <main className="game-screen game-screen-centered">
            <span className="feedback-mark feedback-next-mark" aria-hidden="true">→</span>
            <p style={{ fontSize: 22 }}>עוברים הלאה</p>
          </main>
        );

      case 'RatingSuccess':
      case 'RatingFailure': {
        const succeeded = state.phase === 'RatingSuccess';
        return (
          <main className="game-screen game-screen-centered">
            <div className="game-topbar"><span className="game-topbar-start">{exitButton}<span className="game-brand">משחקים ולומדים</span></span><span className="game-step">סיכום פעילות</span></div>
            <div className="rating-card">
              <span className={`game-hero-icon ${succeeded ? '' : 'is-soft'}`} aria-hidden="true">{succeeded ? '🌟' : '💛'}</span>
              <span className="game-kicker">סיימנו את הפעילות</span>
              <h1>איך היה ל{state.attempts === 1 ? 'ך' : 'כם'}?</h1>
              <h2>{subdomain.name}</h2>
              <p className="rating-meta">
                {state.rawAnswers[0] && (state.rawAnswers[0].value as { mode?: string } | null)?.mode === 'physical'
                  ? 'הפעילות הוגשה עם פאזל אמיתי — דרגי מה שראית'
                  : succeeded
                  ? `הצלחה בניסיון ${state.attempts} מתוך ${MAX_ATTEMPTS}`
                  : `לא הסתייע הפעם — זה בסדר, כל ניסיון מלמד משהו`}
              </p>
              <RatingBar value={pendingRating} onChange={setPendingRating} labels={RATING_LABELS} />
              {state.phase === 'RatingFailure' && (
                <label className="teacher-note-field">
                  <span className="teacher-note-label">הערת גננת (רק לאחר שלושה כישלונות)</span>
                  <textarea
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="מה שווה לזכור על הניסיון הזה?"
                    rows={3}
                  />
                </label>
              )}
              <button type="button" onClick={confirmRating} disabled={!pendingRating} className="game-submit-btn game-submit-btn-lg">
                שמירת הדירוג
              </button>
            </div>
          </main>
        );
      }

      case 'Done':
        return (
          <main className="game-screen game-screen-centered">
            <span className="feedback-mark feedback-correct-mark" aria-hidden="true">✓</span>
            <p style={{ fontSize: 22, fontWeight: 600 }}>הדירוג נשמר</p>
          </main>
        );

      default:
        return null;
    }
  }
}

export type { SessionState };
