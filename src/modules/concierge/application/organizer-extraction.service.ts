import { Injectable } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { z } from 'zod';
import type { AuthenticatedActor } from '../../../common/types/request.types';
import { ApplicationError } from '../../../common/errors/application.error';
import { FieldEncryptionService } from '../../../common/security/field-encryption.service';
import { AiProvider } from '../../../infrastructure/openai/ai.provider';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import { eventDetailChanges, eventFactChanges, queueGuestEventUpdates, scheduleChanges as guestScheduleChanges, type GuestEventChange } from '../../events/application/guest-event-updates';
import { scheduleItemSchema, updateEventSchema } from '../../events/application/event.contracts';
import { UpdateEventDetailsCommand } from '../../events/application/event.messages';
import { EventCompletenessService } from '../../events/domain/event-completeness.service';
import { EventMutationPolicyService } from '../../events/domain/event-mutation-policy.service';
import { Permission } from '../../memberships/domain/permission';
import { validChatGuests } from '../../guests/application/guest.contracts';

const scheduleEditSchema = scheduleItemSchema.partial({ startAt: true });

@Injectable()
export class OrganizerExtractionService {
  constructor(
    private readonly ai: AiProvider,
    private readonly commands: CommandBus,
    private readonly prisma: PrismaService,
    private readonly policy: EventMutationPolicyService,
    private readonly completeness: EventCompletenessService,
    private readonly encryption: FieldEncryptionService,
    private readonly outbox: OutboxService,
  ) {}

