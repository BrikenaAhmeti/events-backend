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
import { chatCommand, eventLabel, eventSelection, notices, replyParts } from './whatsapp-chat';
import { whatsappText } from './whatsapp-text';
import { chatUpdateText, invitationTemplateBody, updateTemplateBody } from './whatsapp-templates';

type PendingChat = { language: string; choices?: string[]; selected?: string[]; sharedEventId?: string; question?: string };
const replyWindowMs = 24 * 60 * 60 * 1000;
const sharedReply = 'WHATSAPP_VERIFIED_SHARED_REPLY';
const continuation = 'WHATSAPP_REPLY_PART';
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
      await this.sendNotification(job, payload);
    }
  }

  private async sendNotification(job: BackgroundJob, payload: WhatsAppInvitationJob | WhatsAppUpdateJob) {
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
    const inChat = update && !update.cancelled && await this.hasOpenChat(payload);
    const current = await this.loadInvitation(invitation.id);
    if (!current?.guest || !this.canNotify(current, payload.recipient, update?.cancelled ?? false)) return;
    if (inChat && update) {
      // A standalone notice should not quote an unrelated guest question.
      const body = chatUpdateText(current.event.name, update.changes);
      return this.deliver(delivery, () => this.cloud.sendReply(delivery, { body }));
    }
    const name = this.config.get(update ? 'WHATSAPP_UPDATE_TEMPLATE' : 'WHATSAPP_INVITATION_TEMPLATE', { infer: true });
    const guestName = current.guest.firstName?.trim() || current.guest.fullName;
    const body = update
      ? updateTemplateBody(guestName, current.event, update.changes)
      : invitationTemplateBody(guestName, current.event);
    await this.deliver(delivery, () => this.cloud.sendTemplate(delivery, {
      name, body, invitation: !update,
    }));
  }

  private async hasOpenChat({ invitationId, senderId, recipient }: WhatsAppInvitationJob) {
    // An outbound invitation, delivery receipt or late retry never starts the
    // service window. Use the signed inbound timestamp from this chat's job.
    const last = await this.prisma.whatsAppDelivery.findFirst({
      where: {
        invitationId, senderId, recipient, kind: { in: [WHATSAPP_REPLY, sharedReply] },
        status: { in: acceptedWhatsAppStatuses }, createdAt: { gt: new Date(Date.now() - replyWindowMs) },
      },
      orderBy: { createdAt: 'desc' }, select: { id: true },
    });
    if (!last) return false;
    const job = await this.prisma.backgroundJob.findUnique({ where: { id: last.id }, select: { type: true, payload: true } });
    if (job?.type !== WHATSAPP_REPLY) return false;
    const message = job.payload as WhatsAppReplyJob;
    const age = Date.now() - message.timestamp;
    return message.senderId === senderId && age >= 0 && age < replyWindowMs - 60_000;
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
      for (const [index, part] of replyParts(whatsappText(body)).entries()) {
        if (Date.now() - message.timestamp >= replyWindowMs) return;
        const current = index ? { ...delivery, id: randomUUID(), kind: continuation } : delivery;
        await this.deliver(current, () => this.cloud.sendReply(current, {
          body: part, messageId: message.messageId,
          userId: message.from === recipient ? undefined : message.userId,
        }));
      }
    };
    const command = chatCommand(text);
    const detected = messageLanguage(text);
    let language = detected ?? 'en';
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
        id: true, eventId: true,
        event: { select: { id: true, name: true, startAt: true, timezone: true, venue: true, organizerEmail: true } },
        invitations: { where: matchingInvitation, orderBy: { createdAt: 'desc' }, select: { id: true } },
      },
    });
    const options = [...new Map(guests.map(({ event }) => [event.id, event])).values()];
    // An update can establish the context for a follow-up, but must never
    // interrupt a numbered event choice or replace the question being resumed.
    const selecting = command === 'start' || eventSelection(text, options, options.map(option => option.id))?.choiceOnly;
    const [quote, last] = await Promise.all([
      message.quotedId ? this.prisma.whatsAppDelivery.findFirst({
        where: { ...identity, messageId: message.quotedId }, select: { id: true, invitationId: true, kind: true },
      }) : null,
      this.prisma.whatsAppDelivery.findFirst({
        where: { ...identity, kind: { in: [
          WHATSAPP_REPLY, sharedReply, WHATSAPP_INVITATION, ...(selecting ? [] : [WHATSAPP_EVENT_UPDATE]),
        ] },
          createdAt: { gt: new Date(Date.now() - replyWindowMs) } },
        orderBy: { createdAt: 'desc' }, select: { id: true, invitationId: true, kind: true },
      }),
    ]);
    const support = this.config.get('EMAIL_REPLY_TO', { infer: true });
    const previous = last?.kind !== WHATSAPP_INVITATION ? last : null;
    const pending = previous && !previous.invitationId ? await this.pendingChat(previous.id) : undefined;
    const choice = eventSelection(text, options, pending?.choices);
    if (pending && (choice?.choiceOnly || !detected)) language = pending.language;
    const remember = async (state: PendingChat) => {
      await this.prisma.backgroundJob.update({
        where: { id: job.id }, data: { payload: { ...message, pending: state } },
      });
    };
    const offerChoices = async (question?: string) => {
      await remember({ language, choices: options.map(({ id }) => id), question });
      const list = options.map((option, index) => `${index + 1}. ${eventLabel(option)}`).join('\n');
      return `${await notice(options.length === 1 ? 'switch' : 'choose')}\n\n${list}`;
    };
    // A historical delivery can explain a closed chat, never grant access.
    // The 24-hour outbound reply window starts with the new inbound message.
    const inactive = async (invitationId?: string | null, eventId?: string) => {
      const sent = await this.prisma.whatsAppDelivery.findFirst({
        where: {
          ...identity, kind: WHATSAPP_INVITATION, invitationId: invitationId ?? undefined,
          invitation: { is: { eventId, type: 'PERSONALIZED', guest: { is: { whatsappNumber: recipient } } } },
        },
        orderBy: { createdAt: 'desc' },
        select: { invitation: { select: {
          id: true, event: { select: { status: true, startAt: true, endAt: true, organizerEmail: true } },
        } } },
      });
      if (!sent?.invitation) return;
      const { event, id } = sent.invitation;
      const state = this.access.state(event);
      const reason = state === 'ENDED' ? 'ended' : state === 'CANCELLED' ? 'cancelled' : 'inactive';
      if (!options.length) delivery.invitationId = id;
      const contact = reason === 'inactive' ? support : event.organizerEmail || support;
      const closing = [await notice(reason), contact].filter(Boolean).join('\n');
      await respond(options.length ? closing + '\n\n' + await offerChoices() : closing);
    };

    if (!guests.length) {
      if (!quote?.invitationId && choice?.ids.length === 1) return inactive(undefined, choice.ids[0]);
      return inactive(quote?.invitationId ?? last?.invitationId);
    }
    const guestFor = (id: string | null | undefined) =>
      guests.find(guest => guest.invitations.some(invitation => invitation.id === id));
    const quoted = guestFor(quote?.invitationId);
    if (quote?.invitationId && !quoted) return inactive(quote.invitationId);
    const recent = guestFor(previous?.invitationId);
    if (!quoted && !choice && !command && previous?.invitationId && !recent)
      return inactive(previous.invitationId);
    const selectedIds = quoted ? [quoted.eventId] : choice?.ids ??
      (pending?.choices ? undefined : pending?.selected ?? (recent ? [recent.eventId] : undefined)) ??
      (options.length === 1 ? [options[0].id] : []);
    const selected = selectedIds.flatMap(id => options.filter(option => option.id === id));
    if (selectedIds.length === 1 && !selected.length && command !== 'events')
      return inactive(undefined, selectedIds[0]);
    const question = command || choice?.choiceOnly || text.includes('@') ? undefined : message.encryptedText;
    if (command === 'events' || !selected.length || selected.length !== selectedIds.length) {
      // Prompt again if any selection has closed, instead of silently assigning
      // a different event to the same number or forwarding a private question.
      await respond(await offerChoices(command === 'events' ? undefined : question ?? pending?.question));
      return;
    }

    const resuming = (choice?.choiceOnly && pending?.choices && !quoted) ||
      (command === 'start' && quoted && (pending?.sharedEventId === quoted.eventId || pending?.choices?.includes(quoted.eventId)));
    const original = resuming && pending?.question ? this.encryption.decrypt(pending.question) : null;
    if (original && pending) language = pending.language;
    const multiple = selected.length > 1;
    // Treat a response to an old identity prompt as a greeting. Never forward
    // registration details to the model or use them to select another person.
    const greeting = !original && (command === 'start' || choice?.choiceOnly || /^[^@\n]{1,200},?\s*[^\s,]+@[^\s,]+$/.test(text));
    const targets = selected.map(event => {
      const candidates = guests.filter(guest => guest.eventId === event.id);
      const shared = candidates.length > 1;
      // Only a signed reply to a sent, personal invitation can disambiguate
      // a shared phone. Unsent guest records never trigger a second check.
      const invitationReply = quoted && quote?.kind === WHATSAPP_INVITATION ? quoted : undefined;
      const returning = previous?.kind === sharedReply && recent?.eventId === event.id &&
        (!quoted || quoted.id === recent.id) ? recent : undefined;
      const guest = shared ? invitationReply ?? returning : candidates[0];
      const invitationId = quoted && quoted.id === guest?.id ? quote?.invitationId : guest?.invitations[0]?.id;
      return { event, shared, guest, invitationId };
    });
    const first = targets[0];
    if (multiple) {
      await remember({ language, selected: selectedIds });
    } else if (!first.guest || !first.invitationId) {
      await remember({ language, sharedEventId: first.event.id, question: question ?? pending?.question });
      await respond(`${first.event.name}\n\n${await notice('shared')}`);
      return;
    } else {
      delivery.invitationId = first.invitationId;
      if (first.shared) delivery.kind = sharedReply;
    }

    const answer = async ({ event, guest, invitationId }: typeof first) => {
      if (!guest || !invitationId) return notice('shared');
      const contact = event.organizerEmail || support;
      if (command === 'help') return `${await notice('help')}\n${contact}`;
      if (greeting) return multiple ? '' : `${event.name}\n\n${await notice('welcome')}`;
      // Never combine event data, guest identities or histories in one model call.
      const result = await this.concierge.askGuest(
        { guestId: guest.id, eventId: event.id, whatsapp: true }, original ?? text, multiple ? randomUUID() : job.id,
      ).catch((error: unknown) => {
        this.log(error, job.id);
        return null;
      });
      return result?.message.content ?? `${await this.concierge.guestNotice(language, unavailableNotice)}\n${contact}`;
    };
    const answers: string[] = [];
    for (let offset = 0; offset < targets.length; offset += 4)
      answers.push(...await Promise.all(targets.slice(offset, offset + 4).map(answer)));
    const intro = multiple && greeting ? await notice('selected') : '';
    // Revalidate the entire set after the slowest answer. A new invitation,
    // cancellation, opt-out or expiry must never leak a different guest's answer.
    const valid = { ...matchingInvitation, expiresAt: { gt: new Date() } };
    const fresh = await this.prisma.guest.findMany({
      where: { eventId: { in: selectedIds }, whatsappNumber: recipient, event: activeEvent(), invitations: { some: valid } },
      select: { id: true, eventId: true, invitations: { where: valid, select: { id: true } } },
    });
    const sections = targets.flatMap(({ event, guest, invitationId, shared }, index) => {
      const current = fresh.filter(candidate => candidate.eventId === event.id);
      if (!current.length || (!shared && current.length !== 1)) return [];
      if (guest && !current.some(candidate => candidate.id === guest.id &&
        candidate.invitations.some(invitation => invitation.id === invitationId))) return [];
      return [multiple ? [eventLabel(event), answers[index]].filter(Boolean).join('\n') : answers[index]];
    });
    if (sections.length) await respond([intro, ...sections].filter(Boolean).join('\n\n'));
    else if (!multiple) await inactive(first.invitationId);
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
