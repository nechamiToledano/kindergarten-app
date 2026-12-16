---
name: client-feedback
description: Pull the client's notes left through the in-app feedback button, work through them, and write status and replies back. Use when asked to go over, handle or triage the client's feedback / הערות של הלקוחה.
---

# Client feedback

The client (Ruth) leaves notes from the floating "הערה" button in `apps/web` and `apps/admin`.
Each note is a row in `ClientFeedback` (live Neon DB) with the page URL, what the screen was
showing (`screen`: subdomain id and name, game type), the sounds that played in the 3 minutes
before she opened the note, the element she tapped (if any), free text, files under `feedback/`
in object storage (images and audio), and a `thread` of replies in both directions.

## 1. Pull

```sh
pnpm --filter @kga/api feedback pull
```

Writes `docs/feedback/INBOX.md` and downloads files into `docs/feedback/<id8>/`.
Read the inbox, then open every screenshot with Read: they often carry the actual
instruction (circled areas, her own artwork to use as an asset).

Audio comes in two kinds, labelled in the inbox:
- **NEW SOUND for the app**: a replacement asset. The sound to replace is usually the most
  recent entry under "Sounds just before she opened the note". Match it in the subdomain's
  `gameConfig` / `content.ts`. Safari records `.m4a` (AAC), and game audio uses mp3/wav/ogg.
  There is no ffmpeg on this machine, so ask the user to convert it, or to approve installing
  ffmpeg, before uploading it as an asset.
- **VOICE NOTE**: her spoken explanation. You can't listen to audio. If the note has no
  usable text, set it to NEEDS_INFO and ask her to write the main point in a sentence. Don't
  guess what she said.

`docs/feedback/` is gitignored on purpose; screenshots can show children's names, so never
commit them or copy them into the repo. Copy only an asset she explicitly sent for use.

## 2. Triage before touching code

Group the notes by screen and sort them into:

- **Clear UI and content changes**: do them.
- **Content changes to subdomains**: she may already have edited that content in the admin.
  Follow the "diff the live DB before any seed" rule in memory before running the seed.
- **Anything that changes the business model** (how assessment, rating or sessions behave, or
  what the product claims about a child): don't implement. Ask the user first, in one batch.
- **Unclear notes**: set them to `NEEDS_INFO` with a concrete question in Hebrew (step 4). She
  sees the question in the app.

Locate the code from the subdomain (when the note was left inside a game or the admin editor),
then the page URL (routes in `apps/web/src/App.tsx`; the admin uses the "Context" tab name),
then the tapped element's text and selector. The selector is a
readable hint, not a unique path. Search for the tapped text first.

## 3. Implement

Work as usual. Typecheck the packages you touched.

## 4. Write back

```sh
pnpm --filter @kga/api feedback status <id8> DONE "מה שונה, במשפט אחד"
pnpm --filter @kga/api feedback status <id8> NEEDS_INFO "השאלה אלייך"
pnpm --filter @kga/api feedback status <id8> WONT_DO "למה"
pnpm --filter @kga/api feedback status <id8> IN_PROGRESS
```

The reply is appended to the note's thread. If she answers a question or says a "done"
note isn't fixed, the note comes back as OPEN with her reply last in the thread. Read the
whole thread before acting.
Replies are written to her, in Hebrew, in plain language, using feminine second person.
Mark something `DONE` only once it is actually deployed, or say in the reply that it will be
visible after the next update. Ask the user before writing statuses, because those writes go to
the live DB and she sees them.

## 5. Report

Give the user a table: id · screen · what was asked · what was done / asked back.

Screens declare their context with `useFeedbackScreen({...})` from `@kga/ui`. Played sounds
are reported by `noteFeedbackSound` in `AudioUnlockProvider`. When a note arrives without
enough context from a screen, add the hook to that screen.

The `feedback.widget` system setting (admin → הגדרות מערכת) turns the button off for launch.
