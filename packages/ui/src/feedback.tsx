import type { ClipboardEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Badge,
  Button,
  Dialog,
  FilterChips,
  Tabs,
  Textarea,
  Toast,
  cn,
} from './primitives.js';
import { CommentIcon, CrosshairIcon, ImageIcon } from './icons.js';

/* ==========================================================================
 * Client feedback during development.
 *
 * A floating button on every screen. The client writes what she wants changed,
 * optionally taps the exact thing on the page it is about, and attaches
 * screenshots, her own artwork, or a voice recording — a replacement for a
 * sound, or an explanation she'd rather say than type. The page address, the
 * tapped element, what the screen was showing (`useFeedbackScreen`) and the
 * sounds that just played (`noteFeedbackSound`) are captured for her, so a note
 * never arrives as "the sound in that game". Her earlier notes, with the
 * conversation written back from the developer's side, are one tab away.
 *
 * The app passes the transport in `client`, so this package stays free of the
 * API client and of `@kga/contracts`. Whether the button shows at all is the
 * `feedback.widget` system setting — turned off at launch, no deploy needed.
 * ========================================================================== */

export type FeedbackKindValue = 'BUG' | 'CHANGE' | 'CONTENT' | 'IDEA';
export type FeedbackStatusValue =
  'OPEN' | 'IN_PROGRESS' | 'NEEDS_INFO' | 'DONE' | 'WONT_DO';

export interface FeedbackNote {
  id: string;
  kind: FeedbackKindValue;
  status: FeedbackStatusValue;
  body: string;
  pageUrl: string;
  pageContext: string | null;
  attachmentCount: number;
  thread: { from: 'client' | 'dev'; text: string; at: string }[];
  createdAt: string;
}

export interface FeedbackClient {
  enabled(): Promise<{ enabled: boolean }>;
  submit(form: FormData): Promise<unknown>;
  mine(): Promise<FeedbackNote[]>;
  reply(id: string, text: string): Promise<unknown>;
}

interface PickedTarget {
  selector: string;
  tag: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
}

/* ── Screen context ──────────────────────────────────────────────────────── */

type ScreenInfo = Record<string, string | number | null | undefined>;

const screens = new Map<symbol, ScreenInfo>();
const recentSounds: { what: string; at: number }[] = [];
const SOUND_WINDOW_MS = 3 * 60_000;

/**
 * Declares what the current screen is showing — a subdomain's id and name, an
 * item index — so a note left on it says which content it is about, not just
 * which route. Nested screens merge, innermost last.
 */
export function useFeedbackScreen(info: ScreenInfo | null): void {
  const key = info ? JSON.stringify(info) : null;
  useEffect(() => {
    if (!key) return;
    const id = Symbol();
    screens.set(id, JSON.parse(key) as ScreenInfo);
    return () => {
      screens.delete(id);
    };
  }, [key]);
}

/** Called by the audio layer for every sound it plays: a URL, a tone, or spoken text. */
export function noteFeedbackSound(what: string): void {
  recentSounds.unshift({ what: what.slice(0, 500), at: Date.now() });
  recentSounds.length = Math.min(recentSounds.length, 8);
}

function snapshotScreen() {
  const now = Date.now();
  return {
    info: Object.assign({}, ...screens.values()) as ScreenInfo,
    sounds: recentSounds
      .filter((s) => now - s.at < SOUND_WINDOW_MS)
      .map((s) => ({
        what: s.what,
        secondsAgo: Math.round((now - s.at) / 1000),
      })),
  };
}

/* ── Widget ──────────────────────────────────────────────────────────────── */

const KIND_OPTIONS: { value: FeedbackKindValue; label: string }[] = [
  { value: 'CHANGE', label: 'בקשת שינוי' },
  { value: 'BUG', label: 'משהו לא עובד' },
  { value: 'CONTENT', label: 'תוכן / תמונות / שמע' },
  { value: 'IDEA', label: 'רעיון' },
];

const STATUS_BADGE: Record<
  FeedbackStatusValue,
  { label: string; tone: 'neutral' | 'info' | 'partial' | 'present' | 'absent' }
> = {
  OPEN: { label: 'התקבלה', tone: 'neutral' },
  IN_PROGRESS: { label: 'בטיפול', tone: 'info' },
  NEEDS_INFO: { label: 'יש שאלה אלייך', tone: 'partial' },
  DONE: { label: 'טופלה', tone: 'present' },
  WONT_DO: { label: 'לא תטופל', tone: 'absent' },
};

