import type { AuthenticatedActor } from '../../../common/types/request.types';
import type { PrismaService } from '../../../infrastructure/database/prisma.service';
import type { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import type { EventMutationPolicyService } from '../domain/event-mutation-policy.service';
import { ScheduleItemsService } from './schedule-items.service';

const actor = { userId: 'user-a' } as AuthenticatedActor;

describe('ScheduleItemsService', () => {
  it.each(['update', 'delete'] as const)('queues a guest email when a shared item is %s', async (operation) => {
    const existing = {
      id: 'item-a', eventId: 'event-a', title: 'Dinner', visibility: 'SHARED',
      description: null, location: 'Hall', category: null,
      startAt: new Date('2027-05-18T16:00:00Z'), endAt: new Date('2027-05-18T17:00:00Z'),
    };
    const transaction = {
      scheduleItem: { update: vi.fn().mockResolvedValue({ ...existing, location: 'Terrace' }), delete: vi.fn() },
      guest: { findMany: vi.fn().mockResolvedValue([{ id: 'guest-a' }]) }, auditLog: { create: vi.fn() },
      whatsAppDelivery: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const createMany = vi.fn();
    const service = new ScheduleItemsService({
      event: { findUnique: vi.fn().mockResolvedValue({ id: 'event-a', clientId: 'client-a', status: 'PUBLISHED', name: 'Forum', timezone: 'Europe/Athens' }) },
      scheduleItem: { findFirst: vi.fn().mockResolvedValue(existing) },
      $transaction: vi.fn((work: (value: typeof transaction) => unknown) => work(transaction)),
    } as unknown as PrismaService, { assertScheduleMutable: vi.fn() } as unknown as EventMutationPolicyService,
    { createMany } as unknown as OutboxService);

    if (operation === 'update')
      await expect(service.update(actor, 'request-a', 'event-a', 'item-a', { location: 'Terrace' }))
        .resolves.toMatchObject({ guestUpdateEmailsQueued: 1 });
    else await service.delete(actor, 'request-a', 'event-a', 'item-a');
    expect(createMany).toHaveBeenCalledWith(transaction, [expect.objectContaining({
      type: 'EVENT_UPDATE_EMAIL',
      payload: expect.objectContaining({ guestId: 'guest-a', changes: [expect.objectContaining({
        label: 'Schedule: Dinner', before: expect.stringContaining('19:00 (Europe/Athens)') as string,
        after: operation === 'delete' ? null : expect.stringContaining('Location: Terrace') as string,
      })] }) as unknown,
    })]);
  });

  it('updates only an item belonging to the event and records the change', async () => {
    const existing = {
      id: 'item-a', eventId: 'event-a', startAt: new Date('2027-05-18T16:00:00Z'),
      endAt: new Date('2027-05-18T17:00:00Z'),
    };
    const update = vi.fn().mockResolvedValue({ ...existing, title: 'New dinner time' });
    const audit = vi.fn().mockResolvedValue({});
    const transaction = { scheduleItem: { update }, auditLog: { create: audit } };
    const assertScheduleMutable = vi.fn();
    const policy = { assertScheduleMutable } as unknown as EventMutationPolicyService;
    const service = new ScheduleItemsService({
      event: { findUnique: vi.fn().mockResolvedValue({ clientId: 'client-a' }) },
      scheduleItem: { findFirst: vi.fn().mockResolvedValue(existing) },
      $transaction: vi.fn((work: (value: typeof transaction) => unknown) => work(transaction)),
    } as unknown as PrismaService, policy, {} as OutboxService);

    await service.update(actor, 'request-a', 'event-a', 'item-a', {
      title: 'New dinner time', startAt: '2027-05-18T17:00:00.000Z', endAt: '2027-05-18T18:00:00.000Z',
    });

    expect(assertScheduleMutable).toHaveBeenCalledOnce();
    const updateInput = update.mock.calls[0]?.[0] as unknown as { where: { id: string }; data: { startAt: Date } };
    expect(updateInput.where.id).toBe('item-a');
    expect(updateInput.data.startAt).toEqual(new Date('2027-05-18T17:00:00.000Z'));
    const auditInput = audit.mock.calls[0]?.[0] as unknown as { data: { action: string } };
    expect(auditInput.data.action).toBe('SCHEDULE_ITEM_UPDATED');
  });

  it('rejects an item from another event before writing', async () => {
    const update = vi.fn();
    const service = new ScheduleItemsService({
      event: { findUnique: vi.fn().mockResolvedValue({ clientId: 'client-a' }) },
      scheduleItem: { findFirst: vi.fn().mockResolvedValue(null), update },
    } as unknown as PrismaService, { assertScheduleMutable: vi.fn() } as unknown as EventMutationPolicyService, {} as OutboxService);

    await expect(service.update(actor, 'request-a', 'event-a', 'other-item', { title: 'Moved' }))
      .rejects.toMatchObject({ code: 'SCHEDULE_ITEM_NOT_FOUND' });
    expect(update).not.toHaveBeenCalled();
  });
});
