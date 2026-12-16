/**
 * Client feedback, from the developer's side.
 *
 *   pnpm --filter @kga/api feedback pull [--all]
 *     Writes every open note to docs/feedback/INBOX.md and downloads its
 *     screenshots and recordings next to it. `--all` includes closed notes too.
 *
 *   pnpm --filter @kga/api feedback status <id> <STATUS> ["reply to the client"]
 *     STATUS is OPEN | IN_PROGRESS | NEEDS_INFO | DONE | WONT_DO. The reply is
 *     added to the note's thread, which the client sees under her note in the
 *     app; for NEEDS_INFO it is the question. <id> may be the 8-character
 *     prefix shown in the inbox.
 *
 * docs/feedback/ is gitignored: screenshots of the live system can show
 * children's names.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient, type ClientFeedback } from '@prisma/client';
import {
  FeedbackScreenSchema,
  FeedbackStatusSchema,
  FeedbackTargetSchema,
  FeedbackThreadEntrySchema,
} from '@kga/contracts';
import { z } from 'zod';
import { S3CompatibleStorage } from '../src/media/s3-compatible.storage.js';

const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = resolve(API_DIR, '../../docs/feedback');

try {
  process.loadEnvFile(join(API_DIR, '.env'));
} catch {
  // No .env — rely on the environment as given.
}

const KIND_LABEL: Record<string, string> = {
  BUG: 'bug',
  CHANGE: 'change request',
  CONTENT: 'content / images / audio',
  IDEA: 'idea',
};

/** The widget names each recording by what she said it is for. */
const AUDIO_ROLE: Record<string, string> = {
  'for-app': 'NEW SOUND for the app — use this file',
  'voice-note': 'VOICE NOTE — her spoken explanation',
};

interface Attachment {
  key: string;
  name: string;
  mimeType: string;
}

const threadOf = (value: unknown) => {
  const parsed = z.array(FeedbackThreadEntrySchema).safeParse(value);
  return parsed.success ? parsed.data : [];
};

