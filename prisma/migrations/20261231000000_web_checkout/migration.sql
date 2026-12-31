-- Additive: one-time app -> website handoff and short website checkout session.
CREATE TABLE "WebCheckoutSession" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "handoffTokenHash" TEXT,
    "sessionTokenHash" TEXT,
    "planCode" TEXT,
    "platform" TEXT,
    "handoffExpiresAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "sessionExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebCheckoutSession_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WebCheckoutSession_handoffTokenHash_key" ON "WebCheckoutSession"("handoffTokenHash");
CREATE UNIQUE INDEX "WebCheckoutSession_sessionTokenHash_key" ON "WebCheckoutSession"("sessionTokenHash");
CREATE INDEX "WebCheckoutSession_userId_idx" ON "WebCheckoutSession"("userId");

ALTER TABLE "WebCheckoutSession" ADD CONSTRAINT "WebCheckoutSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "AppUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;
