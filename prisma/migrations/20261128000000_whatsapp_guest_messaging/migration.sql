CREATE TYPE "WhatsAppDeliveryStatus" AS ENUM ('SENDING', 'ACCEPTED', 'DELIVERED', 'READ', 'FAILED');

ALTER TABLE "Guest" ADD COLUMN "whatsappNumber" TEXT;

CREATE TABLE "WhatsAppDelivery" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "recipientUserId" TEXT,
    "messageId" TEXT,
    "status" "WhatsAppDeliveryStatus" NOT NULL DEFAULT 'SENDING',
    "invitationId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppDelivery_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Guest_whatsappNumber_idx" ON "Guest"("whatsappNumber");
CREATE UNIQUE INDEX "WhatsAppDelivery_messageId_key" ON "WhatsAppDelivery"("messageId");
CREATE INDEX "WhatsAppDelivery_invitationId_senderId_kind_idx" ON "WhatsAppDelivery"("invitationId", "senderId", "kind");
CREATE INDEX "WhatsAppDelivery_senderId_recipientUserId_idx" ON "WhatsAppDelivery"("senderId", "recipientUserId");

ALTER TABLE "WhatsAppDelivery" ADD CONSTRAINT "WhatsAppDelivery_invitationId_fkey" FOREIGN KEY ("invitationId") REFERENCES "Invitation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WhatsAppDelivery" ENABLE ROW LEVEL SECURITY;