  async extractAndApply(
    actor: AuthenticatedActor,
    eventId: string,
    text: string,
    requestId: string,
  ) {
    const existing = await this.prisma.event.findUnique({ where: { id: eventId } });
    if (!existing) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    this.policy.assertScheduleMutable(actor, existing);
    const conversation =
      (await this.prisma.conversation.findFirst({
        where: { eventId, type: 'ORGANIZER', userId: actor.userId },
        orderBy: { createdAt: 'desc' },
      })) ??
      (await this.prisma.conversation.create({
        data: {
          clientId: existing.clientId,
          eventId,
          userId: actor.userId,
          type: 'ORGANIZER',
        },
      }));
    await this.prisma.conversationMessage.create({
      data: { conversationId: conversation.id, role: 'USER', content: text, status: 'COMPLETE' },
    });
    try {
      const recent = await this.prisma.conversationMessage.findMany({
        where: { conversationId: conversation.id },
        orderBy: { createdAt: 'desc' },
        take: 12,
        select: { role: true, content: true },
      });
      const source = [
        `Current event details (context only): ${JSON.stringify({
          name: existing.name,
          category: existing.category,
          description: existing.description,
          destination: existing.destination,
          venue: existing.venue,
          startAt: existing.startAt,
          endAt: existing.endAt,
          timezone: existing.timezone,
          organizerName: existing.organizerName,
          organizerEmail: existing.organizerEmail,
          schedule: await this.prisma.scheduleItem.findMany({
            where: { eventId }, orderBy: { startAt: 'asc' }, take: 200,
            select: { title: true, description: true, startAt: true, endAt: true, location: true, category: true },
          }),
        })}`,
        `Recent conversation (context only): ${recent.reverse().map((item) => `${item.role}: ${item.content}`).join('\n')}`,
        `Latest organizer message to apply: ${text}`,
      ].join('\n\n');
      const candidate = await this.ai.extractEventInformation(source, requestId);
      const normalized = Object.fromEntries(
        Object.entries(candidate.event ?? {}).filter(([, value]) => value != null),
      );
      const parsed = updateEventSchema.safeParse(normalized);
      if (!parsed.success) {
        const message = await this.prisma.conversationMessage.create({
          data: {
            conversationId: conversation.id,
            role: 'CONCIERGE',
            content: 'I found some details, but they need review before I can add them.',
            status: 'COMPLETE',
          },
        });
        return {
          applied: false,
          rejectedFields: z.flattenError(parsed.error).fieldErrors,
          candidate,
          message,
        };
      }
      const parsedGuests = validChatGuests(candidate.guests ?? []);
      if (Object.keys(parsed.data).length || candidate.facts.length || parsedGuests.guests.length)
        this.policy.assertMutable(actor, existing, Permission.EVENT_EDIT);
      let updated: Record<string, unknown> | null = null;
      const validSchedule = candidate.schedule.flatMap((item) => {
        const result = scheduleEditSchema.safeParse(item);
        return result.success ? [result.data] : [];
      });
      if (parsedGuests.guests.length)
        this.policy.assertMutable(actor, existing, Permission.GUEST_MANAGE);
      const scheduleUpdateRequested = /\b(update|change|edit|revise|move|reschedul\w*|shift|correct|instead|postpone|now at|now starts?|new time)\b/i.test(text);
      let scheduleChanges = 0;
      const scheduleNeedsReview: string[] = [];
      const addedGuests = await this.prisma.$transaction(async (transaction) => {
        const changes: GuestEventChange[] = [];
        let notificationEvent = existing;
        if (Object.keys(parsed.data).length > 0) {
          updated = await this.commands.execute<UpdateEventDetailsCommand, Record<string, unknown>>(
            new UpdateEventDetailsCommand(actor, requestId, eventId, parsed.data, {
              transaction, deferGuestNotifications: true,
            }),
          );
          notificationEvent = await transaction.event.findUniqueOrThrow({ where: { id: eventId } });
          changes.push(...eventDetailChanges(existing, notificationEvent));
        }
        const previousFacts = existing.status === 'PUBLISHED' && candidate.facts.length
          ? await transaction.eventFact.findMany({ where: { eventId } }) : [];
        for (const fact of candidate.facts) {
          await transaction.eventFact.upsert({
            where: { eventId_key: { eventId, key: fact.key } },
            create: {
              eventId,
              key: fact.key,
              value: fact.value,
              sourceType: 'CONCIERGE_UPDATE',
              sourceUserId: actor.userId,
              confidence: fact.confidence,
              precedence: 300,
            },
            update: {
              value: fact.value,
              sourceType: 'CONCIERGE_UPDATE',
              sourceDocumentId: null,
              sourceUserId: actor.userId,
              confidence: fact.confidence,
              precedence: 300,
            },
          });
        }
        if (existing.status === 'PUBLISHED' && candidate.facts.length)
          changes.push(...eventFactChanges(previousFacts,
            await transaction.eventFact.findMany({ where: { eventId } })));
        const schedule = await transaction.scheduleItem.findMany({
          where: { eventId },
        });
        for (const item of validSchedule) {
          const requestedStart = item.startAt ? new Date(item.startAt) : undefined;
          const requestedEnd = item.endAt ? new Date(item.endAt) : undefined;
          const matches = schedule.filter((current) => current.title.toLowerCase() === item.title.toLowerCase());
          const sameStart = matches.some((current) => current.startAt.getTime() === requestedStart?.getTime());
          const updateExisting = scheduleUpdateRequested || sameStart || !requestedStart;
          const current = updateExisting && matches.length === 1 ? matches[0] : undefined;
          if (updateExisting && !current) {
            scheduleNeedsReview.push(item.title);
            continue;
          }
          if (current) {
            const startAt = requestedStart ?? current.startAt;
            const moved = startAt.getTime() !== current.startAt.getTime();
            const endAt = requestedEnd ?? (moved && current.endAt
              ? new Date(startAt.getTime() + current.endAt.getTime() - current.startAt.getTime())
              : current.endAt);
            if (endAt && endAt <= startAt) {
              scheduleNeedsReview.push(item.title);
              continue;
            }
            const location = item.location ?? current.location;
            const description = item.description ?? current.description;
            const category = item.category ?? current.category;
            if (!moved && endAt?.getTime() === current.endAt?.getTime() &&
              location === current.location && description === current.description && category === current.category)
              continue;
            const changed = await transaction.scheduleItem.update({
              where: { id: current.id },
              data: { startAt, endAt, location, description, category },
            });
            changes.push(...guestScheduleChanges(current, changed, existing.timezone, notificationEvent.timezone));
            scheduleChanges++;
          } else if (requestedStart) {
            if (requestedEnd && requestedEnd <= requestedStart) {
              scheduleNeedsReview.push(item.title);
              continue;
            }
            const created = await transaction.scheduleItem.create({
              data: {
                eventId,
                title: item.title,
                startAt: requestedStart,
                endAt: requestedEnd,
                location: item.location,
                description: item.description,
                category: item.category,
                visibility: item.visibility,
              },
            });
            changes.push(...guestScheduleChanges(null, created, notificationEvent.timezone));
            scheduleChanges++;
          }
        }
        if (changes.length) {
          const currentEvent = await transaction.event.findUniqueOrThrow({ where: { id: eventId } });
          await queueGuestEventUpdates(transaction, currentEvent, changes, this.outbox, requestId);
        }
        if (!parsedGuests.guests.length) return 0;
        const result = await transaction.guest.createMany({
          data: parsedGuests.guests.map((guest) => ({
            eventId,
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
        if (result.count) await transaction.auditLog.create({
          data: {
            actorUserId: actor.userId,
            clientId: existing.clientId,
            eventId,
            action: 'GUESTS_IMPORTED',
            entityType: 'Guest',
            entityId: eventId,
            requestId,
            metadata: { accepted: result.count, source: 'CONCIERGE' },
          },
        });
        return result.count;
      }, { timeout: 30_000 });
      const finalEvent = await this.prisma.event.findUniqueOrThrow({ where: { id: eventId } });
      const eventCompleteness = this.completeness.evaluate(finalEvent);
      const eventSummary = updated ? `Updated event details: ${Object.keys(parsed.data).join(', ')}. ` : '';
      const guestSummary = addedGuests ? `Added ${addedGuests} guest${addedGuests === 1 ? '' : 's'}. ` : '';
      const missingEmailSummary = parsedGuests.missingEmails.length
        ? `I still need email addresses for: ${parsedGuests.missingEmails.join(', ')}. ` : '';
      const scheduleSummary = scheduleChanges ? `${scheduleChanges} schedule item${scheduleChanges === 1 ? '' : 's'} added or updated. ` : '';
      const scheduleReviewSummary = scheduleNeedsReview.length
        ? `These schedule items need review: ${scheduleNeedsReview.join(', ')}. Specify the existing title or the correct times, or make the change on the Schedule page. ` : '';
      const applied = Boolean(updated) || candidate.facts.length > 0 || scheduleChanges > 0 || addedGuests > 0;
      const content = `${eventSummary}${guestSummary}${scheduleSummary}${scheduleReviewSummary}${missingEmailSummary}${!applied && !scheduleNeedsReview.length
        ? 'I could not identify an event change to apply. Give a specific field, guest, or schedule item to update.'
        : eventCompleteness.ready
          ? 'All mandatory event details are complete.'
          : `Still needed: ${eventCompleteness.missing.join(', ')}.`}`;
      const message = await this.prisma.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          role: 'CONCIERGE',
          content,
          status: 'COMPLETE',
        },
      });
      return {
        applied,
        addedGuests,
        event: updated,
        candidate: { facts: candidate.facts, schedule: validSchedule },
        completeness: eventCompleteness,
        message,
      };
    } catch (error) {
      await this.prisma.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          role: 'CONCIERGE',
          content: 'I could not review that information. Please try again.',
          status: 'FAILED',
        },
      });
      throw error;
    }
  }
}