const MAX_FILES = 8;
const MAX_RECORDING_MS = 3 * 60_000;
/** What the API stores as-is; anything else (an iPad HEIC) is re-encoded first. */
const STORED_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
/** Marks the widget's own DOM, so pick mode never selects the widget itself. */
const UI_ATTR = 'data-feedback-ui';

/**
 * An attachment and what it is for. A recording is either a replacement sound
 * for the app or a spoken note; the developer needs to know which before
 * opening it, and the file name is what carries that through to the inbox.
 */
interface Attachment {
  file: File;
  audioRole?: 'for-app' | 'voice-note';
}

export function FeedbackWidget({
  app,
  client,
  pageContext,
}: {
  app: 'web' | 'admin';
  client: FeedbackClient;
  /** What the URL doesn't say, e.g. the admin's active tab. */
  pageContext?: string;
}) {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [tab, setTab] = useState<'new' | 'mine'>('new');

  const [kind, setKind] = useState<FeedbackKindValue>('CHANGE');
  const [body, setBody] = useState('');
  const [target, setTarget] = useState<PickedTarget | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [screen, setScreen] = useState<ReturnType<
    typeof snapshotScreen
  > | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [notes, setNotes] = useState<FeedbackNote[] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // The API sleeps on Render's free plan, so the first call after a quiet
  // spell can fail while it wakes. A failure is retried with backoff, and
  // again whenever the tab comes back into view; only an explicit "disabled"
  // from the setting is final.
  useEffect(() => {
    let cancelled = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const check = () => {
      if (settled || cancelled) return;
      clearTimeout(timer);
      client
        .enabled()
        .then((r) => {
          if (cancelled) return;
          settled = true;
          setEnabled(r.enabled);
        })
        .catch(() => {
          if (cancelled) return;
          attempt += 1;
          timer = setTimeout(check, Math.min(5_000 * attempt, 60_000));
        });
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') check();
    };

    check();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [client]);

  const loadNotes = useCallback(() => {
    client
      .mine()
      .then(setNotes)
      .catch(() => setNotes([]));
  }, [client]);

  // Loaded once up front so the button can show that a question is waiting.
  useEffect(() => {
    if (enabled) loadNotes();
  }, [enabled, loadNotes]);

  const close = useCallback(() => setOpen(false), []);

  if (!enabled) return null;

  const questions = notes?.filter((n) => n.status === 'NEEDS_INFO').length ?? 0;

  function addFiles(list: Iterable<File>) {
    const accepted = [...list]
      .filter((f) => f.type.startsWith('image/') || f.type.startsWith('audio/'))
      .map<Attachment>((file) =>
        file.type.startsWith('audio/')
          ? { file, audioRole: 'for-app' }
          : { file },
      );
    setAttachments((current) => [...current, ...accepted].slice(0, MAX_FILES));
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = [...event.clipboardData.files];
    if (pasted.some((f) => f.type.startsWith('image/'))) {
      event.preventDefault();
      addFiles(pasted);
    }
  }

  async function submit() {
    setSending(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('app', app);
      form.append('kind', kind);
      form.append('body', body);
      form.append(
        'pageUrl',
        location.pathname + location.search + location.hash,
      );
      if (document.title) form.append('pageTitle', document.title);
      if (pageContext) form.append('pageContext', pageContext);
      form.append(
        'viewport',
        `${window.innerWidth}×${window.innerHeight}@${window.devicePixelRatio}`,
      );
      if (target) form.append('target', JSON.stringify(target));
      if (screen) form.append('screen', JSON.stringify(screen));
      let audioIndex = 0;
      for (const { file, audioRole } of attachments) {
        if (audioRole) {
          audioIndex += 1;
          const ext = file.name.includes('.')
            ? file.name.split('.').pop()
            : 'audio';
          form.append('files', file, `${audioRole}-${audioIndex}.${ext}`);
        } else {
          form.append('files', await shrinkImage(file), file.name);
        }
      }
      await client.submit(form);
      setBody('');
      setTarget(null);
      setAttachments([]);
      setKind('CHANGE');
      setOpen(false);
      setToast('ההערה נשלחה, תודה!');
      loadNotes();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'השליחה נכשלה');
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <button
        type="button"
        {...{ [UI_ATTR]: '' }}
        onClick={() => {
          // Captured on open: once the dialog is up nothing else plays, and
          // the screen behind it is the one she is commenting on.
          setScreen(snapshotScreen());
          setTab(questions ? 'mine' : 'new');
          setOpen(true);
        }}
        aria-label="הערה למפתחת"
        className={cn(
          'fixed bottom-4 end-4 z-40 inline-flex size-12 items-center justify-center rounded-full',
          'border border-glass-border bg-card text-primary shadow-float opacity-80 transition-opacity hover:opacity-100',
          (open || picking) && 'hidden',
        )}
      >
        <CommentIcon className="size-6" />
        {questions > 0 && (
          <span className="absolute -top-1 -end-1 flex size-5 items-center justify-center rounded-full bg-partial text-xs font-semibold text-background">
            {questions}
          </span>
        )}
      </button>

      <Dialog
        open={open}
        onClose={close}
        title="הערה על המסך הזה"
        description="מה לשנות, להוסיף או לתקן? כתובת הדף ומה שהוצג בו נשמרים אוטומטית."
        size="lg"
        footer={
          tab === 'new' ? (
            <>
              <Button variant="ghost" onClick={close}>
                ביטול
              </Button>
              <Button
                onClick={submit}
                loading={sending}
                disabled={!body.trim() && attachments.length === 0}
              >
                שליחה
              </Button>
            </>
          ) : undefined
        }
      >
        <div {...{ [UI_ATTR]: '' }} className="flex flex-col gap-4">
          <Tabs
            value={tab}
            onChange={(next) => {
              setTab(next);
              if (next === 'mine') loadNotes();
            }}
            tabs={[
              { value: 'new', label: 'הערה חדשה' },
              { value: 'mine', label: 'ההערות שלי', count: notes?.length },
            ]}
          />

          {tab === 'new' ? (
            <>
              <FilterChips
                options={KIND_OPTIONS}
                value={kind}
                onChange={setKind}
              />

              <Textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                onPaste={onPaste}
                rows={5}
                maxLength={5000}
                placeholder="לדוגמה: הכפתור הזה צריך להיות גדול יותר, ובצבע של התמונה המצורפת"
              />

              {screen?.info.subdomainName && (
                <p className="text-xs text-muted-foreground">
                  ההערה תשויך ל: {String(screen.info.subdomainName)}
                  {screen.sounds.length > 0 &&
                    ` · ${screen.sounds.length} צלילים שהושמעו לאחרונה נשמרים איתה`}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setOpen(false);
                    setPicking(true);
                  }}
                >
                  <CrosshairIcon className="size-4" />
                  {target ? 'סימון מחדש על המסך' : 'סימון על המסך'}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={attachments.length >= MAX_FILES}
                  onClick={() => fileInput.current?.click()}
                >
                  <ImageIcon className="size-4" />
                  תמונות / קבצי שמע
                </Button>
                <Recorder
                  disabled={attachments.length >= MAX_FILES}
                  onRecorded={(file) =>
                    setAttachments((all) =>
                      [...all, { file, audioRole: 'for-app' as const }].slice(
                        0,
                        MAX_FILES,
                      ),
                    )
                  }
                  onError={setError}
                />
                <input
                  ref={fileInput}
                  type="file"
                  accept="image/*,audio/*"
                  multiple
                  hidden
                  onChange={(e) => {
                    if (e.target.files) addFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
              </div>

              {target && (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-secondary/50 px-3 py-2 text-sm">
                  <span className="min-w-0 truncate">
                    <span className="text-muted-foreground">סומן: </span>
                    {target.text || `<${target.tag}>`}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setTarget(null)}
                  >
                    הסרה
                  </Button>
                </div>
              )}

              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {attachments.map((att, index) => {
                    const remove = () =>
                      setAttachments((all) =>
                        all.filter((_, i) => i !== index),
                      );
                    return att.audioRole ? (
                      <AudioChip
                        key={`${att.file.name}-${index}`}
                        file={att.file}
                        role={att.audioRole}
                        onRole={(audioRole) =>
                          setAttachments((all) =>
                            all.map((a, i) =>
                              i === index ? { ...a, audioRole } : a,
                            ),
                          )
                        }
                        onRemove={remove}
                      />
                    ) : (
                      <Thumb
                        key={`${att.file.name}-${index}`}
                        file={att.file}
                        onRemove={remove}
                      />
                    );
                  })}
                </div>
              )}

              {error && <p className="text-sm text-destructive">{error}</p>}
            </>
          ) : (
            <NotesList notes={notes} client={client} onChanged={loadNotes} />
          )}
        </div>
      </Dialog>

      {picking && (
        <ElementPicker
          onCancel={() => {
            setPicking(false);
            setOpen(true);
          }}
          onPick={(picked) => {
            setTarget(picked);
            setPicking(false);
            setTab('new');
            setOpen(true);
          }}
        />
      )}

      {toast && (
        <Toast message={toast} tone="present" onDone={() => setToast(null)} />
      )}
    </>
  );
}

