import type { Rating, RawAnswer } from '@kga/contracts';

/**
 * Spec §5 session flow, as a pure reducer (§8). No React, no Nest, no DB.
 * A single subdomain run. `attemptsCount` is per-subdomain and starts at 0.
 */
export const MAX_ATTEMPTS = 3;

export type SessionPhase =
  | 'TeacherInstruction'
  | 'Demo'
  | 'ChildInstruction'
  | 'Playing'
  | 'CorrectFeedback'
  | 'WrongFeedback'
  | 'Exhausted'
  | 'RatingSuccess'
  | 'RatingFailure'
  | 'Done';

export interface SessionState {
  phase: SessionPhase;
  /** Whether this subdomain has a worked example to show before the scored trial (Spec: "לפני הבדיקה תוצג דוגמא"). */
  hasDemo: boolean;
  attempts: number;
  rawAnswers: RawAnswer[];
  rating: Rating | null;
  teacherNote: string | null;
}

export type SessionEvent =
  | { type: 'START' } // teacher taps Start (user gesture — unlocks audio, §11.4)
  // Teacher ran this station with real materials instead of the screen: skip
  // the game and go straight to the rating, recorded as one observed attempt.
  | { type: 'DONE_PHYSICALLY'; at: string }
  | { type: 'DEMO_DONE' }
  | { type: 'CHILD_AUDIO_FINISHED' }
  | { type: 'ANSWER'; correct: boolean; value: unknown; at: string }
  | { type: 'CONTINUE_AFTER_WRONG' }
  // Advances a feedback phase that has no user input of its own (CorrectFeedback,
  // Exhausted). The teacher sees the feedback; the UI ticks it forward on a timer.
  | { type: 'ADVANCE' }
  // "חזרה": one step back within the run (game → demo → teacher instruction).
  // Answers already given stay recorded; the attempt count is not rewound.
  | { type: 'BACK' }
  | { type: 'RATE'; rating: Rating; teacherNote?: string | null };

export function initialSessionState(hasDemo = false): SessionState {
  return {
    phase: 'TeacherInstruction',
    hasDemo,
    attempts: 0,
    rawAnswers: [],
    rating: null,
    teacherNote: null,
  };
}

/** Where "חזרה" leads from each phase, or null when it leaves the game (before it starts, or once it is scored). */
export function previousPhase(state: SessionState): SessionPhase | null {
  switch (state.phase) {
    case 'Demo':
      return 'TeacherInstruction';
    case 'ChildInstruction':
    case 'Playing':
    case 'WrongFeedback':
      return state.hasDemo ? 'Demo' : 'TeacherInstruction';
    default:
      return null;
  }
}

export function sessionReducer(state: SessionState, event: SessionEvent): SessionState {
  if (event.type === 'BACK') {
    const phase = previousPhase(state);
    return phase ? { ...state, phase } : state;
  }
  switch (state.phase) {
    case 'TeacherInstruction':
      if (event.type === 'DONE_PHYSICALLY') {
        return {
          ...state,
          phase: 'RatingSuccess',
          attempts: 1,
          rawAnswers: [{ attempt: 1, at: event.at, value: { mode: 'physical' }, correct: true }],
        };
      }
      if (event.type !== 'START') return state;
      return { ...state, phase: state.hasDemo ? 'Demo' : 'ChildInstruction' };

    case 'Demo':
      return event.type === 'DEMO_DONE' ? { ...state, phase: 'ChildInstruction' } : state;

    // The board is live from the moment the screen appears: an answer during
    // the spoken instruction counts exactly like one in Playing.
    case 'ChildInstruction':
      if (event.type === 'CHILD_AUDIO_FINISHED') return { ...state, phase: 'Playing' };
    // falls through
    case 'Playing': {
      if (event.type !== 'ANSWER') return state;
      const attempts = state.attempts + 1;
      const rawAnswers = [
        ...state.rawAnswers,
        { attempt: attempts, at: event.at, value: event.value, correct: event.correct },
      ];
      if (event.correct) return { ...state, phase: 'CorrectFeedback', attempts, rawAnswers };
      if (attempts >= MAX_ATTEMPTS) return { ...state, phase: 'Exhausted', attempts, rawAnswers };
      return { ...state, phase: 'WrongFeedback', attempts, rawAnswers };
    }

    case 'WrongFeedback':
      return event.type === 'CONTINUE_AFTER_WRONG' ? { ...state, phase: 'Playing' } : state;

    case 'CorrectFeedback':
      return event.type === 'ADVANCE' ? { ...state, phase: 'RatingSuccess' } : state;

    case 'Exhausted':
      return event.type === 'ADVANCE' ? { ...state, phase: 'RatingFailure' } : state;

    case 'RatingSuccess':
      // The teacher always rates manually — the machine never auto-assigns (§8).
      if (event.type !== 'RATE') return state;
      return { ...state, phase: 'Done', rating: event.rating, teacherNote: null };

    case 'RatingFailure':
      if (event.type !== 'RATE') return state;
      // The note field exists only on this branch.
      return { ...state, phase: 'Done', rating: event.rating, teacherNote: event.teacherNote ?? null };

    case 'Done':
      return state;

    default:
      return state;
  }
}

/** Advance feedback phases that have no user input of their own. */
export function autoAdvance(state: SessionState): SessionState {
  if (state.phase === 'CorrectFeedback') return { ...state, phase: 'RatingSuccess' };
  if (state.phase === 'Exhausted') return { ...state, phase: 'RatingFailure' };
  return state;
}
