import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Environment } from '../../../common/config/environment';
import { ApplicationError } from '../../../common/errors/application.error';
import type { AuthenticatedActor } from '../../../common/types/request.types';
import { whatsappSender } from '../../../common/whatsapp/whatsapp-settings';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import { AuthorizationService } from '../../memberships/application/authorization.service';
import { Permission } from '../../memberships/domain/permission';
import { QrCodeService } from './qr-code.service';
import { GuestAccessWindowService } from '../../guest-access/application/guest-access-window.service';
import { EventMutationPolicyService } from '../../events/domain/event-mutation-policy.service';
import { queueGuestInvitations } from './queue-guest-invitations';
import { queueWhatsAppInvitations, WHATSAPP_INVITATION } from '../../whatsapp/whatsapp-jobs';

@Injectable()
export class InvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AuthorizationService,
    private readonly outbox: OutboxService,
    private readonly qr: QrCodeService,
    private readonly config: ConfigService<Environment, true>,
    private readonly accessWindow: GuestAccessWindowService,
    private readonly policy: EventMutationPolicyService,
  ) {}

  async list(actor: AuthenticatedActor, eventId: string) {
    const event = await this.authorize(actor, eventId, Permission.INVITATION_READ);
    const sender = whatsappSender(this.config);
    const invitations = await this.prisma.invitation.findMany({
      where: { eventId: event.id },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        status: true,
        type: true,
        expiresAt: true,
        sentAt: true,
        acceptedAt: true,
        revokedAt: true,
        failureCode: true,
        guest: { select: { id: true, fullName: true, email: true, whatsappNumber: true } },
        ...(sender ? {
          whatsappDeliveries: {
            where: { senderId: sender.id, kind: WHATSAPP_INVITATION },
            orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, status: true, recipient: true },
          },
        } : {}),
      },
    });
    const failed = invitations.flatMap(({ whatsappDeliveries }) =>
      whatsappDeliveries?.filter(d => d.status === 'FAILED').map(d => d.id) ?? []);
    const retrying = new Set(failed.length ? (await this.prisma.backgroundJob.findMany({
      where: { id: { in: failed }, status: { in: ['PENDING', 'RUNNING'] } }, select: { id: true },
    })).map(job => job.id) : []);
    const items = invitations.map(({ guest, whatsappDeliveries, ...invitation }) => {
      const delivery = whatsappDeliveries?.[0];
      const status = delivery && retrying.has(delivery.id) ? 'SENDING' : delivery?.status;
      return {
        ...invitation,
        guest: guest && { id: guest.id, fullName: guest.fullName, email: guest.email },
        whatsappStatus: delivery && delivery.recipient === guest?.whatsappNumber ? status : null,
      };
    });
    return {
      items,
      whatsappAvailable: Boolean(sender),
      summary: Object.fromEntries(
        ['PENDING', 'QUEUED', 'SENT', 'FAILED', 'REVOKED', 'ACCEPTED'].map((status) => [
          status,
          items.filter((item) => item.status === status).length,
        ]),
      ),
    };
  }

  async generalAccess(actor: AuthenticatedActor, eventId: string) {
    const event = await this.authorize(actor, eventId, Permission.INVITATION_READ);
    if (event.status !== 'PUBLISHED')
      throw new ApplicationError(
        400,
        'EVENT_NOT_PUBLISHED',
        'Publish the event before sharing guest access.',
      );
    const url = `${this.config.get('PUBLIC_APP_URL', { infer: true })}/e/${event.slug}`;
    return { url, qrSvg: await this.qr.toSvg(url) };
  }

  async send(actor: AuthenticatedActor, requestId: string, eventId: string, guestIds?: string[]) {
    const event = await this.authorize(actor, eventId, Permission.INVITATION_SEND);
    if (event.status !== 'PUBLISHED')
      throw new ApplicationError(
        400,
        'EVENT_NOT_PUBLISHED',
        'Publish the event before sending invitations.',
      );
    const queued = await this.prisma.$transaction(async (transaction) => {
      const guestCount = await transaction.guest.count({ where: { eventId } });
      if (guestCount === 0)
        throw new ApplicationError(
          400,
          'GUEST_LIST_EMPTY',
          'Add guests before sending invitations.',
        );
      const count = await queueGuestInvitations(
        transaction, event, this.accessWindow.closesAt(event), this.outbox,
        guestIds, whatsappSender(this.config),
      );
      if (count === 0) return 0;
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: event.clientId,
          eventId,
          action: 'INVITATIONS_REQUESTED',
          entityType: 'Event',
          entityId: eventId,
          requestId,
          metadata: { count },
        },
      });
      return count;
    }, { timeout: 30_000 });
    return { queued };
  }

  async resendGuest(actor: AuthenticatedActor, requestId: string, eventId: string, guestId: string) {
    const event = await this.authorize(actor, eventId, Permission.INVITATION_SEND);
    if (event.status !== 'PUBLISHED')
      throw new ApplicationError(400, 'EVENT_NOT_PUBLISHED', 'Publish the event before sending invitations.');
    return this.prisma.$transaction(async (transaction) => {
      const guest = await transaction.guest.findFirst({ where: { id: guestId, eventId }, select: { id: true } });
      if (!guest) throw new ApplicationError(404, 'GUEST_NOT_FOUND', 'Guest not found.');
      const active = await transaction.invitation.findFirst({
        where: { eventId, guestId, status: { in: ['QUEUED', 'ACCEPTED'] } },
        select: { status: true },
      });
      if (active?.status === 'ACCEPTED')
        throw new ApplicationError(409, 'INVITATION_ACCEPTED', 'This guest has already accepted an invitation.');
      if (active?.status === 'QUEUED') return { queued: 0 };
      await transaction.invitation.updateMany({
        where: { eventId, guestId, status: 'SENT' },
        data: { status: 'REVOKED', revokedAt: new Date(), tokenHash: null, tokenEncrypted: null },
      });
      const queued = await queueGuestInvitations(
        transaction, event, this.accessWindow.closesAt(event), this.outbox, [guestId], whatsappSender(this.config),
      );
      if (queued) await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId, clientId: event.clientId, eventId,
          action: 'INVITATION_RESENT', entityType: 'Guest', entityId: guestId,
          requestId, metadata: { queued },
        },
      });
      return { queued };
    }, { timeout: 30_000 });
  }

  async sendWhatsApp(actor: AuthenticatedActor, requestId: string, eventId: string, guestIds?: string[]) {
    const event = await this.authorize(actor, eventId, Permission.INVITATION_SEND);
    this.accessWindow.assertActive(event);
    const sender = whatsappSender(this.config);
    if (!sender) throw new ApplicationError(503, 'WHATSAPP_DISABLED', 'WhatsApp messaging is unavailable.');
    return this.prisma.$transaction(async (transaction) => {
      const validInvitation = {
        type: 'PERSONALIZED' as const, status: { not: 'REVOKED' as const },
        revokedAt: null, expiresAt: { gt: new Date() },
      };
      const guests = await transaction.guest.findMany({
        where: {
          eventId,
          ...(guestIds ? { id: { in: guestIds } } : {}),
          whatsappNumber: sender.recipients ? { in: [...sender.recipients] } : { not: null },
          invitations: { some: validInvitation },
        },
        select: {
          whatsappNumber: true,
          invitations: { where: validInvitation, orderBy: { createdAt: 'desc' }, take: 1, select: { id: true } },
        },
      });
      const candidates = guests.flatMap(({ invitations, whatsappNumber }) =>
        invitations.map(({ id }) => ({ id, whatsappNumber })));
      let queued = 0;
      for (let offset = 0; offset < candidates.length; offset += 1_000)
        queued += await queueWhatsAppInvitations(transaction, event, sender, candidates.slice(offset, offset + 1_000), true);
      if (queued) await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId, clientId: event.clientId, eventId,
          action: 'WHATSAPP_INVITATIONS_REQUESTED', entityType: 'Event', entityId: eventId,
          requestId, metadata: { count: queued },
        },
      });
      return { queued };
    }, { timeout: 30_000 });
  }

  async revoke(
    actor: AuthenticatedActor,
    requestId: string,
    eventId: string,
    invitationId: string,
  ) {
    const event = await this.authorize(actor, eventId, Permission.INVITATION_REVOKE);
    const invitation = await this.prisma.invitation.findFirst({
      where: { id: invitationId, eventId },
    });
    if (!invitation)
      throw new ApplicationError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');
    const revoked = await this.prisma.invitation.update({
      where: { id: invitationId },
      data: { status: 'REVOKED', revokedAt: new Date(), tokenHash: null, tokenEncrypted: null },
    });
    await this.prisma.guestSession.updateMany({
      where: { eventId, guestId: invitation.guestId ?? undefined, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.prisma.auditLog.create({
      data: {
        actorUserId: actor.userId,
        clientId: event.clientId,
        eventId,
        action: 'INVITATION_REVOKED',
        entityType: 'Invitation',
        entityId: invitationId,
        requestId,
      },
    });
    return { id: revoked.id, status: revoked.status };
  }

  private async authorize(actor: AuthenticatedActor, eventId: string, permission: Permission) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, clientId: true, slug: true, status: true, startAt: true, endAt: true, createdByUserId: true },
    });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    if (permission === Permission.INVITATION_READ) this.authorization.assert(actor, event.clientId, Permission.EVENT_READ);
    else this.policy.assertMutable(actor, event, permission);
    return event;
  }
}
