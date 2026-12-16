-- Client feedback: what the screen showed, and the reply thread. Additive only.
ALTER TABLE "ClientFeedback" ADD COLUMN "screen" JSONB;
ALTER TABLE "ClientFeedback" ADD COLUMN "thread" JSONB NOT NULL DEFAULT '[]';
