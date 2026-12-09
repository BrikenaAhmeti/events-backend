import type { Event, Prisma, ScheduleItem } from '@prisma/client';
import type { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import { eventDetailChanges, eventFactChanges, formatEventEmailDate, queueGuestEventUpdates, scheduleChanges } from './guest-event-updates';

const event = {
  id: 'event-a', clientId: 'client-a', name: 'Leadership Forum', status: 'PUBLISHED',
  venue: 'Riverside Hall', timezone: 'Europe/Lisbon',
  startAt: new Date('2027-10-12T08:00:00Z'), endAt: new Date('2027-10-12T17:00:00Z'),
} as Event;
const dinner = {
  title: 'Dinner', visibility: 'SHARED', startAt: new Date('2027-10-12T18:00:00Z'),
  endAt: null, description: null, location: 'Hall', category: null,
} as ScheduleItem;

describe('guest-facing event changes', () => {
  it('ignores unchanged values, equal instants, and internal settings', () => {
    expect(eventDetailChanges(event, { ...event, startAt: new Date('2027-10-12T09:00:00+01:00') })).toEqual([]);
    expect(eventDetailChanges(event, { ...event, configuration: { private: 'changed' } } as Event)).toEqual([]);
  });

  it('describes changed and cleared fields and uses the correct old and new time zones', () => {
    const changes = eventDetailChanges(event, { ...event, venue: null, timezone: 'Europe/Athens' });
    expect(changes).toContainEqual({ label: 'Venue', before: 'Riverside Hall', after: null });
    expect(changes.find(({ label }) => label === 'Start date and time')).toMatchObject({
      before: expect.stringContaining('09:00 (Europe/Lisbon)') as string,
      after: expect.stringContaining('11:00 (Europe/Athens)') as string,
    });
    expect(formatEventEmailDate(event.startAt!, 'invalid/timezone')).toContain('08:00 (UTC)');
  });

  it('compares actual additional details and ignores ordering or title formatting alone', () => {
    const before = [{ key: 'dress_code', value: 'Formal' }, { key: 'Transfers', value: 'Lobby at 8' }];
    expect(eventFactChanges(before, [...before].reverse().map((fact) => ({ ...fact, key: fact.key === 'dress_code' ? 'Dress Code' : fact.key })))).toEqual([]);
    expect(eventFactChanges(before, [{ key: 'dress_code', value: 'Casual' }])).toEqual([
      { label: 'Dress Code', before: 'Formal', after: 'Casual' },
      { label: 'Transfers', before: 'Lobby at 8', after: null },
    ]);
  });

  it('keeps staff items private, including transitions in and out of the guest schedule', () => {
    const privateItem = { ...dinner, title: 'Private staff briefing', visibility: 'STAFF' };
    expect(scheduleChanges(null, privateItem, 'UTC')).toEqual([]);
    expect(scheduleChanges(privateItem, { ...privateItem, location: 'Secret' }, 'UTC')).toEqual([]);
    expect(scheduleChanges(dinner, { ...dinner }, 'UTC')).toEqual([]);
    const removed = scheduleChanges(dinner, privateItem, 'UTC');
    expect(removed).toEqual([{ label: 'Schedule: Dinner', before: expect.stringContaining('Dinner') as string, after: null }]);
    expect(JSON.stringify(removed)).not.toContain('Private staff briefing');
    expect(scheduleChanges(privateItem, dinner, 'UTC')[0]).toMatchObject({ before: null, after: expect.stringContaining('Dinner') as string });
  });
});

describe('queueGuestEventUpdates', () => {
  const changes = [{ label: 'Venue', before: 'Old hall', after: 'New hall' }];

  it('queues every invited guest in batches without limiting recipients to the first page', async () => {
    const guests = Array.from({ length: 1_005 }, (_, index) => ({ id: `guest-${index}` }));
    const findMany = vi.fn().mockResolvedValue(guests);
    const create = vi.fn();
    const transaction = {
      guest: { findMany }, auditLog: { create }, whatsAppDelivery: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as Prisma.TransactionClient;
    const outbox = { createMany: vi.fn<OutboxService['createMany']>().mockResolvedValue({ count: 1 }) };
    expect(await queueGuestEventUpdates(transaction, event, changes, outbox as unknown as OutboxService, 'request-a')).toBe(1_005);
    expect(create).toHaveBeenCalledWith({ data: {
      clientId: event.clientId, eventId: event.id, action: 'GUEST_EVENT_UPDATED',
      entityType: 'Event', entityId: event.id, requestId: 'request-a', metadata: { eventName: event.name, changes },
    } });
    expect(findMany).toHaveBeenCalledWith({
      where: { eventId: event.id, invitations: { some: {
        type: 'PERSONALIZED', status: { in: ['SENT', 'ACCEPTED'] }, sentAt: { not: null }, revokedAt: null,
      } } }, select: { id: true },
    });
    expect(outbox.createMany.mock.calls.map((call) => call[1].length)).toEqual([1_000, 5]);
    expect(outbox.createMany.mock.calls[1][1][4]).toMatchObject({
      type: 'EVENT_UPDATE_EMAIL', eventId: event.id,
      payload: { eventId: event.id, guestId: 'guest-1004', eventName: event.name, changes },
    });
    expect(outbox.createMany.mock.calls[0][0]).toBe(transaction);
  });

  it('records an in-app update even without email recipients, but stays silent for drafts and unchanged saves', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const create = vi.fn();
    const transaction = {
      guest: { findMany }, auditLog: { create }, whatsAppDelivery: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as Prisma.TransactionClient;
    const outbox = { createMany: vi.fn() };
    for (const status of ['DRAFT', 'READY', 'CANCELLED', 'ARCHIVED'] as const)
      expect(await queueGuestEventUpdates(transaction, { ...event, status }, changes, outbox as unknown as OutboxService, 'request-a')).toBe(0);
    expect(await queueGuestEventUpdates(transaction, event, [], outbox as unknown as OutboxService, 'request-a')).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(await queueGuestEventUpdates(transaction, event, changes, outbox as unknown as OutboxService, 'request-a')).toBe(0);
    expect(create).toHaveBeenCalledOnce();
    expect(outbox.createMany).not.toHaveBeenCalled();
  });
});
