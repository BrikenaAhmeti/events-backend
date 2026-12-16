import {
  CommandHandler,
  type ICommandHandler,
  type IQueryHandler,
  QueryHandler,
} from '@nestjs/cqrs';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { Environment } from '../../../common/config/environment';
import { ApplicationError } from '../../../common/errors/application.error';
import { FieldEncryptionService } from '../../../common/security/field-encryption.service';
import { whatsappSender } from '../../../common/whatsapp/whatsapp-settings';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import { AuthorizationService } from '../../memberships/application/authorization.service';
import { Permission } from '../../memberships/domain/permission';
import { validChatGuests } from '../../guests/application/guest.contracts';
import { guestAccessClosesAt, GuestAccessWindowService } from '../../guest-access/application/guest-access-window.service';
import { queueGuestInvitations } from '../../invitations/application/queue-guest-invitations';
import { queueWhatsAppEventUpdates } from '../../whatsapp/whatsapp-jobs';
import { EventCompletenessService } from '../domain/event-completeness.service';
import { EventLifecycleService } from '../domain/event-lifecycle.service';
import { EventMutationPolicyService } from '../domain/event-mutation-policy.service';
import { eventDetailChanges, eventFactChanges, queueGuestEventUpdates, scheduleChanges } from './guest-event-updates';
import {
  AddScheduleItemCommand,
  CancelEventCommand,
  CreateEventDraftCommand,
  DeleteEventCommand,
  GetEventQuery,
  GetEventsQuery,
  PublishEventCommand,
  UpdateEventDetailsCommand,
} from './event.messages';