/* ── Notes and replies ───────────────────────────────────────────────────── */

function NotesList({
  notes,
  client,
  onChanged,
}: {
  notes: FeedbackNote[] | null;
  client: FeedbackClient;
  onChanged: () => void;
}) {
  if (!notes) return <p className="text-sm text-muted-foreground">טוען…</p>;
  if (notes.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">עדיין לא נשלחו הערות.</p>
    );
  }
  return (
    <ul className="flex flex-col gap-3">
      {notes.map((note) => (
        <NoteRow
          key={note.id}
          note={note}
          client={client}
          onChanged={onChanged}
        />
      ))}
    </ul>
  );
}

function NoteRow({
  note,
  client,
  onChanged,
}: {
  note: FeedbackNote;
  client: FeedbackClient;
  onChanged: () => void;
}) {
  const [replying, setReplying] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const status = STATUS_BADGE[note.status];
  // A question is answered here; a "done" that isn't is reopened here — either
  // way the reply stays attached to the note instead of becoming a new one.
  const replyLabel =
    note.status === 'NEEDS_INFO'
      ? 'תשובה'
      : note.status === 'DONE' || note.status === 'WONT_DO'
        ? 'עדיין לא תקין?'
        : 'הוספה להערה';

  async function send() {
    setBusy(true);
    try {
      await client.reply(note.id, text);
      setText('');
      setReplying(false);
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <li
      className={cn(
        'rounded-xl border px-3 py-2.5 text-sm',
        note.status === 'NEEDS_INFO'
          ? 'border-partial bg-partial-soft'
          : 'border-border',
      )}
    >
      <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge tone={status.tone} dot>
          {status.label}
        </Badge>
        <span dir="ltr">{note.pageContext ?? note.pageUrl}</span>
        <span>{new Date(note.createdAt).toLocaleDateString('he-IL')}</span>
        {note.attachmentCount > 0 && (
          <span>· {note.attachmentCount} קבצים</span>
        )}
      </div>
      <p className="whitespace-pre-wrap">{note.body}</p>
      {note.thread.map((entry, index) => (
        <p
          key={index}
          className={cn(
            'mt-2 whitespace-pre-wrap border-s-2 ps-2',
            entry.from === 'dev'
              ? 'border-primary/40 text-muted-foreground'
              : 'border-border',
          )}
        >
          <span className="text-xs font-medium">
            {entry.from === 'dev' ? 'מהפיתוח: ' : 'את: '}
          </span>
          {entry.text}
        </p>
      ))}
      {replying ? (
        <div className="mt-2 flex flex-col gap-2">
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            maxLength={5000}
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setReplying(false)}
            >
              ביטול
            </Button>
            <Button
              size="sm"
              onClick={send}
              loading={busy}
              disabled={!text.trim()}
            >
              שליחה
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-1 flex justify-end">
          <Button variant="ghost" size="sm" onClick={() => setReplying(true)}>
            {replyLabel}
          </Button>
        </div>
      )}
    </li>
  );
}

