import type { Event, Prisma, WhatsAppDeliveryStatus } from '@prisma/client';
import type { WhatsAppSender } from '../../common/whatsapp/whatsapp-settings';
import type { OutboxService } from '../../infrastructure/jobs/outbox.service';
import type { GuestEventChange } from '../events/application/guest-event-updates';

export const WHATSAPP_INVITATION = 'WHATSAPP_INVITATION';
export const WHATSAPP_EVENT_UPDATE = 'WHATSAPP_EVENT_UPDATE';
export const WHATSAPP_REPLY = 'WHATSAPP_REPLY';
export const START_CHAT_PAYLOAD = 'feliam_start_chat';

export const acceptedWhatsAppStatuses: WhatsAppDeliveryStatus[] = ['ACCEPTED', 'DELIVERED', 'READ'];

export type WhatsAppInvitationJob = { invitationId: string; senderId: string; recipient: string };
export type WhatsAppUpdateJob = WhatsAppInvitationJob & { changes: GuestEventChange[]; cancelled: boolean };
export type WhatsAppReplyJob = {
  senderId: string;
  messageId: string;
  from?: string;
  userId?: string;
  quotedId?: string;
  timestamp: number;
  encryptedText: string;
};

export async function queueWhatsAppInvitations(
  transaction: Prisma.TransactionClient,
  event: { id: string; clientId: string },
  sender: WhatsAppSender,
  invitations: Array<{ id: string; whatsappNumber: string | null }>,
  retryFailed = false,
): Promise<number> {
  const data = invitations.flatMap(({ id, whatsappNumber }) => {
    if (!whatsappNumber || (sender.recipients && !sender.recipients.has(whatsappNumber))) return [];
    return [{
      type: WHATSAPP_INVITATION, clientId: event.clientId, eventId: event.id,
      idempotencyKey: `whatsapp-invitation:${sender.id}:${id}:${whatsappNumber}`,
      payload: { invitationId: id, senderId: sender.id, recipient: whatsappNumber },
    }];
  });
  if (!data.length) return 0;
  const created = await transaction.backgroundJob.createMany({ data, skipDuplicates: true });
  if (!retryFailed) return created.count;
  const retried = await transaction.backgroundJob.updateMany({
    where: { idempotencyKey: { in: data.map(({ idempotencyKey }) => idempotencyKey) }, status: 'FAILED' },
    data: { status: 'PENDING', attempts: 0, availableAt: new Date(), lastError: null },
  });
  return created.count + retried.count;
}

export async function queueWhatsAppEventUpdates(
  transaction: Prisma.TransactionClient,
  event: Pick<Event, 'id' | 'clientId'>,
  changes: GuestEventChange[],
  outbox: OutboxService,
  cancelled = false,
): Promise<void> {
  const deliveries = await transaction.whatsAppDelivery.findMany({
    where: {
      kind: WHATSAPP_INVITATION,
      status: { in: ['SENDING', ...acceptedWhatsAppStatuses] },
      invitation: { is: {
        eventId: event.id,
        revokedAt: null,
        status: { not: 'REVOKED' },
        expiresAt: { gt: new Date() },
        guest: { is: { whatsappNumber: { not: null } } },
      } },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      invitationId: true, senderId: true, recipient: true,
      invitation: { select: { guest: { select: { id: true, whatsappNumber: true } } } },
    },
  });
  const scheduled = new Set<string>();
  const entries: Prisma.OutboxEventCreateManyInput[] = [];
  for (const { invitationId, senderId, recipient, invitation } of deliveries) {
    if (!invitationId || invitation?.guest?.whatsappNumber !== recipient) continue;
    const key = `${senderId}:${invitation.guest.id}`;
    if (scheduled.has(key)) continue;
    scheduled.add(key);
    entries.push({
      type: WHATSAPP_EVENT_UPDATE, aggregateId: event.id, clientId: event.clientId, eventId: event.id,
      payload: { invitationId, senderId, recipient, changes, cancelled },
    });
  }
  for (let offset = 0; offset < entries.length; offset += 1_000)
    await outbox.createMany(transaction, entries.slice(offset, offset + 1_000));
}