const eventInclude = {
  _count: { select: { guests: true, documents: true, invitations: true } },
  schedule: { orderBy: { startAt: 'asc' as const }, take: 50 },
  facts: { orderBy: { key: 'asc' as const }, take: 100 },
  client: { select: { id: true, name: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
};

const slugify = (value: string) =>
  `${value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}-${randomUUID().slice(0, 8)}`;

@CommandHandler(CreateEventDraftCommand)
export class CreateEventDraftHandler implements ICommandHandler<CreateEventDraftCommand> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AuthorizationService,
    private readonly completeness: EventCompletenessService,
    private readonly encryption: FieldEncryptionService,
  ) {}

  async execute({ actor, input, requestId }: CreateEventDraftCommand) {
    this.authorization.assert(actor, input.clientId, Permission.EVENT_CREATE);
    const { facts = [], schedule = [], setupSessionId, ...eventInput } = input;
    const projected = {
      ...eventInput,
      description: eventInput.description ?? null,
      destination: eventInput.destination ?? null,
      venue: eventInput.venue ?? null,
      venueAddress: eventInput.venueAddress ?? null,
      venueDetails: eventInput.venueDetails ?? null,
      restroomInformation: eventInput.restroomInformation ?? null,
      accessibilityInformation: eventInput.accessibilityInformation ?? null,
      startAt: eventInput.startAt ? new Date(eventInput.startAt) : null,
      endAt: eventInput.endAt ? new Date(eventInput.endAt) : null,
      timezone: eventInput.timezone ?? null,
      organizerName: eventInput.organizerName ?? null,
      organizerEmail: eventInput.organizerEmail ?? null,
    };
    const eventCompleteness = this.completeness.evaluate(projected, { requireFutureStart: true });
    if (!eventCompleteness.ready) {
      throw new ApplicationError(
        400,
        'EVENT_VALIDATION_FAILED',
        eventCompleteness.warnings.includes('startInPast')
          ? 'Choose a future start date and time before creating the event.'
          : 'Complete all mandatory event information before creating the event.',
        eventCompleteness,
      );
    }
    let setupGuests: ReturnType<typeof validChatGuests>['guests'] = [];
    if (setupSessionId) {
      const setup = await this.prisma.conversation.findFirst({
        where: {
          id: setupSessionId,
          clientId: input.clientId,
          userId: actor.userId,
          type: 'EVENT_SETUP',
          state: 'ACTIVE',
          eventId: null,
        },
        select: { id: true, draft: true },
      });
      if (!setup)
        throw new ApplicationError(
          409,
          'EVENT_SETUP_NOT_ACTIVE',
          'This setup conversation is no longer active. Start a new event setup.',
        );
      const stored = setup.draft;
      if (stored && typeof stored === 'object' && !Array.isArray(stored) &&
        'documentReviewPending' in stored && stored.documentReviewPending === true)
        throw new ApplicationError(
          409,
          'EVENT_DOCUMENT_REVIEW_REQUIRED',
          'Confirm or correct the details extracted from your documents before creating the event.',
        );
      const candidates = stored && typeof stored === 'object' && !Array.isArray(stored) &&
        'guests' in stored && Array.isArray(stored.guests) ? stored.guests : [];
      setupGuests = validChatGuests(candidates).guests;
      // Creating an event also permits adding its initial guest list.
    }
    const event = await this.prisma.$transaction(async (transaction) => {
      if (projected.startAt && projected.startAt.getTime() <= Date.now())
        throw new ApplicationError(400, 'EVENT_VALIDATION_FAILED',
          'Choose a future start date and time before creating the event.');
      const created = await transaction.event.create({
        data: {
          ...eventInput,
          startAt: eventInput.startAt ? new Date(eventInput.startAt) : undefined,
          endAt: eventInput.endAt ? new Date(eventInput.endAt) : undefined,
          slug: slugify(eventInput.name),
          createdByUserId: actor.userId,
          status: 'READY',
        },
      });
      if (facts.length > 0) {
        await transaction.eventFact.createMany({
          data: facts.map((fact) => ({
            eventId: created.id,
            key: fact.key,
            value: fact.value,
            sourceType: 'USER_INPUT',
            sourceUserId: actor.userId,
            confidence: fact.confidence,
            precedence: 300,
          })),
          skipDuplicates: true,
        });
      }
      if (schedule.length > 0) {
        await transaction.scheduleItem.createMany({
          data: schedule.map((item) => ({
            eventId: created.id,
            title: item.title,
            description: item.description,
            startAt: new Date(item.startAt),
            endAt: item.endAt ? new Date(item.endAt) : undefined,
            location: item.location,
            category: item.category,
            visibility: item.visibility,
          })),
        });
      }
      if (setupGuests.length > 0) {
        await transaction.guest.createMany({
          data: setupGuests.map((guest) => ({
            eventId: created.id,
            fullName: guest.fullName,
            email: guest.email,
            normalizedEmail: guest.email.toLowerCase(),
            company: guest.company,
            guestGroup: guest.guestGroup,
            notesEncrypted: this.encryption.encrypt(guest.notes),
            dietaryEncrypted: this.encryption.encrypt(guest.dietaryInformation),
            accessibilityEncrypted: this.encryption.encrypt(guest.accessibilityInformation),
            accommodationEncrypted: this.encryption.encrypt(guest.accommodation),
            travelEncrypted: this.encryption.encrypt(guest.travelInformation),
            metadata: {
              seatNumberEncrypted: this.encryption.encrypt(guest.seatNumber),
              hotelRoomEncrypted: this.encryption.encrypt(guest.hotelRoom),
            },
          })),
          skipDuplicates: true,
        });
      }
      let setupDocumentCount = 0;
      if (setupSessionId) {
        const setupDocuments = await transaction.document.findMany({
          where: { setupConversationId: setupSessionId, eventId: null },
          select: { id: true },
        });
        setupDocumentCount = setupDocuments.length;
        if (setupDocuments.length > 0) {
          await transaction.document.updateMany({
            where: { id: { in: setupDocuments.map(({ id }) => id) } },
            data: { eventId: created.id, processingStatus: 'QUEUED' },
          });
          for (const document of setupDocuments) {
            await transaction.backgroundJob.upsert({
              where: { idempotencyKey: `document:${document.id}:v1` },
              create: {
                type: 'DOCUMENT_PROCESS',
                idempotencyKey: `document:${document.id}:v1`,
                clientId: input.clientId,
                eventId: created.id,
                payload: { documentId: document.id, requestId },
              },
              update: {},
            });
          }
        }
        await transaction.conversation.update({
          where: { id: setupSessionId },
          data: { eventId: created.id, state: 'COMPLETED', completedAt: new Date() },
        });
      }
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: input.clientId,
          eventId: created.id,
          action: 'EVENT_CREATED',
          entityType: 'Event',
          entityId: created.id,
          requestId,
          metadata: {
            extractedFacts: facts.length,
            extractedScheduleItems: schedule.length,
            guests: setupGuests.length,
            setupSessionId,
            setupDocumentCount,
          },
        },
      });
      return created;
    });
    return { ...event, completeness: eventCompleteness };
  }
}