/* ── Attachments ─────────────────────────────────────────────────────────── */

function Thumb({ file, onRemove }: { file: File; onRemove: () => void }) {
  const src = useObjectUrl(file);
  return (
    <div className="relative size-20 overflow-hidden rounded-lg border border-border bg-secondary">
      {src && (
        <img src={src} alt={file.name} className="size-full object-cover" />
      )}
      <RemoveButton label={file.name} onRemove={onRemove} />
    </div>
  );
}

function AudioChip({
  file,
  role,
  onRole,
  onRemove,
}: {
  file: File;
  role: 'for-app' | 'voice-note';
  onRole: (role: 'for-app' | 'voice-note') => void;
  onRemove: () => void;
}) {
  const src = useObjectUrl(file);
  return (
    <div className="relative flex w-full flex-col gap-2 rounded-lg border border-border bg-secondary/50 p-2 pe-9 sm:w-auto">
      {src && <audio src={src} controls className="h-9 max-w-full" />}
      <FilterChips
        value={role}
        onChange={onRole}
        options={[
          { value: 'for-app', label: 'צליל חדש לאפליקציה' },
          { value: 'voice-note', label: 'הסבר בקול' },
        ]}
      />
      <RemoveButton label={file.name} onRemove={onRemove} />
    </div>
  );
}

