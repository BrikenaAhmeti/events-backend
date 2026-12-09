import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { BackgroundJob, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PinoLogger } from 'nestjs-pino';
import type { Environment } from '../../common/config/environment';
import { FieldEncryptionService } from '../../common/security/field-encryption.service';
import { RateLimitService } from '../../common/security/rate-limit.service';
import { whatsappSender, type WhatsAppSender } from '../../common/whatsapp/whatsapp-settings';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { JobQueue } from '../../infrastructure/jobs/job-queue';
import { ConciergeService } from '../concierge/application/concierge.service';
import { GuestAccessWindowService } from '../guest-access/application/guest-access-window.service';
import { QrCodeService } from '../invitations/application/qr-code.service';
import { WhatsAppApiError, WhatsAppCloudClient } from './whatsapp-cloud.client';
import {
  acceptedWhatsAppStatuses, WHATSAPP_EVENT_UPDATE, WHATSAPP_INVITATION, WHATSAPP_REPLY,
  type WhatsAppInvitationJob, type WhatsAppReplyJob, type WhatsAppUpdateJob,
} from './whatsapp-jobs';
import { invitationTemplateBody, updateTemplateBody } from './whatsapp-templates';

const replyWindowMs = 24 * 60 * 60 * 1000;

@Injectable()
export class WhatsAppWorker implements OnModuleInit, OnModuleDestroy {
  private readonly workerId = `whatsapp-${randomUUID()}`;
  private running = false;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobQueue,
    private readonly cloud: WhatsAppCloudClient,
    private readonly config: ConfigService<Environment, true>,
    private readonly qr: QrCodeService,
    private readonly access: GuestAccessWindowService,
    private readonly concierge: ConciergeService,
    private readonly encryption: FieldEncryptionService,
    private readonly rateLimits: RateLimitService,
    private readonly logger: PinoLogger,
  ) {}

  onModuleInit(): void {
    if (process.env.VERCEL || !whatsappSender(this.config)) return;
    this.timer = setInterval(() => void this.tick().catch((error: unknown) => this.log(error)), 3_000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<boolean> {
    const sender = whatsappSender(this.config);
    if (!sender || this.running) return false;
    this.running = true;
    try {
      const scope = { path: ['senderId'], equals: sender.id };
      const job = (await this.jobs.claim(WHATSAPP_REPLY, this.workerId, scope))
        ?? (await this.jobs.claim(WHATSAPP_EVENT_UPDATE, this.workerId, scope))
        ?? (await this.jobs.claim(WHATSAPP_INVITATION, this.workerId, scope));
      if (!job) return false;
      try {
        await this.process(job, sender);
        await this.jobs.complete(job.id);
      } catch (error) {
        await this.jobs.fail(job, error);
        this.log(error, job.id);
      }
      return true;
    } finally {
      this.running = false;
    }
  }

  private async process(job: BackgroundJob, sender: WhatsAppSender): Promise<void> {
    const payload = job.payload as WhatsAppInvitationJob | WhatsAppUpdateJob | WhatsAppReplyJob;
    if (payload.senderId !== sender.id) return;
    const existing = await this.prisma.whatsAppDelivery.findUnique({ where: { id: job.id } });
    if (existing && (existing.status !== 'FAILED' || existing.messageId)) return;
    if ('encryptedText' in payload) {
      await this.reply(job, sender, payload);
    } else if (!sender.recipients || sender.recipients.has(payload.recipient)) {
      await this.sendTemplate(job, payload);
    }
  }

  private async sendTemplate(job: BackgroundJob, payload: WhatsAppInvitationJob | WhatsAppUpdateJob) {
    const update = 'changes' in payload ? payload : null;
    const invitation = await this.loadInvitation(payload.invitationId);
    if (!invitation?.guest || !this.canNotify(invitation, payload.recipient, update?.cancelled ?? false)) return;
    const delivery = {
      id: job.id, kind: job.type, senderId: payload.senderId,
      recipient: payload.recipient, invitationId: invitation.id,
    };
    const slug = encodeURIComponent(invitation.event.slug);
    const priorInvitation = await this.prisma.whatsAppDelivery.findFirst({
      where: {
        senderId: payload.senderId, recipient: payload.recipient, kind: WHATSAPP_INVITATION,
        status: { in: ['SENDING', ...acceptedWhatsAppStatuses] },
        invitation: { is: update ? { id: invitation.id } : {
          id: { not: invitation.id }, guestId: invitation.guest.id,
          revokedAt: null, status: { not: 'REVOKED' }, expiresAt: { gt: new Date() },
        } },
      },
      orderBy: { createdAt: 'desc' },
      select: { status: true },
    });
    let imageId: string | undefined;
    if (update) {
      if (!priorInvitation) return;
      if (priorInvitation.status === 'SENDING') throw new Error('WhatsAppInvitationAwaitingConfirmation');
    } else {
      if (priorInvitation) return;
      const appUrl = this.config.get('PUBLIC_APP_URL', { infer: true }).replace(/\/+$/, '');
      imageId = await this.cloud.uploadQrImage(payload.senderId, await this.qr.toPng(`${appUrl}/e/${slug}`));
    }
    const current = await this.loadInvitation(invitation.id);
    if (!current?.guest || !this.canNotify(current, payload.recipient, update?.cancelled ?? false)) return;
    const name = this.config.get(update ? 'WHATSAPP_UPDATE_TEMPLATE' : 'WHATSAPP_INVITATION_TEMPLATE', { infer: true });
    const guestName = current.guest.firstName?.trim() || current.guest.fullName;
    const body = update
      ? updateTemplateBody(guestName, current.event, update.changes)
      : invitationTemplateBody(guestName, current.event);
    await this.deliver(delivery, () => this.cloud.sendTemplate(delivery, {
      name, body, slug, imageId,
    }));
  }

  private loadInvitation(id: string) {
    return this.prisma.invitation.findUnique({
      where: { id },
      include: {
        guest: { select: { id: true, firstName: true, fullName: true, whatsappNumber: true } },
        event: { include: { client: { select: { name: true } } } },
      },
    });
  }

  private canNotify(
    invitation: NonNullable<Awaited<ReturnType<WhatsAppWorker['loadInvitation']>>>,
    recipient: string,
    cancelled: boolean,
  ): boolean {
    if (invitation.type !== 'PERSONALIZED' || invitation.guest?.whatsappNumber !== recipient ||
      !invitation.expiresAt || invitation.expiresAt <= new Date()) return false;
    return cancelled ? invitation.event.status === 'CANCELLED'
      : invitation.revokedAt === null && invitation.status !== 'REVOKED' && this.access.state(invitation.event) === 'ACTIVE';
  }

  private async reply(job: BackgroundJob, sender: WhatsAppSender, message: WhatsAppReplyJob): Promise<void> {
    const recipient = await this.numberForUser(sender, message.userId) ?? message.from;
    if (!recipient || (sender.recipients && !sender.recipients.has(recipient))) return;
    const text = this.encryption.decrypt(message.encryptedText);
    if (!text) return;
    const delivery = {
      id: job.id, kind: WHATSAPP_REPLY, senderId: sender.id, recipient, invitationId: null as string | null,
    };
    const respond = async (body: string) => {
      if (Date.now() - message.timestamp >= replyWindowMs) return;
      await this.deliver(delivery, () => this.cloud.sendReply(delivery, {
        body, messageId: message.messageId, userId: message.from === recipient ? undefined : message.userId,
      }));
    };
    if (/^(stop|unsubscribe|opt[ -]?out)[.!]?$/i.test(text)) {
      const result = await this.prisma.guest.updateMany({
        where: { whatsappNumber: recipient }, data: { whatsappNumber: null },
      });
      if (result.count) await respond('You’re unsubscribed from Feliam messages on WhatsApp.');
      return;
    }
    if (Date.now() - message.timestamp >= replyWindowMs) return;

    const identity = {
      senderId: sender.id, recipient, status: { in: acceptedWhatsAppStatuses },
      ...(message.userId ? { OR: [{ recipientUserId: null }, { recipientUserId: message.userId }] } : {}),
    };
    const quote = message.quotedId ? await this.prisma.whatsAppDelivery.findFirst({
      where: { ...identity, messageId: message.quotedId, invitationId: { not: null } },
      select: { invitationId: true },
    }) : null;
    const matchingInvitation: Prisma.InvitationWhereInput = {
      ...(quote?.invitationId ? { id: quote.invitationId } : {}),
      type: 'PERSONALIZED', revokedAt: null, status: { not: 'REVOKED' }, expiresAt: { gt: new Date() },
      whatsappDeliveries: { some: { ...identity, kind: WHATSAPP_INVITATION } },
    };
    const scope: Prisma.GuestWhereInput = {
      whatsappNumber: recipient,
      event: { status: 'PUBLISHED', startAt: { not: null }, endAt: { gt: new Date(Date.now() - this.access.gracePeriodMs) } },
      invitations: { some: matchingInvitation },
    };
    const guests = await this.prisma.guest.findMany({
      where: scope, take: 2,
      select: {
        id: true, eventId: true, event: { select: { organizerEmail: true } },
        invitations: { where: matchingInvitation, take: 1, orderBy: { createdAt: 'desc' }, select: { id: true } },
      },
    });
    if (!guests.length) return;
    this.rateLimits.assert(`whatsapp:${sender.id}:${recipient}`, 30, 60_000);
    const supportEmail = this.config.get('EMAIL_REPLY_TO', { infer: true });
    if (guests.length > 1 || (message.quotedId && !quote)) {
      await respond(`Please reply directly to the invitation for the event you mean. For help, email ${supportEmail}.`);
      return;
    }
    const [guest] = guests;
    const invitationId = guest.invitations[0]?.id;
    if (!invitationId) return;
    delivery.invitationId = invitationId;
    const contact = guest.event.organizerEmail ?? supportEmail;
    if (/^(help|support|human|contact( the)? organizer)[.!?]?$/i.test(text) || /(?:speak|talk) to (?:someone|a person|a human)/i.test(text)) {
      await respond(`You can reach the event team at ${contact}.`);
      return;
    }
    const sharingNumber = await this.prisma.guest.count({ where: { eventId: guest.eventId, whatsappNumber: recipient } });
    if (sharingNumber > 1) {
      await respond(`Please open your event page to ask your question, or email ${contact} for help.`);
      return;
    }
    const result = await this.concierge.askGuest({ guestId: guest.id, eventId: guest.eventId }, text, job.id)
      .catch((error: unknown) => {
        this.log(error, job.id);
        return null;
      });
    const stillEligible = await this.prisma.guest.count({
      where: { ...scope, id: guest.id, invitations: { some: { ...matchingInvitation, id: invitationId } } },
    });
    if (stillEligible) await respond(result?.message.content ?? `Please try again in a moment, or email ${contact} for help.`);
  }

  private async numberForUser(sender: WhatsAppSender, userId?: string): Promise<string | null> {
    if (!userId) return null;
    const contacts = await this.prisma.whatsAppDelivery.findMany({
      where: {
        senderId: sender.id, recipientUserId: userId,
        kind: WHATSAPP_INVITATION, status: { in: acceptedWhatsAppStatuses },
      },
      distinct: ['recipient'], select: { recipient: true }, take: 2,
    });
    return contacts.length === 1 ? contacts[0].recipient : null;
  }

  private async deliver(
    delivery: Prisma.WhatsAppDeliveryUncheckedCreateInput,
    send: () => Promise<{ messageId: string; userId?: string }>,
  ): Promise<void> {
    const claimed = await this.prisma.whatsAppDelivery.createMany({ data: [delivery], skipDuplicates: true });
    if (!claimed.count) {
      const retried = await this.prisma.whatsAppDelivery.updateMany({
        where: { id: delivery.id, status: 'FAILED', messageId: null },
        data: { status: 'SENDING' },
      });
      if (!retried.count) return;
    }
    try {
      const sent = await send();
      await this.prisma.whatsAppDelivery.updateMany({
        where: { id: delivery.id, status: 'SENDING' },
        data: { status: 'ACCEPTED', messageId: sent.messageId, recipientUserId: sent.userId },
      });
    } catch (error) {
      if (error instanceof WhatsAppApiError && error.rejected) {
        await this.prisma.whatsAppDelivery.updateMany({
          where: { id: delivery.id, status: 'SENDING' }, data: { status: 'FAILED' },
        });
      }
      throw error;
    }
  }

  private log(error: unknown, jobId?: string): void {
    this.logger.warn({ operation: 'whatsapp.send', jobId, error: error instanceof Error ? error.name : 'UnknownError' });
  }
}