@CommandHandler(UpdateEventDetailsCommand)
export class UpdateEventDetailsHandler implements ICommandHandler<UpdateEventDetailsCommand> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly completeness: EventCompletenessService,
    private readonly policy: EventMutationPolicyService,
    private readonly outbox: OutboxService,
  ) {}

  async execute({ actor, eventId, input, requestId, context }: UpdateEventDetailsCommand) {
    const database = context?.transaction ?? this.prisma;
    const existing = await database.event.findUnique({ where: { id: eventId } });
    if (!existing) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    this.policy.assertMutable(actor, existing, Permission.EVENT_EDIT);
    const { facts, removedFactKeys, ...eventInput } = input;
    const editsFacts = facts !== undefined || Boolean(removedFactKeys?.length);
    const apply = async (transaction: Prisma.TransactionClient) => {
      const previousFacts = editsFacts ? await transaction.eventFact.findMany({ where: { eventId } }) : [];
      const updated = await transaction.event.update({
        where: { id: eventId },
        data: {
          ...eventInput,
          configuration: eventInput.configuration as Prisma.InputJsonValue | undefined,
          startAt:
            eventInput.startAt === null
              ? null
              : eventInput.startAt
                ? new Date(eventInput.startAt)
                : undefined,
          endAt:
            eventInput.endAt === null
              ? null
              : eventInput.endAt
                ? new Date(eventInput.endAt)
                : undefined,
        },
      });
      const submittedFactKeys = new Set(facts?.map(({ key }) => key));
      if (removedFactKeys !== undefined) {
        const removed = removedFactKeys.filter((key) => !submittedFactKeys.has(key));
        if (removed.length) await transaction.eventFact.deleteMany({ where: {
          eventId,
          sourceType: { in: ['USER_INPUT', 'CONCIERGE_UPDATE'] },
          key: { in: removed },
        } });
      } else if (facts) {
        // Older clients send a replacement list for manually entered details.
        await transaction.eventFact.deleteMany({
          where: {
            eventId,
            sourceType: 'USER_INPUT',
            ...(submittedFactKeys.size > 0 ? { key: { notIn: [...submittedFactKeys] } } : {}),
          },
        });
      }
      for (const fact of facts ?? []) {
        await transaction.eventFact.upsert({
          where: { eventId_key: { eventId, key: fact.key } },
          create: {
            eventId,
            key: fact.key,
            value: fact.value,
            sourceType: 'USER_INPUT',
            sourceUserId: actor.userId,
            confidence: fact.confidence,
            precedence: 300,
          },
          update: {
            value: fact.value,
            sourceType: 'USER_INPUT',
            sourceDocumentId: null,
            sourcePage: null,
            sourceSection: null,
            sourceUserId: actor.userId,
            confidence: fact.confidence,
            precedence: 300,
          },
        });
      }
      const result = this.completeness.evaluate(updated);
      const status = ['PUBLISHED', 'CANCELLED', 'ARCHIVED'].includes(updated.status)
        ? updated.status
        : result.ready
          ? 'READY'
          : 'DRAFT';
      const finalized =
        status === updated.status
          ? updated
          : await transaction.event.update({ where: { id: eventId }, data: { status } });
      if (status === 'PUBLISHED' && existing.endAt && finalized.endAt &&
        existing.endAt.getTime() !== finalized.endAt.getTime()) {
        // Move only active, event-bound expiries. A custom expiry or revocation
        // must survive a change to the schedule.
        const previous = guestAccessClosesAt(existing);
        if (previous > new Date()) {
          const where = { eventId, revokedAt: null, expiresAt: previous };
          const data = { expiresAt: guestAccessClosesAt(finalized) };
          await transaction.invitation.updateMany({ where: { ...where, status: { not: 'REVOKED' } }, data });
          await transaction.guestSession.updateMany({ where, data });
        }
      }
      const changes = [
        ...eventDetailChanges(existing, finalized),
        ...(editsFacts ? eventFactChanges(previousFacts,
          await transaction.eventFact.findMany({ where: { eventId } })) : []),
      ];
      const guestUpdateEmailsQueued = context?.deferGuestNotifications ? 0
        : await queueGuestEventUpdates(transaction, finalized, changes, this.outbox, requestId);
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: existing.clientId,
          eventId,
          action: 'EVENT_UPDATED',
          entityType: 'Event',
          entityId: eventId,
          requestId,
          metadata: { fields: Object.keys(input), dynamicDetails: facts?.length, guestUpdateEmailsQueued },
        },
      });
      return { ...finalized, completeness: this.completeness.evaluate(finalized), guestUpdateEmailsQueued };
    };
    return context ? apply(context.transaction) : this.prisma.$transaction(apply, { timeout: 30_000 });
  }
}

