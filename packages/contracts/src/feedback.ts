import { z } from 'zod';

/**
 * Client feedback during development.
 *
 * The client reviews the live system and leaves notes on the exact screen they
 * are about: the page, optionally the element she tapped, free text and
 * screenshots. They are pulled into the repo by `pnpm --filter @kga/api feedback
 * pull` so a developer (or Claude) can work through them, and the status and
 * reply written back are what she sees next to her own notes.
 */

export const FeedbackKindSchema = z.enum(['BUG', 'CHANGE', 'CONTENT', 'IDEA']);
export type FeedbackKind = z.infer<typeof FeedbackKindSchema>;

export const FeedbackStatusSchema = z.enum([
  'OPEN',
  'IN_PROGRESS',
  'NEEDS_INFO',
  'DONE',
  'WONT_DO',
]);
export type FeedbackStatus = z.infer<typeof FeedbackStatusSchema>;

/** The element she tapped in "point at it" mode — enough to find it in code. */
export const FeedbackTargetSchema = z.object({
  selector: z.string().max(500),
  tag: z.string().max(40),
  text: z.string().max(300),
  /** Viewport-relative box at the moment of the tap, in CSS pixels. */
  rect: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }),
});
export type FeedbackTarget = z.infer<typeof FeedbackTargetSchema>;

/** What the screen was showing when she opened the widget, and what had just played. */
export const FeedbackScreenSchema = z.object({
  info: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  sounds: z
    .array(z.object({ what: z.string().max(500), secondsAgo: z.number() }))
    .max(10),
});
export type FeedbackScreen = z.infer<typeof FeedbackScreenSchema>;

/** A nested value sent as a JSON string — multipart has no nested values. */
function jsonField<T extends z.ZodType>(schema: T, message: string) {
  return z
    .string()
    .optional()
    .transform((raw, ctx): z.infer<T> | undefined => {
      if (!raw) return undefined;
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        json = undefined;
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        ctx.addIssue({ code: 'custom', message });
        return z.NEVER;
      }
      return parsed.data;
    });
}

/**
 * The non-file fields of the multipart POST. `body` may be empty when the
 * note is carried by its attachments (a recording, a screenshot) — the
 * server checks that at least one of them is there.
 */
export const CreateFeedbackSchema = z.object({
  app: z.enum(['web', 'admin']),
  kind: FeedbackKindSchema,
  body: z.string().trim().max(5000),
  pageUrl: z.string().max(1000),
  pageTitle: z.string().max(300).optional(),
  /** What the URL alone doesn't say — the admin switches tabs without changing it. */
  pageContext: z.string().max(300).optional(),
  viewport: z.string().max(40).optional(),
  target: jsonField(FeedbackTargetSchema, 'Invalid target'),
  screen: jsonField(FeedbackScreenSchema, 'Invalid screen'),
});
export type CreateFeedback = z.infer<typeof CreateFeedbackSchema>;

/**
 * The conversation under a note: replies from the developer (written by the
 * feedback script) and from her (answering a question, or reopening a note
 * that isn't fixed after all).
 */
export const FeedbackThreadEntrySchema = z.object({
  from: z.enum(['client', 'dev']),
  text: z.string(),
  at: z.iso.datetime(),
});
export type FeedbackThreadEntry = z.infer<typeof FeedbackThreadEntrySchema>;

export const ReplyFeedbackSchema = z.object({
  text: z.string().trim().min(1).max(5000),
});
export type ReplyFeedback = z.infer<typeof ReplyFeedbackSchema>;

export const FeedbackItemSchema = z.object({
  id: z.uuid(),
  kind: FeedbackKindSchema,
  status: FeedbackStatusSchema,
  body: z.string(),
  pageUrl: z.string(),
  pageContext: z.string().nullable(),
  attachmentCount: z.number().int(),
  thread: z.array(FeedbackThreadEntrySchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type FeedbackItem = z.infer<typeof FeedbackItemSchema>;