function RemoveButton({
  label,
  onRemove,
}: {
  label: string;
  onRemove: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onRemove}
      aria-label={`הסרת ${label}`}
      className="absolute top-1 end-1 flex size-6 items-center justify-center rounded-full bg-foreground/70 text-sm text-background"
    >
      ×
    </button>
  );
}

function useObjectUrl(file: File): string | undefined {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return src;
}

/**
 * Microphone recording. Safari records AAC in an MP4 container, Chrome Opus in
 * WebM; whichever the browser picks is kept as-is, and converting it for use
 * in a game is the developer's job, not hers.
 */
function Recorder({
  disabled,
  onRecorded,
  onError,
}: {
  disabled: boolean;
  onRecorded: (file: File) => void;
  onError: (message: string) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);

  useEffect(() => {
    if (!recording) return;
    const started = Date.now();
    const timer = setInterval(() => {
      const ms = Date.now() - started;
      setElapsed(Math.floor(ms / 1000));
      if (ms >= MAX_RECORDING_MS) stopRecording();
    }, 250);
    return () => clearInterval(timer);
  }, [recording]);

  // Leaving the dialog mid-recording must release the microphone; the take is
  // still handed up, so closing the dialog doesn't lose it.
  useEffect(() => () => stopRecording(), []);

  function stopRecording() {
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
  }

  if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices)
    return null;

  async function start() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = () => {
        for (const track of stream.getTracks()) track.stop();
        recorderRef.current = null;
        setRecording(false);
        const type = (
          recorder.mimeType ||
          chunks[0]?.type ||
          'audio/webm'
        ).split(';')[0]!;
        const ext =
          type.includes('mp4') || type.includes('aac')
            ? 'm4a'
            : type.split('/')[1];
        if (chunks.length) {
          onRecorded(new File(chunks, `recording.${ext}`, { type }));
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setElapsed(0);
      setRecording(true);
    } catch {
      onError('אין גישה למיקרופון. יש לאשר גישה בהגדרות הדפדפן ולנסות שוב.');
    }
  }

  return recording ? (
    <Button variant="danger" size="sm" onClick={stopRecording}>
      <span
        className="size-2 animate-pulse rounded-full bg-current"
        aria-hidden
      />
      עצירה · {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}
    </Button>
  ) : (
    <Button variant="secondary" size="sm" disabled={disabled} onClick={start}>
      <MicIcon />
      הקלטה
    </Button>
  );
}

function MicIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="size-4"
    >
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </svg>
  );
}

/* ── Pick mode ───────────────────────────────────────────────────────────── */

/**
 * "Point at it" mode. The first tap highlights; a confirm button commits, so a
 * finger on an iPad can correct itself before anything is recorded. While
 * active, every pointer event on the page is swallowed in the capture phase,
 * ahead of React's root listener, so tapping a button marks it instead of
 * pressing it.
 */