@CommandHandler(AddScheduleItemCommand)
export class AddScheduleItemHandler implements ICommandHandler<AddScheduleItemCommand> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: EventMutationPolicyService,
    private readonly outbox: OutboxService,
  ) {}

  async execute({ actor, eventId, input, requestId }: AddScheduleItemCommand) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
    });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    this.policy.assertScheduleMutable(actor, event);
    if (input.endAt && new Date(input.endAt) <= new Date(input.startAt))
      throw new ApplicationError(400, 'SCHEDULE_TIME_INVALID', 'The schedule end must be after its start.');
    return this.prisma.$transaction(async (transaction) => {
      const item = await transaction.scheduleItem.create({
        data: {
          ...input,
          eventId,
          startAt: new Date(input.startAt),
          endAt: input.endAt ? new Date(input.endAt) : undefined,
        },
      });
      const guestUpdateEmailsQueued = await queueGuestEventUpdates(
        transaction, event, scheduleChanges(null, item, event.timezone), this.outbox, requestId,
      );
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: event.clientId,
          eventId,
          action: 'SCHEDULE_ITEM_ADDED',
          entityType: 'ScheduleItem',
          entityId: item.id,
          requestId,
          metadata: { guestUpdateEmailsQueued },
        },
      });
      return { ...item, guestUpdateEmailsQueued };
    });
  }
}

@CommandHandler(PublishEventCommand)
export class PublishEventHandler implements ICommandHandler<PublishEventCommand> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly completeness: EventCompletenessService,
    private readonly outbox: OutboxService,
    private readonly policy: EventMutationPolicyService,
    private readonly accessWindow: GuestAccessWindowService,
    private readonly config: ConfigService<Environment, true>,
  ) {}

  async execute({ actor, eventId, requestId, sendInvitations }: PublishEventCommand) {
    const event = await this.prisma.event.findUnique({ where: { id: eventId } });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    this.policy.assertMutable(actor, event, Permission.EVENT_PUBLISH);
    const completeness = this.completeness.evaluate(event);
    if (!completeness.ready) {
      throw new ApplicationError(
        400,
        'EVENT_VALIDATION_FAILED',
        'Event information is incomplete.',
        completeness,
      );
    }
    return this.prisma.$transaction(async (transaction) => {
      const published = await transaction.event.update({
        where: { id: eventId },
        data: { status: 'PUBLISHED' },
      });
      const invitationsQueued = sendInvitations
        ? await queueGuestInvitations(
          transaction, published, this.accessWindow.closesAt(published), this.outbox, undefined, whatsappSender(this.config),
        ) : 0;
      await this.outbox.create(transaction, {
        type: 'EVENT_PUBLISHED',
        aggregateId: eventId,
        clientId: event.clientId,
        eventId,
        payload: { eventId },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: event.clientId,
          eventId,
          action: 'EVENT_PUBLISHED',
          entityType: 'Event',
          entityId: eventId,
          requestId,
          metadata: { invitationsQueued, sendInvitations },
        },
      });
      return { ...published, completeness, invitationsQueued };
    }, { timeout: 30_000 });
  }
}

