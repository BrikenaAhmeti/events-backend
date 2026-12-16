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
import { messageLanguage } from '../concierge/application/guest-chat-language';
import { unavailableNotice } from '../concierge/application/guest-notices';
import { ConciergeService } from '../concierge/application/concierge.service';
import { GuestAccessWindowService } from '../guest-access/application/guest-access-window.service';
import { WhatsAppApiError, WhatsAppCloudClient } from './whatsapp-cloud.client';
import {
  acceptedWhatsAppStatuses, WHATSAPP_EVENT_UPDATE, WHATSAPP_INVITATION, WHATSAPP_REPLY,
  type WhatsAppInvitationJob, type WhatsAppReplyJob, type WhatsAppUpdateJob,
} from './whatsapp-jobs';
import { chatCommand, eventLabel, namedEvent, normalizedText, notices, verifyGuest } from './whatsapp-chat';
import { whatsappText } from './whatsapp-text';
import { invitationTemplateBody, updateTemplateBody } from './whatsapp-templates';

type PendingChat = { language: string; choices?: string[]; verifyEventId?: string; question?: string };
const replyWindowMs = 24 * 60 * 60 * 1000;
const sharedReply = 'WHATSAPP_VERIFIED_SHARED_REPLY';
const templateRetryMs = 15 * 60_000;
const templateWaitMs = 24 * 60 * 60_000;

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
        // Only a definite template rejection can be deferred. Never resend
        // a request if Meta might already have accepted the message.
        if (error instanceof WhatsAppApiError && error.rejected && error.code === 132001 &&
          job.type !== WHATSAPP_REPLY && Date.now() - job.createdAt.getTime() < templateWaitMs) {
          await this.prisma.backgroundJob.update({
            where: { id: job.id },
            data: {
              status: 'PENDING', availableAt: new Date(Date.now() + templateRetryMs),
              attempts: { decrement: 1 }, lastError: error.name, lockedAt: null, lockedBy: null,
            },
          });
        } else {
          await this.jobs.fail(job, error);
        }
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
    if (update) {
      if (!priorInvitation) return;
      if (priorInvitation.status === 'SENDING') throw new Error('WhatsAppInvitationAwaitingConfirmation');
    } else if (priorInvitation) return;
    const current = await this.loadInvitation(invitation.id);
    if (!current?.guest || !this.canNotify(current, payload.recipient, update?.cancelled ?? false)) return;
    const name = this.config.get(update ? 'WHATSAPP_UPDATE_TEMPLATE' : 'WHATSAPP_INVITATION_TEMPLATE', { infer: true });
    const guestName = current.guest.firstName?.trim() || current.guest.fullName;
    const body = update
      ? updateTemplateBody(guestName, current.event, update.changes)
      : invitationTemplateBody(guestName, current.event);
    await this.deliver(delivery, () => this.cloud.sendTemplate(delivery, {
      name, body, invitation: !update,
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
    const knownNumber = await this.numberForUser(sender, message.userId);
    if (message.from && knownNumber && message.from !== knownNumber) return;
    const recipient = knownNumber ?? message.from;
    if (!recipient || (sender.recipients && !sender.recipients.has(recipient))) return;
    const text = this.encryption.decrypt(message.encryptedText);
    if (!text) return;
    const delivery = {
      id: job.id, kind: WHATSAPP_REPLY, senderId: sender.id, recipient, invitationId: null as string | null,
    };
    const respond = async (body: string) => {
      if (Date.now() - message.timestamp >= replyWindowMs) return;
      await this.deliver(delivery, () => this.cloud.sendReply(delivery, {
        body: whatsappText(body).slice(0, 4096), messageId: message.messageId,
        userId: message.from === recipient ? undefined : message.userId,
      }));
    };
    const command = chatCommand(text);
    let language = messageLanguage(text) ?? 'en';
    const notice = (key: keyof typeof notices) => this.concierge.guestNotice(language, notices[key]);
    if (command === 'stop') {
      const result = await this.prisma.guest.updateMany({
        where: { whatsappNumber: recipient }, data: { whatsappNumber: null },
      });
      if (result.count) await respond(await notice('stop'));
      return;
    }
    if (Date.now() - message.timestamp >= replyWindowMs) return;
    this.rateLimits.assert(`whatsapp:${sender.id}:${recipient}`, 30, 60_000);

    const identity = {
      senderId: sender.id, recipient, status: { in: acceptedWhatsAppStatuses },
      ...(message.userId ? { OR: [{ recipientUserId: null }, { recipientUserId: message.userId }] } : {}),
    };
    const matchingInvitation: Prisma.InvitationWhereInput = {
      type: 'PERSONALIZED', revokedAt: null, status: { not: 'REVOKED' }, expiresAt: { gt: new Date() },
      whatsappDeliveries: { some: { ...identity, kind: WHATSAPP_INVITATION } },
    };
    const activeEvent = () => ({
      status: 'PUBLISHED' as const, startAt: { not: null }, endAt: { gt: new Date(Date.now() - this.access.gracePeriodMs) },
    });
    // A signed inbound message proves control of the invited number. A quote,
    // button or event selection can only narrow this set, never grant access.
    const guests = await this.prisma.guest.findMany({
      where: { whatsappNumber: recipient, event: activeEvent(), invitations: { some: matchingInvitation } },
      orderBy: [{ event: { startAt: 'asc' } }, { eventId: 'asc' }],
      select: {
        id: true, eventId: true, fullName: true, normalizedEmail: true,
        event: { select: { id: true, name: true, startAt: true, timezone: true, organizerEmail: true } },
        invitations: { where: matchingInvitation, orderBy: { createdAt: 'desc' }, select: { id: true } },
      },
    });
    const [quote, last] = await Promise.all([
      message.quotedId ? this.prisma.whatsAppDelivery.findFirst({
        where: { ...identity, messageId: message.quotedId }, select: { id: true, invitationId: true },
      }) : null,
      this.prisma.whatsAppDelivery.findFirst({
        where: { ...identity, kind: { in: [WHATSAPP_REPLY, sharedReply, WHATSAPP_INVITATION] },
          createdAt: { gt: new Date(Date.now() - replyWindowMs) } },
        orderBy: { createdAt: 'desc' }, select: { id: true, invitationId: true, kind: true },
      }),
    ]);
    const support = this.config.get('EMAIL_REPLY_TO', { infer: true });
    const inactive = async () => respond(`${await notice('inactive')}\n${support}`);
    if (!guests.length) {
      if ((quote || last) && await this.prisma.guest.count({ where: { whatsappNumber: recipient } })) await inactive();
      return;
    }

    const previous = last?.kind !== WHATSAPP_INVITATION ? last : null;
    const pending = previous && !previous.invitationId && (!quote || quote.id === previous.id)
      ? await this.pendingChat(previous.id) : undefined;
    const options = [...new Map(guests.map(({ event }) => [event.id, event])).values()];
    const numbered = Boolean(pending?.choices) && /^\d{1,3}[.)]?$/.test(text);
    const named = namedEvent(text, options);
    const selection = numbered || (named && normalizedText(text) === normalizedText(named.name));
    const identityReply = /^[^@\n]{1,200},?\s+[^\s,]+@[^\s,]+$/.test(text) || Boolean(pending?.verifyEventId && text.includes('@'));
    if (pending && (selection || identityReply)) language = pending.language;

    const guestFor = (id: string | null | undefined) =>
      guests.find(guest => guest.invitations.some(invitation => invitation.id === id));
    const quoted = guestFor(quote?.invitationId);
    if (quote?.invitationId && !quoted) return inactive();
    const recent = guestFor(previous?.invitationId);
    const chosenId = numbered ? pending?.choices?.[parseInt(text, 10) - 1] : undefined;
    const selectedId = quoted?.eventId ?? named?.id ?? chosenId ?? pending?.verifyEventId ??
      (pending?.choices || message.quotedId ? undefined : recent?.eventId);
    const event = options.find(option => option.id === selectedId)
      ?? (!selectedId && options.length === 1 && !numbered ? options[0] : undefined);

    // Snapshot the order shown to this guest so a new or revoked invitation
    // cannot silently change what a number selects. Keep the question encrypted.
    const remember = async (state: PendingChat) => {
      await this.prisma.backgroundJob.update({
        where: { id: job.id }, data: { payload: { ...message, pending: state } },
      });
    };
    const question = command || selection || text.includes('@') || pending?.verifyEventId
      ? undefined : message.encryptedText;
    if (!event || command === 'events') {
      const choices = options.slice(0, 20);
      await remember({ language, choices: choices.map(({ id }) => id),
        question: command === 'events' ? undefined : question ?? pending?.question });
      const list = choices.map((option, index) => `${index + 1}. ${eventLabel(option)}`).join('\n');
      await respond(`${await notice('choose')}\n\n${list}`);
      return;
    }

    const contact = event.organizerEmail || support;
    const candidates = guests.filter(guest => guest.eventId === event.id);
    const sharing = await this.prisma.guest.count({ where: { eventId: event.id, whatsappNumber: recipient } }) > 1;
    let guest = quoted ?? candidates[0];
    let resume = selection && pending?.choices && !quoted ? pending.question : undefined;
    if (sharing) {
      // A reply from before this number was shared is not evidence that
      // a specific guest has passed the name and email check.
      const verifying = pending?.verifyEventId === event.id;
      const returning = previous?.kind === sharedReply && recent?.eventId === event.id &&
        (!quoted || quoted.id === recent.id);
      if (verifying || !returning || text.includes('@')) {
        if (text.includes('@')) this.rateLimits.assert(`whatsapp-verify:${sender.id}:${recipient}`, 8, 15 * 60_000);
        const confirmed = verifyGuest(text, candidates);
        if (!confirmed) {
          await remember({ language, verifyEventId: event.id, question: resume ?? pending?.question ?? question });
          const prompt = await notice(verifying || text.includes('@') ? 'retry' : 'verify');
          await respond(`${event.name}\n\n${prompt}\n\n${contact}`);
          return;
        }
        guest = confirmed;
        resume = verifying ? pending.question : undefined;
      } else {
        guest = recent;
      }
      delivery.kind = sharedReply;
    }
    const invitationId = quoted?.id === guest.id ? quote?.invitationId : guest.invitations[0]?.id;
    if (!invitationId) return;
    delivery.invitationId = invitationId;
    const original = resume ? this.encryption.decrypt(resume) : null;
    let body: string;
    if (command === 'help') {
      body = `${await notice('help')}\n${contact}`;
    } else if (!original && (command === 'start' || selection || identityReply || (sharing && text.includes('@')))) {
      body = `${event.name}\n\n${await notice('welcome')}`;
    } else {
      const result = await this.concierge.askGuest(
        { guestId: guest.id, eventId: event.id, whatsapp: true }, original ?? text, job.id,
      ).catch((error: unknown) => {
        this.log(error, job.id);
        return null;
      });
      body = result?.message.content ?? `${await this.concierge.guestNotice(language, unavailableNotice)}\n${contact}`;
    }
    const stillEligible = await this.prisma.guest.count({
      where: {
        id: guest.id, whatsappNumber: recipient, event: {
          ...activeEvent(),
          ...(!sharing && { guests: { none: { id: { not: guest.id }, whatsappNumber: recipient } } }),
        },
        invitations: { some: { ...matchingInvitation, id: invitationId, expiresAt: { gt: new Date() } } },
      },
    });
    if (stillEligible) await respond(body);
  }

  private async pendingChat(id: string) {
    const prior = await this.prisma.backgroundJob.findUnique({ where: { id }, select: { payload: true } });
    return (prior?.payload as { pending?: PendingChat } | null)?.pending;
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
