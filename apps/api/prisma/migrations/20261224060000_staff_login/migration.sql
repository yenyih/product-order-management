-- Staff log in with any letter case, so only one spelling is stored.
ALTER TABLE "User" ADD CONSTRAINT "User_email_check" CHECK ("email" = lower("email"));

CREATE TABLE "LoginFailure" (
  "id" UUID NOT NULL DEFAULT uuid_v7(),
  "emailHash" TEXT,
  "ip" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LoginFailure_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "LoginFailure_emailHash_createdAt_idx" ON "LoginFailure"("emailHash", "createdAt");
CREATE INDEX "LoginFailure_ip_createdAt_idx" ON "LoginFailure"("ip", "createdAt");
CREATE INDEX "LoginFailure_createdAt_idx" ON "LoginFailure"("createdAt");

-- The audit list of one member of staff. Without it, someone who did little means reading it all.
CREATE INDEX "AuditLog_actorId_createdAt_id_idx" ON "AuditLog"("actorId", "createdAt", "id");