@CommandHandler(CancelEventCommand)
export class CancelEventHandler implements ICommandHandler<CancelEventCommand> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: EventMutationPolicyService,
    private readonly outbox: OutboxService,
  ) {}

  async execute({ actor, eventId, requestId }: CancelEventCommand) {
    const event = await this.prisma.event.findUnique({ where: { id: eventId } });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    this.policy.assertMutable(actor, event, Permission.EVENT_DELETE);
    return this.prisma.$transaction(async (transaction) => {
      const cancelled = await transaction.event.update({
        where: { id: eventId },
        data: { status: 'CANCELLED' },
      });
      if (event.status === 'PUBLISHED') await queueWhatsAppEventUpdates(
        transaction, event, [{ label: 'Event status', before: 'Scheduled', after: 'Cancelled' }],
        this.outbox, true,
      );
      await transaction.invitation.updateMany({
        where: { eventId, status: { notIn: ['REVOKED', 'FAILED'] } },
        data: { status: 'REVOKED', revokedAt: new Date(), tokenEncrypted: null },
      });
      await transaction.guestSession.updateMany({
        where: { eventId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: event.clientId,
          eventId,
          action: 'EVENT_CANCELLED',
          entityType: 'Event',
          entityId: eventId,
          requestId,
        },
      });
      return cancelled;
    });
  }
}

@CommandHandler(DeleteEventCommand)
export class DeleteEventHandler implements ICommandHandler<DeleteEventCommand> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: EventMutationPolicyService,
  ) {}

  async execute({ actor, eventId, requestId }: DeleteEventCommand): Promise<void> {
    const event = await this.prisma.event.findUnique({ where: { id: eventId } });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    this.policy.assertMutable(actor, event, Permission.EVENT_DELETE);
    await this.prisma.$transaction(async (transaction) => {
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: event.clientId,
          eventId,
          action: 'EVENT_DELETED',
          entityType: 'Event',
          entityId: eventId,
          requestId,
          metadata: { name: event.name },
        },
      });
      await transaction.event.delete({ where: { id: eventId } });
    });
  }
}

