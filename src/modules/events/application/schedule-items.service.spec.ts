import type { AuthenticatedActor } from '../../../common/types/request.types';
import type { PrismaService } from '../../../infrastructure/database/prisma.service';
import type { EventMutationPolicyService } from '../domain/event-mutation-policy.service';
import { ScheduleItemsService } from './schedule-items.service';

const actor = { userId: 'user-a' } as AuthenticatedActor;

describe('ScheduleItemsService', () => {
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
    } as unknown as PrismaService, policy);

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
    } as unknown as PrismaService, { assertScheduleMutable: vi.fn() } as unknown as EventMutationPolicyService);

    await expect(service.update(actor, 'request-a', 'event-a', 'other-item', { title: 'Moved' }))
      .rejects.toMatchObject({ code: 'SCHEDULE_ITEM_NOT_FOUND' });
    expect(update).not.toHaveBeenCalled();
  });
});
