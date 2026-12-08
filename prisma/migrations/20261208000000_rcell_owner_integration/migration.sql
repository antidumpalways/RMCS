-- CreateTable
CREATE TABLE "RcellBinding" (
    "id" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "storeId" TEXT NOT NULL,
    "scopes" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "RcellBinding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RcellNonce" (
    "nonce" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RcellNonce_pkey" PRIMARY KEY ("nonce")
);

-- CreateIndex
CREATE UNIQUE INDEX "RcellBinding_subject_key" ON "RcellBinding"("subject");

-- CreateIndex
CREATE INDEX "RcellBinding_userId_idx" ON "RcellBinding"("userId");

-- CreateIndex
CREATE INDEX "RcellNonce_subject_createdAt_idx" ON "RcellNonce"("subject", "createdAt");

-- CreateIndex
CREATE INDEX "RcellNonce_expiresAt_idx" ON "RcellNonce"("expiresAt");

-- AddForeignKey
ALTER TABLE "RcellBinding" ADD CONSTRAINT "RcellBinding_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

