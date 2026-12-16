import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import {
  CreateFeedbackSchema,
  FeedbackThreadEntrySchema,
  ReplyFeedbackSchema,
  type CreateFeedback,
  type FeedbackItem,
  type FeedbackKind,
  type FeedbackThreadEntry,
  type ReplyFeedback,
  type FeedbackStatus,
  type Principal,
} from '@kga/contracts';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { AuditService } from '../common/audit.service.js';
import { CurrentUser } from '../common/auth.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import {
  MediaModule,
  STORAGE_PORT,
  type StoragePort,
} from '../media/media.module.js';

/** Object-storage prefix for feedback files; the public media proxy refuses it. */
export const FEEDBACK_KEY_PREFIX = 'feedback/';

const MAX_FILES = 8;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
/**
 * Images and audio. Audio covers both what Safari records (AAC in MP4) and
 * what Chrome records (Opus in WebM), plus files she may pick from disk.
 */
const FILE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
};

/** `audio/webm;codecs=opus` → `audio/webm`. */
const baseType = (mimetype: string) =>
  mimetype.split(';')[0]!.trim().toLowerCase();

interface UploadedFileLike {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
}

export interface FeedbackAttachment {
  key: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

@Injectable()
export class FeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
  ) {}

  async enabled(): Promise<boolean> {
    return (await this.settings.get('feedback.widget')).enabled;
  }

  async create(
    principal: Principal,
    input: CreateFeedback,
    files: UploadedFileLike[],
    userAgent: string | undefined,
  ): Promise<FeedbackItem> {
    if (!(await this.enabled()))
      throw new ForbiddenException('Feedback is turned off');
    if (!input.body && files.length === 0) {
      throw new BadRequestException('A note needs text or an attachment');
    }
    for (const file of files) {
      if (!FILE_TYPES[baseType(file.mimetype)])
        throw new BadRequestException(`Unsupported type ${file.mimetype}`);
      if (file.size > MAX_FILE_BYTES) {
        throw new BadRequestException(
          `File exceeds ${MAX_FILE_BYTES / 1024 / 1024}MB`,
        );
      }
    }

    // Uploaded before the row exists: a failed upload leaves no row pointing
    // at a missing file, and an orphaned file under feedback/ costs nothing.
    const attachments: FeedbackAttachment[] = [];
    for (const [index, file] of files.entries()) {
      const mimeType = baseType(file.mimetype);
      const key = `${FEEDBACK_KEY_PREFIX}${randomUUID()}.${FILE_TYPES[mimeType]}`;
      await this.storage.put(key, file.buffer, mimeType);
      attachments.push({
        key,
        name: file.originalname || `file-${index + 1}`,
        mimeType,
        sizeBytes: file.size,
      });
    }

    const author = await this.prisma.user.findUnique({
      where: { id: principal.sub },
      select: { displayName: true },
    });
    const row = await this.prisma.clientFeedback.create({
      data: {
        authorId: principal.sub,
        authorName: author?.displayName ?? principal.sub,
        app: input.app,
        kind: input.kind,
        body: input.body,
        pageUrl: input.pageUrl,
        pageTitle: input.pageTitle ?? null,
        pageContext: input.pageContext ?? null,
        viewport: input.viewport ?? null,
        userAgent: userAgent?.slice(0, 300) ?? null,
        target: input.target ?? Prisma.JsonNull,
        screen: input.screen ?? Prisma.JsonNull,
        attachments: attachments as unknown as Prisma.InputJsonValue,
      },
    });
    await this.audit.record(
      principal.sub,
      'feedback.create',
      'ClientFeedback',
      row.id,
    );
    return toItem(row);
  }

  /**
   * Her reply under one of her own notes. Answering a question or saying a
   * "done" isn't done puts the note back in the inbox as OPEN.
   */
  async reply(
    principal: Principal,
    id: string,
    text: string,
  ): Promise<FeedbackItem> {
    const row = await this.prisma.clientFeedback.findUnique({ where: { id } });
    if (!row || row.authorId !== principal.sub) {
      throw new NotFoundException('Feedback not found');
    }
    const thread = [
      ...threadOf(row.thread),
      { from: 'client' as const, text, at: new Date().toISOString() },
    ];
    const updated = await this.prisma.clientFeedback.update({
      where: { id },
      data: { thread, status: 'OPEN', resolvedAt: null },
    });
    await this.audit.record(
      principal.sub,
      'feedback.reply',
      'ClientFeedback',
      id,
    );
    return toItem(updated);
  }

  /** The author's own notes, newest first — with the status and reply written back. */
  async mine(principal: Principal): Promise<FeedbackItem[]> {
    const rows = await this.prisma.clientFeedback.findMany({
      where: { authorId: principal.sub },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.map(toItem);
  }
}

export function threadOf(value: Prisma.JsonValue): FeedbackThreadEntry[] {
  const parsed = z.array(FeedbackThreadEntrySchema).safeParse(value);
  return parsed.success ? parsed.data : [];
}

function toItem(row: Prisma.ClientFeedbackGetPayload<object>): FeedbackItem {
  return {
    id: row.id,
    kind: row.kind as FeedbackKind,
    status: row.status as FeedbackStatus,
    body: row.body,
    pageUrl: row.pageUrl,
    pageContext: row.pageContext,
    attachmentCount: Array.isArray(row.attachments)
      ? row.attachments.length
      : 0,
    thread: threadOf(row.thread),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Open to every signed-in role: whoever is reviewing the system can leave a note. */
@Controller({ path: 'feedback', version: '1' })
class FeedbackController {
  constructor(private readonly feedback: FeedbackService) {}

  @Get('enabled')
  async enabled() {
    return { enabled: await this.feedback.enabled() };
  }

  @Get('mine')
  mine(@CurrentUser() principal: Principal) {
    return this.feedback.mine(principal);
  }

  @Post(':id/reply')
  reply(
    @CurrentUser() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodBody(ReplyFeedbackSchema)) body: ReplyFeedback,
  ) {
    return this.feedback.reply(principal, id, body.text);
  }

  @Post()
  @UseInterceptors(FilesInterceptor('files', MAX_FILES))
  create(
    @CurrentUser() principal: Principal,
    @Body(new ZodBody(CreateFeedbackSchema)) body: CreateFeedback,
    @UploadedFiles() files: UploadedFileLike[] | undefined,
    @Headers('user-agent') userAgent: string | undefined,
  ) {
    return this.feedback.create(principal, body, files ?? [], userAgent);
  }
}

@Module({
  imports: [MediaModule],
  controllers: [FeedbackController],
  providers: [FeedbackService],
})
export class FeedbackModule {}