function ElementPicker({
  onPick,
  onCancel,
}: {
  onPick: (target: PickedTarget) => void;
  onCancel: () => void;
}) {
  const [hovered, setHovered] = useState<Element | null>(null);
  const [chosen, setChosen] = useState<Element | null>(null);
  const [, forceRender] = useState(0);

  useEffect(() => {
    const isOwn = (event: Event) =>
      event.target instanceof Element &&
      event.target.closest(`[${UI_ATTR}]`) !== null;

    const swallow = (event: Event) => {
      if (isOwn(event)) return;
      // Touch events are only stopped, never cancelled: cancelling a touchend
      // stops iOS from synthesising the click that does the picking.
      if (!event.type.startsWith('touch')) event.preventDefault();
      event.stopPropagation();
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || isOwn(event)) return;
      setHovered(
        meaningfulAncestor(
          document.elementFromPoint(event.clientX, event.clientY),
        ),
      );
    };
    const onClick = (event: MouseEvent) => {
      if (isOwn(event)) return;
      swallow(event);
      setChosen(
        meaningfulAncestor(
          document.elementFromPoint(event.clientX, event.clientY),
        ),
      );
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    // The highlight is drawn from a viewport rect; keep it on the element.
    const onScroll = () => forceRender((n) => n + 1);

    const swallowed = [
      'pointerdown',
      'pointerup',
      'mousedown',
      'mouseup',
      'touchstart',
      'touchend',
    ];
    for (const type of swallowed) window.addEventListener(type, swallow, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      for (const type of swallowed)
        window.removeEventListener(type, swallow, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [onCancel]);

  const shown = chosen ?? hovered;
  const rect = shown?.getBoundingClientRect();

  return createPortal(
    <>
      {rect && (
        <div
          aria-hidden
          className="pointer-events-none fixed z-[60] rounded-md border-2 border-primary bg-primary/10"
          // Physical left/top: getBoundingClientRect is physical, not logical.
          style={{
            left: rect.left - 3,
            top: rect.top - 3,
            width: rect.width + 6,
            height: rect.height + 6,
          }}
        />
      )}
      <div
        {...{ [UI_ATTR]: '' }}
        className="fixed inset-x-0 top-0 z-[61] flex flex-wrap items-center justify-center gap-3 bg-foreground/90 px-4 py-3 text-sm text-background shadow-float"
      >
        <span>
          {chosen
            ? `נבחר: ${describe(chosen).text || `<${describe(chosen).tag}>`}`
            : 'געי בחלק של המסך שעליו ההערה'}
        </span>
        {chosen && (
          <Button size="sm" onClick={() => onPick(describe(chosen))}>
            זה, אישור
          </Button>
        )}
        <Button size="sm" variant="secondary" onClick={onCancel}>
          ביטול
        </Button>
      </div>
    </>,
    document.body,
  );
}

const MEANINGFUL =
  'button, a, input, select, textarea, label, img, svg, h1, h2, h3, h4, li, tr, th, td, [role], [data-testid]';

/** A tap lands on the deepest node — usually a span inside the thing she meant. */
function meaningfulAncestor(el: Element | null): Element | null {
  if (!el || el === document.body || el === document.documentElement)
    return null;
  return el.closest(MEANINGFUL) ?? el;
}

function describe(el: Element): PickedTarget {
  const r = el.getBoundingClientRect();
  return {
    selector: selectorOf(el),
    tag: el.tagName.toLowerCase(),
    text: textOf(el).slice(0, 300),
    rect: { x: r.x, y: r.y, width: r.width, height: r.height },
  };
}

function textOf(el: Element): string {
  const label =
    el.getAttribute('aria-label') ??
    (el instanceof HTMLImageElement
      ? el.alt || el.src.split('/').pop()
      : null) ??
    (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
      ? el.placeholder
      : null);
  const text = label || (el as HTMLElement).innerText || el.textContent || '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * A readable path to the element, not a guaranteed-unique one: Tailwind class
 * lists are noise, so only plain-word classes and ids are kept. Its job is to
 * point a developer at the right component, alongside the tapped text.
 */
function selectorOf(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node !== document.body && parts.length < 6) {
    let part = node.tagName.toLowerCase();
    if (node.id) {
      parts.unshift(`${part}#${node.id}`);
      break;
    }
    const testId = node.getAttribute('data-testid');
    if (testId) part += `[data-testid="${testId}"]`;
    const classes = [...node.classList].filter(
      (c) => /^[a-z][a-z0-9-]*$/i.test(c) && c.length > 3,
    );
    if (classes.length) part += '.' + classes.slice(0, 2).join('.');
    const parent: Element | null = node.parentElement;
    if (parent) {
      const sameTag = [...parent.children].filter(
        (c) => c.tagName === node!.tagName,
      );
      if (sameTag.length > 1)
        part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
    }
    parts.unshift(part);
    node = parent;
  }
  return parts.join(' > ');
}

/**
 * iPad screenshots are 2–6MB PNGs. Re-encoded as a ≤2000px JPEG they are a few
 * hundred KB, which matters on kindergarten WiFi. GIFs are left alone (they may
 * be animated), and so is anything the browser cannot decode — the API then
 * names the type it refused.
 */
async function shrinkImage(file: File): Promise<Blob> {
  const storable = STORED_TYPES.includes(file.type);
  if (file.type === 'image/gif' || (storable && file.size < 400 * 1024))
    return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((done) =>
      canvas.toBlob(done, 'image/jpeg', 0.85),
    );
    return blob && (blob.size < file.size || !storable) ? blob : file;
  } catch {
    return file;
  }
}
