import type { CommandBus } from '@nestjs/cqrs';
import type { AuthenticatedActor } from '../../../common/types/request.types';
import type { FieldEncryptionService } from '../../../common/security/field-encryption.service';
import type { PrismaService } from '../../../infrastructure/database/prisma.service';
import type { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import type { AiProvider } from '../../../infrastructure/openai/ai.provider';
import type { EventCompletenessService } from '../../events/domain/event-completeness.service';
import type { EventMutationPolicyService } from '../../events/domain/event-mutation-policy.service';
import { UpdateEventDetailsHandler } from '../../events/application/event.handlers';
import type { UpdateEventDetailsCommand } from '../../events/application/event.messages';
import { OrganizerExtractionService } from './organizer-extraction.service';

const actor: AuthenticatedActor = {
  userId: 'admin-a', supabaseUserId: 'identity-a', email: 'admin@example.test',
  firstName: 'Admin', lastName: 'User', platformRole: 'SUPER_ADMIN', memberships: [],
};

describe('OrganizerExtractionService guest chat', () => {
  it.each([undefined, '2027-05-18T16:00:00.000Z'])('notifies guests about new details and schedule logistics with an unchanged start (%s)', async (startAt) => {
    const event = { id: 'event-a', clientId: 'client-a', name: 'Forum', status: 'PUBLISHED', timezone: 'Europe/Athens', venue: 'Old hall' };
    const updatedEvent = { ...event, venue: 'New hall' };
    const original = { id: 'schedule-a', title: 'Dinner', description: null, category: null, location: 'Hall', visibility: 'SHARED',
      startAt: new Date('2027-05-18T16:00:00Z'), endAt: new Date('2027-05-18T17:00:00Z') };
    const changed = { ...original, location: 'Terrace', description: 'Use the east entrance.' };
    const addedFact = { key: 'dress_code', value: 'Casual' };
    const transaction = {
      event: { findUnique: vi.fn().mockResolvedValue(event), update: vi.fn().mockResolvedValue(updatedEvent), findUniqueOrThrow: vi.fn().mockResolvedValue(updatedEvent) },
      eventFact: { findMany: vi.fn().mockResolvedValueOnce([])
        .mockResolvedValueOnce([addedFact]), upsert: vi.fn() },
      scheduleItem: { findMany: vi.fn().mockResolvedValue([original]),
        update: vi.fn().mockResolvedValue(changed) },
      guest: { findMany: vi.fn().mockResolvedValue([{ id: 'guest-a' }]) },
      whatsAppDelivery: { findMany: vi.fn().mockResolvedValue([]) },
      auditLog: { create: vi.fn() },
    };
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue(event), findUniqueOrThrow: vi.fn().mockResolvedValue(event) },
      scheduleItem: { findMany: vi.fn().mockResolvedValue([original]) },
      conversation: { findFirst: vi.fn().mockResolvedValue({ id: 'conversation-a' }) },
      conversationMessage: { create: vi.fn(({ data }) => Promise.resolve({ id: 'message-a', ...data })), findMany: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn((work: (value: typeof transaction) => unknown) => work(transaction)),
    } as unknown as PrismaService;
    const createMany = vi.fn();
    const policy = { assertScheduleMutable: vi.fn(), assertMutable: vi.fn() } as unknown as EventMutationPolicyService;
    const completeness = { evaluate: vi.fn().mockReturnValue({ ready: true, missing: [] }) } as unknown as EventCompletenessService;
    const outbox = { createMany } as unknown as OutboxService;
    const updateHandler = new UpdateEventDetailsHandler(prisma, completeness, policy, outbox);
    const service = new OrganizerExtractionService(
      { extractEventInformation: vi.fn().mockResolvedValue({ event: { venue: 'New hall' }, guests: [],
        facts: [{ ...addedFact, confidence: 1 }],
        schedule: [{ title: 'Dinner', startAt, location: changed.location, description: changed.description }],
      }) } as unknown as AiProvider,
      { execute: vi.fn((command: UpdateEventDetailsCommand) => updateHandler.execute(command)) } as unknown as CommandBus, prisma,
      policy, completeness, {} as FieldEncryptionService, outbox,
    );

    await service.extractAndApply(actor, event.id, 'Update the venue and dinner location. Add an entrance note and a casual dress code.', 'request-update');
    expect(transaction.scheduleItem.update).toHaveBeenCalledWith({
      where: { id: original.id },
      data: { startAt: original.startAt, endAt: original.endAt, location: changed.location, description: changed.description, category: null },
    });
    expect(createMany).toHaveBeenCalledOnce();
    expect(createMany).toHaveBeenCalledWith(transaction, [expect.objectContaining({ payload: {
      eventId: event.id, guestId: 'guest-a', eventName: 'Forum', changes: [
        { label: 'Venue', before: 'Old hall', after: 'New hall' },
        { label: 'Dress Code', before: null, after: 'Casual' },
        expect.objectContaining({ label: 'Schedule: Dinner', after: expect.stringContaining('Location: Terrace\nUse the east entrance.') as string }),
      ],
    } })]);
  });

  it('moves an existing schedule item when the organizer changes its time in chat', async () => {
    const original = { id: 'schedule-a', title: 'Dinner', startAt: new Date('2027-05-18T16:00:00Z'), endAt: new Date('2027-05-18T17:00:00Z') };
    const updateSchedule = vi.fn().mockResolvedValue({ ...original, startAt: new Date('2027-05-18T17:00:00Z') });
    const createSchedule = vi.fn();
    const transaction = {
      scheduleItem: { findMany: vi.fn().mockResolvedValue([original]), update: updateSchedule, create: createSchedule },
      guest: { createMany: vi.fn() },
    };
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue({ id: 'event-a', clientId: 'client-a', timezone: 'Europe/Athens' }), findUniqueOrThrow: vi.fn().mockResolvedValue({ id: 'event-a' }) },
      scheduleItem: { findMany: vi.fn().mockResolvedValue([original]) },
      conversation: { findFirst: vi.fn().mockResolvedValue({ id: 'conversation-a' }) },
      conversationMessage: { create: vi.fn(({ data }) => Promise.resolve({ id: 'message-a', ...data })), findMany: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn((work: (value: typeof transaction) => unknown) => work(transaction)),
    } as unknown as PrismaService;
    const service = new OrganizerExtractionService(
      { extractEventInformation: vi.fn().mockResolvedValue({
        event: {}, facts: [], guests: [], schedule: [{ title: 'Dinner', startAt: '2027-05-18T17:00:00.000Z' }],
      }) } as unknown as AiProvider,
      { execute: vi.fn() } as unknown as CommandBus, prisma,
      { assertScheduleMutable: vi.fn(), assertMutable: vi.fn() } as unknown as EventMutationPolicyService,
      { evaluate: vi.fn().mockReturnValue({ ready: true, missing: [] }) } as unknown as EventCompletenessService,
      { encrypt: vi.fn() } as unknown as FieldEncryptionService,
      {} as OutboxService,
    );

    const result = await service.extractAndApply(actor, 'event-a', 'Move Dinner to 8 pm', 'request-schedule');

    const updateInput = updateSchedule.mock.calls[0]?.[0] as unknown as {
      where: { id: string }; data: { startAt: Date; endAt: Date };
    };
    expect(updateInput.where.id).toBe('schedule-a');
    expect(updateInput.data.startAt).toEqual(new Date('2027-05-18T17:00:00.000Z'));
    expect(updateInput.data.endAt).toEqual(new Date('2027-05-18T18:00:00.000Z'));
    expect(createSchedule).not.toHaveBeenCalled();
    expect(result.message.content).toContain('1 schedule item added or updated.');
  });
  it('adds named guests to a published event without broadcasting the guest list change', async () => {
    const event = { id: 'event-a', clientId: 'client-a', status: 'PUBLISHED' };
    const createGuests = vi.fn().mockResolvedValue({ count: 2 });
    const createGuestEmails = vi.fn();
    const createMessage = vi.fn().mockImplementation(({ data }) =>
      Promise.resolve({ id: 'message-a', ...data }),
    );
    const transaction = {
      scheduleItem: { findMany: vi.fn().mockResolvedValue([]) },
      guest: { createMany: createGuests },
      auditLog: { create: vi.fn().mockResolvedValue({ id: 'audit-a' }) },
    };
    const prisma = {
      event: {
        findUnique: vi.fn().mockResolvedValue(event),
        findUniqueOrThrow: vi.fn().mockResolvedValue(event),
      },
      conversation: { findFirst: vi.fn().mockResolvedValue({ id: 'conversation-a' }) },
      scheduleItem: { findMany: vi.fn().mockResolvedValue([]) },
      conversationMessage: {
        create: createMessage,
        findMany: vi.fn().mockResolvedValue([]),
      },
      $transaction: vi.fn((work: (value: typeof transaction) => unknown) => work(transaction)),
    } as unknown as PrismaService;
    const ai = {
      extractEventInformation: vi.fn().mockResolvedValue({
        event: {}, facts: [], schedule: [],
        guests: [
          { fullName: 'Alex Morgan', email: 'alex@example.test', notes: 'Seat B12' },
          { fullName: 'Sam Lee', email: 'sam@example.test' },
          { fullName: 'Taylor Reed', email: null },
        ],
      }),
    } as unknown as AiProvider;
    const service = new OrganizerExtractionService(
      ai,
      { execute: vi.fn() } as unknown as CommandBus,
      prisma,
      { assertMutable: vi.fn(), assertScheduleMutable: vi.fn() } as unknown as EventMutationPolicyService,
      { evaluate: vi.fn().mockReturnValue({ ready: true, missing: [] }) } as unknown as EventCompletenessService,
      { encrypt: (value?: string) => value ? `encrypted:${value}` : null } as FieldEncryptionService,
      { createMany: createGuestEmails } as unknown as OutboxService,
    );

    const result = await service.extractAndApply(
      actor, event.id, 'Alex Morgan, alex@example.test; Sam Lee, sam@example.test; Taylor Reed',
      'request-a',
    );

    expect(createGuests).toHaveBeenCalledWith(expect.objectContaining({
      skipDuplicates: true,
      data: [
        expect.objectContaining({ normalizedEmail: 'alex@example.test', notesEncrypted: 'encrypted:Seat B12' }),
        expect.objectContaining({ normalizedEmail: 'sam@example.test' }),
      ],
    }));
    expect(result.addedGuests).toBe(2);
    expect(result.message.content).toContain('Added 2 guests.');
    expect(result.message.content).toContain('email addresses for: Taylor Reed');
    expect(createMessage).toHaveBeenCalledTimes(2);
    expect(createGuestEmails).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).toHaveBeenCalledOnce();
  });
});
