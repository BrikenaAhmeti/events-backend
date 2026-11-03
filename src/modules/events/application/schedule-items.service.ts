import { Injectable } from '@nestjs/common';
import { ApplicationError } from '../../../common/errors/application.error';
import type { AuthenticatedActor } from '../../../common/types/request.types';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import { EventMutationPolicyService } from '../domain/event-mutation-policy.service';
import { updateScheduleItemSchema } from './event.contracts';
import type { z } from 'zod';
import { queueGuestEventUpdates, scheduleChanges } from './guest-event-updates';

@Injectable()
export class ScheduleItemsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: EventMutationPolicyService,
    private readonly outbox: OutboxService,
  ) {}

  async update(
    actor: AuthenticatedActor,
    requestId: string,
    eventId: string,
    itemId: string,
    input: z.infer<typeof updateScheduleItemSchema>,
  ) {
    const event = await this.mutableEvent(actor, eventId);
    const existing = await this.prisma.scheduleItem.findFirst({ where: { id: itemId, eventId } });
    if (!existing) throw new ApplicationError(404, 'SCHEDULE_ITEM_NOT_FOUND', 'Schedule item not found.');
    const startAt = input.startAt ? new Date(input.startAt) : existing.startAt;
    const endAt = input.endAt === null ? null : input.endAt ? new Date(input.endAt) : existing.endAt;
    if (endAt && endAt <= startAt)
      throw new ApplicationError(400, 'SCHEDULE_TIME_INVALID', 'The schedule end must be after its start.');
    return this.prisma.$transaction(async (transaction) => {
      const item = await transaction.scheduleItem.update({
        where: { id: itemId },
        data: {
          ...input,
          startAt: input.startAt ? startAt : undefined,
          endAt: input.endAt !== undefined ? endAt : undefined,
        },
      });
      const guestUpdateEmailsQueued = await queueGuestEventUpdates(
        transaction, event, scheduleChanges(existing, item, event.timezone), this.outbox, requestId,
      );
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId, clientId: event.clientId, eventId,
          action: 'SCHEDULE_ITEM_UPDATED', entityType: 'ScheduleItem', entityId: itemId,
          requestId, metadata: { fields: Object.keys(input), guestUpdateEmailsQueued },
        },
      });
      return { ...item, guestUpdateEmailsQueued };
    });
  }

  async delete(actor: AuthenticatedActor, requestId: string, eventId: string, itemId: string) {
    const event = await this.mutableEvent(actor, eventId);
    const existing = await this.prisma.scheduleItem.findFirst({ where: { id: itemId, eventId } });
    if (!existing) throw new ApplicationError(404, 'SCHEDULE_ITEM_NOT_FOUND', 'Schedule item not found.');
    await this.prisma.$transaction(async (transaction) => {
      await transaction.scheduleItem.delete({ where: { id: itemId } });
      const guestUpdateEmailsQueued = await queueGuestEventUpdates(
        transaction, event, scheduleChanges(existing, null, event.timezone), this.outbox, requestId,
      );
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId, clientId: event.clientId, eventId,
          action: 'SCHEDULE_ITEM_DELETED', entityType: 'ScheduleItem', entityId: itemId, requestId,
          metadata: { guestUpdateEmailsQueued },
        },
      });
    });
  }

  private async mutableEvent(actor: AuthenticatedActor, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
    });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    this.policy.assertScheduleMutable(actor, event);
    return event;
  }
}
