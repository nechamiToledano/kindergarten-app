-- Client feedback during development. Additive only: a new table, nothing
-- existing is touched.
CREATE TABLE "ClientFeedback" (
    "id" TEXT NOT NULL,
    "authorId" TEXT,
    "authorName" TEXT NOT NULL,
    "app" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "body" TEXT NOT NULL,
    "pageUrl" TEXT NOT NULL,
    "pageTitle" TEXT,
    "pageContext" TEXT,
    "viewport" TEXT,
    "userAgent" TEXT,
    "target" JSONB,
    "attachments" JSONB NOT NULL DEFAULT '[]',
    "resolution" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientFeedback_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ClientFeedback_status_createdAt_idx" ON "ClientFeedback"("status", "createdAt");
CREATE INDEX "ClientFeedback_authorId_createdAt_idx" ON "ClientFeedback"("authorId", "createdAt");