@QueryHandler(GetEventsQuery)
export class GetEventsHandler implements IQueryHandler<GetEventsQuery> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AuthorizationService,
    private readonly completeness: EventCompletenessService,
    private readonly lifecycle: EventLifecycleService,
    private readonly policy: EventMutationPolicyService,
  ) {}

  async execute({ actor, input }: GetEventsQuery) {
    const resolvedClientId =
      input.clientId ?? (actor.platformRole === 'SUPER_ADMIN'
        ? undefined
        : actor.memberships.find(({ status }) => status === 'ACTIVE')?.clientId);
    if (!resolvedClientId && actor.platformRole !== 'SUPER_ADMIN')
      throw new ApplicationError(400, 'CLIENT_CONTEXT_REQUIRED', 'Select a client to view events.');
    if (resolvedClientId) this.authorization.assert(actor, resolvedClientId, Permission.EVENT_READ);
    const now = new Date();
    const and: Prisma.EventWhereInput[] = [];
    const lifecycleFilters = (input.lifecycle ?? []).map((lifecycle): Prisma.EventWhereInput => {
      if (lifecycle === 'UNSCHEDULED') return { startAt: null };
      if (lifecycle === 'UPCOMING')
        return { status: { not: 'CANCELLED' }, startAt: { gt: now } };
      if (lifecycle === 'ONGOING')
        return {
          status: { not: 'CANCELLED' },
          startAt: { lte: now },
          OR: [{ endAt: null }, { endAt: { gte: now } }],
        };
      if (lifecycle === 'PAST')
        return { status: { not: 'CANCELLED' }, endAt: { lt: now } };
      return { status: 'CANCELLED' };
    });
    if (lifecycleFilters.length) and.push({ OR: lifecycleFilters });
    if (input.date) {
      const start = new Date(`${input.date}T00:00:00.000Z`);
      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      and.push({ startAt: { lt: end }, endAt: { gte: start } });
    }
    if (input.from || input.to) {
      const start = input.from ? new Date(`${input.from}T00:00:00.000Z`) : undefined;
      const end = input.to
        ? new Date(new Date(`${input.to}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000)
        : undefined;
      if (end) and.push({ startAt: { lt: end } });
      if (start) and.push({ OR: [{ endAt: { gte: start } }, { endAt: null }] });
    }
    const where: Prisma.EventWhereInput = {
      ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
      ...(input.status ? { status: { in: input.status } } : {}),
      ...(input.createdByUserId ? { createdByUserId: input.createdByUserId } : {}),
      ...(input.search ? { name: { contains: input.search, mode: 'insensitive' } } : {}),
      ...(and.length ? { AND: and } : {}),
    };
    const records = await this.prisma.event.findMany({
      relationLoadStrategy: 'join',
      where,
      take: input.limit + 1,
      ...(input.cursor ? { skip: 1, cursor: { id: input.cursor } } : {}),
      orderBy: [{ startAt: 'desc' }, { id: 'asc' }],
      include: {
        _count: { select: { guests: true, documents: true, invitations: true } },
        client: { select: { id: true, name: true } },
        createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    });
    const items = records.slice(0, input.limit).map((event) => ({
      ...event,
      completeness: this.completeness.evaluate(event),
      operationalStatus: this.lifecycle.status(event, now),
      capabilities: {
        canEdit: this.policy.canMutate(actor, event, Permission.EVENT_EDIT),
        canEditSchedule: this.policy.canMutateSchedule(actor, event),
        canManageGuests: this.policy.canMutate(actor, event, Permission.GUEST_MANAGE),
        canImportGuests: this.policy.canMutate(actor, event, Permission.GUEST_IMPORT),
        canSendInvitations: this.policy.canMutate(actor, event, Permission.INVITATION_SEND),
        canRevokeInvitations: this.policy.canMutate(actor, event, Permission.INVITATION_REVOKE),
        canPublish: this.policy.canMutate(actor, event, Permission.EVENT_PUBLISH),
        canUploadDocuments: this.policy.canMutate(actor, event, Permission.DOCUMENT_UPLOAD),
        canDelete: this.policy.canMutate(actor, event, Permission.EVENT_DELETE),
        canCancel: this.policy.canMutate(actor, event, Permission.EVENT_DELETE),
      },
    }));
    return {
      items,
      pageInfo: {
        hasNextPage: records.length > input.limit,
        endCursor: records.length > input.limit ? items.at(-1)?.id : null,
      },
    };
  }
}

@QueryHandler(GetEventQuery)
export class GetEventHandler implements IQueryHandler<GetEventQuery> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AuthorizationService,
    private readonly completeness: EventCompletenessService,
    private readonly lifecycle: EventLifecycleService,
    private readonly policy: EventMutationPolicyService,
  ) {}

  async execute({ actor, eventId }: GetEventQuery) {
    const event = await this.prisma.event.findUnique({
      relationLoadStrategy: 'join',
      where: { id: eventId },
      include: eventInclude,
    });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    this.authorization.assert(actor, event.clientId, Permission.EVENT_READ);
    return {
      ...event,
      completeness: this.completeness.evaluate(event),
      operationalStatus: this.lifecycle.status(event),
      capabilities: {
        canEdit: this.policy.canMutate(actor, event, Permission.EVENT_EDIT),
        canEditSchedule: this.policy.canMutateSchedule(actor, event),
        canManageGuests: this.policy.canMutate(actor, event, Permission.GUEST_MANAGE),
        canImportGuests: this.policy.canMutate(actor, event, Permission.GUEST_IMPORT),
        canSendInvitations: this.policy.canMutate(actor, event, Permission.INVITATION_SEND),
        canRevokeInvitations: this.policy.canMutate(actor, event, Permission.INVITATION_REVOKE),
        canPublish: this.policy.canMutate(actor, event, Permission.EVENT_PUBLISH),
        canUploadDocuments: this.policy.canMutate(actor, event, Permission.DOCUMENT_UPLOAD),
        canDelete: this.policy.canMutate(actor, event, Permission.EVENT_DELETE),
        canCancel: this.policy.canMutate(actor, event, Permission.EVENT_DELETE),
      },
    };
  }
}