function storage(): S3CompatibleStorage | null {
  const env = process.env;
  if (
    env.STORAGE_DRIVER === 'b2' &&
    env.B2_KEY_ID &&
    env.B2_APPLICATION_KEY &&
    env.B2_BUCKET &&
    env.B2_REGION
  ) {
    return new S3CompatibleStorage({
      host: `s3.${env.B2_REGION}.backblazeb2.com`,
      region: env.B2_REGION,
      accessKeyId: env.B2_KEY_ID,
      secretAccessKey: env.B2_APPLICATION_KEY,
      bucket: env.B2_BUCKET,
    });
  }
  if (
    env.STORAGE_DRIVER === 'r2' &&
    env.R2_ACCOUNT_ID &&
    env.R2_ACCESS_KEY_ID &&
    env.R2_SECRET_ACCESS_KEY &&
    env.R2_BUCKET
  ) {
    return new S3CompatibleStorage({
      host: `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      region: 'auto',
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      bucket: env.R2_BUCKET,
    });
  }
  return null;
}

async function download(
  store: S3CompatibleStorage,
  key: string,
  path: string,
): Promise<void> {
  const { body } = await store.get(key);
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
  await writeFile(path, Buffer.concat(chunks));
}

const shortId = (id: string) => id.slice(0, 8);

async function pull(prisma: PrismaClient, all: boolean): Promise<void> {
  const rows = await prisma.clientFeedback.findMany({
    where: all ? {} : { status: { in: ['OPEN', 'IN_PROGRESS', 'NEEDS_INFO'] } },
    orderBy: { createdAt: 'asc' },
  });
  const store = storage();

  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const sections: string[] = [];
  for (const row of rows) sections.push(await renderItem(prisma, row, store));

  const counts = new Map<string, number>();
  for (const row of rows)
    counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  const summary = [...counts]
    .map(([status, n]) => `${status}: ${n}`)
    .join(', ');

  const header = [
    '# Client feedback inbox',
    '',
    `Pulled ${new Date().toISOString()} · ${rows.length} notes${summary ? ` (${summary})` : ''}`,
    '',
    'Each note has its id, the page it was left on, what the screen was showing, the',
    'element the client tapped (if any), sounds that had just played, and her files.',
    'Notes she reopened or answered show her reply last in the thread.',
    'Once handled, record it — the reply is shown to her in the app:',
    '',
    '    pnpm --filter @kga/api feedback status <id> DONE "<what changed, in Hebrew>"',
    '    pnpm --filter @kga/api feedback status <id> NEEDS_INFO "<the question, in Hebrew>"',
    '',
  ].join('\n');

  await writeFile(
    join(OUT_DIR, 'INBOX.md'),
    header + '\n' + sections.join('\n---\n\n'),
    'utf8',
  );
  console.log(`${rows.length} notes → ${join(OUT_DIR, 'INBOX.md')}`);
  if (
    !store &&
    rows.some((r) => (r.attachments as unknown as Attachment[]).length)
  ) {
    console.warn(
      'No object-storage credentials in the environment; files were not downloaded.',
    );
  }
}

/**
 * The screen as she saw it, resolved against the DB: the subdomain's current
 * name, game type and bands, and each recently played sound matched to its
 * asset-library name where it has one.
 */
async function renderScreen(
  prisma: PrismaClient,
  raw: unknown,
): Promise<string[]> {
  const parsed = FeedbackScreenSchema.safeParse(raw);
  if (!parsed.success) return [];
  const { info, sounds } = parsed.data;
  const lines: string[] = [];

  const subdomainId =
    typeof info.subdomainId === 'string' ? info.subdomainId : null;
  if (subdomainId) {
    const sub = await prisma.subdomain.findUnique({
      where: { id: subdomainId },
      select: {
        name: true,
        gameType: true,
        ageGroups: true,
        level: true,
        domain: { select: { name: true } },
      },
    });
    lines.push(
      sub
        ? `- **Subdomain:** ${sub.name} (\`${subdomainId}\`) · ${sub.domain.name} · ${sub.gameType} · ${sub.ageGroups.join('/')} · level ${sub.level}`
        : `- **Subdomain:** ${info.subdomainName ?? '?'} (\`${subdomainId}\`, no longer in the DB)`,
    );
  }
  const rest = Object.entries(info).filter(
    ([k]) => k !== 'subdomainId' && k !== 'subdomainName',
  );
  if (rest.length)
    lines.push(
      `- **Screen:** ${rest.map(([k, v]) => `${k}=${v}`).join(' · ')}`,
    );

  if (sounds.length) {
    const urls = sounds
      .map((s) => s.what)
      .filter((w) => w.startsWith('/') || w.startsWith('http'));
    const assets = urls.length
      ? await prisma.mediaAsset.findMany({
          where: { url: { in: urls } },
          select: { url: true, originalName: true },
        })
      : [];
    const nameOf = new Map(assets.map((a) => [a.url, a.originalName]));
    lines.push('- **Sounds just before she opened the note** (newest first):');
    for (const s of sounds) {
      const name = nameOf.get(s.what);
      lines.push(
        `  - ${s.secondsAgo}s ago: \`${s.what}\`${name ? ` (library: ${name})` : ''}`,
      );
    }
  }
  return lines;
}

async function renderItem(
  prisma: PrismaClient,
  row: ClientFeedback,
  store: S3CompatibleStorage | null,
): Promise<string> {
  const lines = [
    `## ${shortId(row.id)} · ${KIND_LABEL[row.kind] ?? row.kind} · ${row.status}`,
    '',
    `- **id:** \`${row.id}\``,
    `- **From:** ${row.authorName} · ${row.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    `- **App:** ${row.app === 'admin' ? 'admin console (apps/admin)' : 'teacher app (apps/web)'}`,
    `- **Page:** \`${row.pageUrl}\`` +
      (row.pageTitle ? ` — ${row.pageTitle}` : ''),
  ];
  if (row.pageContext) lines.push(`- **Context:** ${row.pageContext}`);
  lines.push(...(await renderScreen(prisma, row.screen)));
  if (row.viewport) {
    lines.push(
      `- **Device:** ${row.viewport}${row.userAgent ? ` · ${row.userAgent}` : ''}`,
    );
  }

  const target = FeedbackTargetSchema.safeParse(row.target);
  if (target.success) {
    const t = target.data;
    lines.push(
      `- **Element tapped:** \`<${t.tag}>\` "${t.text}"`,
      `  - selector: \`${t.selector}\``,
      `  - box: x=${Math.round(t.rect.x)} y=${Math.round(t.rect.y)} ${Math.round(t.rect.width)}×${Math.round(t.rect.height)}`,
    );
  }

  lines.push(
    '',
    row.body.trim()
      ? '> ' + row.body.trim().replace(/\n/g, '\n> ')
      : '> (no text — see the files)',
    '',
  );

  const thread = threadOf(row.thread);
  if (thread.length) {
    lines.push('**Thread:**', '');
    for (const entry of thread) {
      lines.push(
        `- **${entry.from === 'dev' ? 'Us' : 'Client'}** (${entry.at.slice(0, 16).replace('T', ' ')}): ${entry.text}`,
      );
    }
    lines.push('');
  }

  const attachments = row.attachments as unknown as Attachment[];
  if (attachments.length) {
    const dir = join(OUT_DIR, shortId(row.id));
    await mkdir(dir, { recursive: true });
    for (const [index, att] of attachments.entries()) {
      const isAudio = att.mimeType.startsWith('audio/');
      const role = isAudio
        ? AUDIO_ROLE[att.name.split('-').slice(0, -1).join('-')]
        : undefined;
      const label = isAudio
        ? `🔊 ${role ?? 'audio file she attached'}`
        : att.name;
      const file = isAudio
        ? `${index + 1}-${att.name}`
        : `${index + 1}.${att.key.split('.').pop()}`;
      if (store) {
        try {
          await download(store, att.key, join(dir, file));
          lines.push(
            isAudio
              ? `- ${label}: [${file}](${shortId(row.id)}/${file})`
              : `![${label}](${shortId(row.id)}/${file})`,
          );
          continue;
        } catch (err) {
          console.warn(
            `Could not download ${att.key}: ${(err as Error).message}`,
          );
        }
      }
      lines.push(`- (not downloaded) ${label} — \`${att.key}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function setStatus(
  prisma: PrismaClient,
  idArg: string,
  statusArg: string,
  reply?: string,
) {
  const status = FeedbackStatusSchema.parse(statusArg.toUpperCase());
  const matches = await prisma.clientFeedback.findMany({
    where: { id: { startsWith: idArg } },
    select: { id: true, thread: true },
  });
  if (matches.length !== 1) {
    throw new Error(
      `${matches.length} notes match "${idArg}" — give more of the id.`,
    );
  }
  const match = matches[0]!;
  const closed = status === 'DONE' || status === 'WONT_DO';
  const row = await prisma.clientFeedback.update({
    where: { id: match.id },
    data: {
      status,
      resolvedAt: closed ? new Date() : null,
      ...(reply && {
        resolution: reply,
        thread: [
          ...threadOf(match.thread),
          { from: 'dev', text: reply, at: new Date().toISOString() },
        ],
      }),
    },
  });
  console.log(`${shortId(row.id)} → ${row.status}${reply ? `: ${reply}` : ''}`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const prisma = new PrismaClient();
  try {
    if (command === 'pull') await pull(prisma, args.includes('--all'));
    else if (command === 'status' && args[0] && args[1]) {
      await setStatus(prisma, args[0], args[1], args[2]);
    } else {
      console.error(
        'Usage: feedback pull [--all] | feedback status <id> <STATUS> ["reply"]',
      );
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
