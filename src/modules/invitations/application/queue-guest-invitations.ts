import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { WhatsAppSender } from '../../../common/whatsapp/whatsapp-settings';
import type { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import { queueWhatsAppInvitations } from '../../whatsapp/whatsapp-jobs';

export async function queueGuestInvitations(
  transaction: Prisma.TransactionClient,
  event: { id: string; clientId: string },
  expiresAt: Date,
  outbox: OutboxService,
  guestIds?: string[],
  whatsapp?: WhatsAppSender | null,
): Promise<number> {
  await transaction.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${event.id}))`);
  const guests = await transaction.guest.findMany({
    where: {
      eventId: event.id,
      ...(guestIds ? { id: { in: guestIds } } : {}),
      invitations: { none: { status: { in: ['QUEUED', 'SENT', 'ACCEPTED'] } } },
    },
    select: { id: true, ...(whatsapp ? { whatsappNumber: true } : {}) },
  });
  for (let offset = 0; offset < guests.length; offset += 1_000) {
    const batch = guests.slice(offset, offset + 1_000);
    const invitations = batch.map((guest) => ({
      id: randomUUID(), eventId: event.id, guestId: guest.id, status: 'QUEUED' as const, expiresAt,
    }));
    await transaction.invitation.createMany({
      data: invitations,
    });
    await outbox.createMany(transaction, invitations.map((invitation) => ({
      type: 'INVITATION_SEND', aggregateId: invitation.id,
      clientId: event.clientId, eventId: event.id,
      payload: { invitationId: invitation.id },
    })));
    if (whatsapp) await queueWhatsAppInvitations(transaction, event, whatsapp, invitations.map(({ id }, index) => ({
      id, whatsappNumber: batch[index].whatsappNumber,
    })));
  }
  return guests.length;
}
