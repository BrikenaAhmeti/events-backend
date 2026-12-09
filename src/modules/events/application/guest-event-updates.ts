import type { Event, Prisma, ScheduleItem } from '@prisma/client';
import type { OutboxService } from '../../../infrastructure/jobs/outbox.service';
import { GUEST_EVENT_UPDATE_ACTION } from '../../../common/events/guest-event-update';
import { queueWhatsAppEventUpdates } from '../../whatsapp/whatsapp-jobs';

export type ScheduleUpdateField = 'title' | 'startAt' | 'endAt' | 'location' | 'description' | 'category';
export type GuestEventChange = {
  label: string;
  before: string | null;
  after: string | null;
  scheduleFields?: Partial<Record<ScheduleUpdateField, string | null>>;
};
type EventDetails = Pick<Event,
  'name' | 'category' | 'description' | 'destination' | 'venue' | 'venueAddress' |
  'venueDetails' | 'restroomInformation' | 'accessibilityInformation' | 'parkingInformation' |
  'wifiInformation' | 'startAt' | 'endAt' | 'timezone' | 'organizerName' | 'organizerEmail'>;
type Fact = { key: string; value: string };

export function formatEventEmailDate(value: Date, timezone: string | null): string {
  const options: Intl.DateTimeFormatOptions = {
    dateStyle: 'full', timeStyle: 'short', timeZone: timezone || 'UTC',
  };
  try {
    return `${new Intl.DateTimeFormat('en-GB', options).format(value)} (${options.timeZone})`;
  } catch {
    return `${new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(value)} (UTC)`;
  }
}

const title = (value: string) => value.replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
const text = (value: string | null | undefined) => value?.trim() || null;

export function eventDetailChanges(before: EventDetails, after: EventDetails): GuestEventChange[] {
  const labels = {
    name: 'Event name', category: 'Event type', description: 'About the event',
    destination: 'Destination', venue: 'Venue', venueAddress: 'Venue address',
    venueDetails: 'Venue information', restroomInformation: 'Restroom information',
    accessibilityInformation: 'Accessibility', parkingInformation: 'Parking', wifiInformation: 'Wi-Fi',
    timezone: 'Time zone', organizerName: 'Organizer', organizerEmail: 'Organizer email',
  } as const;
  const changes: GuestEventChange[] = [];
  for (const key of Object.keys(labels) as Array<keyof typeof labels>) {
    const previous = text(before[key]);
    const current = text(after[key]);
    if (previous !== current) changes.push({
      label: labels[key], before: key === 'category' && previous ? title(previous) : previous,
      after: key === 'category' && current ? title(current) : current,
    });
  }
  for (const [key, label] of [['startAt', 'Start date and time'], ['endAt', 'End date and time']] as const) {
    if (before[key]?.getTime() !== after[key]?.getTime() ||
      (before.timezone !== after.timezone && (before[key] || after[key]))) changes.push({
      label,
      before: before[key] ? formatEventEmailDate(before[key], before.timezone) : null,
      after: after[key] ? formatEventEmailDate(after[key], after.timezone) : null,
    });
  }
  return changes;
}

export function eventFactChanges(before: Fact[], after: Fact[]): GuestEventChange[] {
  // The editor displays snake_case keys as titles; this presentation change alone is not an update.
  const identity = (key: string) => title(key).trim().toLowerCase();
  const previous = new Map(before.map((fact) => [identity(fact.key), fact]));
  const current = new Map(after.map((fact) => [identity(fact.key), fact]));
  return [...new Set([...previous.keys(), ...current.keys()])].flatMap((key) => {
    const oldFact = previous.get(key);
    const newFact = current.get(key);
    return text(oldFact?.value) === text(newFact?.value) ? [] : [{
      label: title(newFact?.key ?? oldFact!.key),
      before: text(oldFact?.value), after: text(newFact?.value),
    }];
  });
}

type ScheduleDetails = Pick<ScheduleItem, 'title' | 'description' | 'startAt' | 'endAt' | 'location' | 'category' | 'visibility'>;
export function scheduleChanges(
  before: ScheduleDetails | null, after: ScheduleDetails | null, timezone: string | null,
  updatedTimezone = timezone,
): GuestEventChange[] {
  const sharedBefore = before?.visibility === 'SHARED' ? before : null;
  const sharedAfter = after?.visibility === 'SHARED' ? after : null;
  const fields = (item: ScheduleDetails | null, zone: string | null) => item ? {
    title: item.title,
    startAt: formatEventEmailDate(item.startAt, zone),
    endAt: item.endAt ? formatEventEmailDate(item.endAt, zone) : null,
    location: item.location,
    description: item.description,
    category: item.category ? title(item.category) : null,
  } : null;
  const summary = (item: ReturnType<typeof fields>) => item ? [
    item.title,
    `Starts: ${item.startAt}`,
    item.endAt ? `Ends: ${item.endAt}` : null,
    item.location ? `Location: ${item.location}` : null,
    item.description,
    item.category ? `Category: ${item.category}` : null,
  ].filter(Boolean).join('\n') : null;
  const previousFields = fields(sharedBefore, timezone);
  const currentFields = fields(sharedAfter, updatedTimezone);
  const previous = summary(previousFields);
  const current = summary(currentFields);
  if (!previous && !current) return [];
  const change = { label: `Schedule: ${(sharedAfter ?? sharedBefore)!.title}`, before: previous, after: current };
  if (!previousFields || !currentFields) return [change];

  const scheduleFields = Object.fromEntries((Object.keys(currentFields) as ScheduleUpdateField[])
    .filter((field) => previousFields[field] !== currentFields[field])
    .map((field) => [field, currentFields[field]]));
  return Object.keys(scheduleFields).length ? [{ ...change, scheduleFields }] : [];
}

export async function queueGuestEventUpdates(
  transaction: Prisma.TransactionClient,
  event: Pick<Event, 'id' | 'clientId' | 'name' | 'status'>,
  changes: GuestEventChange[],
  outbox: OutboxService,
  requestId: string,
): Promise<number> {
  if (event.status !== 'PUBLISHED' || !changes.length) return 0;
  // Commit the notification alongside the change, independently of email delivery or worker instances.
  await transaction.auditLog.create({
    data: {
      clientId: event.clientId, eventId: event.id, action: GUEST_EVENT_UPDATE_ACTION,
      entityType: 'Event', entityId: event.id, requestId,
      metadata: { eventName: event.name, changes },
    },
  });
  // Select guests rather than invitations so resends cannot duplicate notifications.
  const guests = await transaction.guest.findMany({
    where: {
      eventId: event.id,
      invitations: { some: {
        type: 'PERSONALIZED', status: { in: ['SENT', 'ACCEPTED'] },
        sentAt: { not: null }, revokedAt: null,
      } },
    },
    select: { id: true },
  });
  for (let offset = 0; offset < guests.length; offset += 1_000) {
    await outbox.createMany(transaction, guests.slice(offset, offset + 1_000).map((guest) => ({
      type: 'EVENT_UPDATE_EMAIL', aggregateId: event.id, clientId: event.clientId, eventId: event.id,
      payload: { eventId: event.id, guestId: guest.id, eventName: event.name, changes },
    })));
  }
  await queueWhatsAppEventUpdates(transaction, event, changes, outbox);
  return guests.length;
}
