import type { Event } from '@prisma/client';
import type { GuestEventChange, ScheduleUpdateField } from '../events/application/guest-event-updates';
import { whatsappText } from './whatsapp-text';

function templateText(value: string, maximum: number): string {
  const plain = whatsappText(value).replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (plain.length <= maximum) return plain;
  const shortened = plain.slice(0, maximum - 1).replace(/\s+\S*$/, '').trimEnd();
  return `${shortened}…`;
}

type InvitationEvent = Pick<Event,
  'name' | 'organizerName' | 'startAt' | 'endAt' | 'timezone' | 'venue' | 'venueAddress' | 'destination'
> & { client: { name: string } };

function eventTime(event: Pick<InvitationEvent, 'startAt' | 'endAt' | 'timezone'>): string {
  if (!event.startAt) return 'Time to be confirmed';
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  };
  const formatter = (timeZone: string) => new Intl.DateTimeFormat('en-GB', { ...options, timeZone });
  let dateFormat: Intl.DateTimeFormat;
  try {
    dateFormat = formatter(event.timezone || 'UTC');
  } catch {
    dateFormat = formatter('UTC');
  }
  const parts = (date: Date) => {
    const { weekday, day, month, year, hour, minute, timeZoneName } = Object.fromEntries(
      dateFormat.formatToParts(date).map(({ type, value }) => [type, value]),
    );
    return {
      day: `${weekday} ${day} ${month} ${year}`,
      time: `${hour}:${minute}`,
      zone: timeZoneName,
    };
  };
  const start = parts(event.startAt);
  if (!event.endAt) return `${start.day}, ${start.time} ${start.zone}`;
  const end = parts(event.endAt);
  if (start.day === end.day && start.zone === end.zone)
    return `${start.day}, ${start.time}–${end.time} ${end.zone}`;
  const startZone = start.zone !== end.zone ? ` ${start.zone}` : '';
  return `${start.day}, ${start.time}${startZone} to ${end.day}, ${end.time} ${end.zone}`;
}

function eventLocation(event: InvitationEvent): string {
  const clean = (value: string | null) => value ? whatsappText(value).replace(/\s+/g, ' ').trim() : '';
  const venue = clean(event.venue);
  const address = clean(event.venueAddress);
  const city = clean(event.destination);
  const includes = (part: string, other: string) => part.toLowerCase().includes(other.toLowerCase());
  // Multi-site venues already describe each stop. Don't append the street-by-street itinerary.
  const itinerary = /\bday\s*\d|\bmultiple (?:locations|venues)/i.test(venue);
  let place = venue;
  if (!itinerary && address && !includes(venue, address)) {
    const combined = includes(address, venue) ? address : `${venue}, ${address}`;
    if (combined.length <= 160) place = combined;
  }
  if (city && !includes(place, city) && place.length + city.length + 2 <= 160)
    place = place ? `${place.replace(/\.$/, '')}, ${city}` : city;
  if (place.length > 160 || (!place && address)) {
    return `${city && city.length < 80 ? city + '. ' : ''}Ask me for directions to your session.`;
  }
  return place || 'Venue to be confirmed';
}

function sentence(value: string): string {
  const text = value.trim();
  return !text || /[.!?…]$/.test(text) ? text : `${text}.`;
}

const changeIntroductions: Record<string, string> = {
  'Event name': 'The event is now called',
  'Event type': 'The event type is now',
  Destination: 'The event will now take place in',
  Venue: 'The venue is now',
  'Venue address': 'The venue address is now',
  'Start date and time': 'The event now starts on',
  'End date and time': 'The event now ends on',
  'Time zone': 'The time zone is now',
  Organizer: 'The organizer is now',
  'Organizer email': 'You can now reach the organizer at',
};

function readScheduleSummary(summary: string): Record<ScheduleUpdateField, string | null> {
  const [title, ...lines] = summary.split('\n');
  const read = (prefix: string, fromEnd = false) => {
    const line = fromEnd ? lines.at(-1) : lines[0];
    if (!line?.startsWith(prefix)) return null;
    if (fromEnd) lines.pop();
    else lines.shift();
    return line.slice(prefix.length);
  };
  const startAt = read('Starts: ');
  const endAt = read('Ends: ');
  const location = read('Location: ');
  const category = read('Category: ', true);
  return { title, startAt, endAt, location, description: lines.join('\n') || null, category };
}

function describeScheduleUpdate(
  title: string, before: string, after: string, fields?: GuestEventChange['scheduleFields'],
): string {
  if (!fields) {
    const previous = readScheduleSummary(before);
    const current = readScheduleSummary(after);
    fields = Object.fromEntries((Object.keys(current) as ScheduleUpdateField[])
      .filter((field) => previous[field] !== current[field])
      .map((field) => [field, current[field]]));
  }
  const oldTitle = templateText(before.split('\n', 1)[0], 90);
  const introductions: Record<ScheduleUpdateField, string> = {
    title: `${oldTitle} is now called`,
    startAt: `${title} now starts on`,
    endAt: `${title} now ends on`,
    location: `${title} has moved to`,
    description: `Updated details for ${title}.`,
    category: `The category for ${title} is now`,
  };
  const removals: Partial<Record<ScheduleUpdateField, string>> = {
    endAt: `The end time for ${title} is no longer listed.`,
    location: `The location for ${title} is no longer listed.`,
    description: `The details for ${title} have been removed.`,
    category: `The category for ${title} is no longer listed.`,
  };
  const details = (Object.entries(fields) as [ScheduleUpdateField, string | null][]).map(([field, value]) =>
    value
      ? sentence(`${introductions[field]} ${templateText(value, 145)}`)
      : removals[field] ?? '',
  ).filter(Boolean).join(' ');
  return details || `${title} has changed. Ask me for the latest details.`;
}

function describeChange({ label, before, after, scheduleFields }: GuestEventChange): string {
  if (label === 'Event status' && after === 'Cancelled') return 'The event has been cancelled.';
  if (label.startsWith('Schedule: ')) {
    const title = templateText(label.slice('Schedule: '.length), 90);
    if (!after) return `${title} has been removed from the schedule.`;
    if (before) return describeScheduleUpdate(title, before, after, scheduleFields);
    const [, ...lines] = after.split('\n');
    const details = lines.map((line) => sentence(line
      .replace(/^Starts: /, 'It starts on ')
      .replace(/^Ends: /, 'It ends on ')
      .replace(/^Location: /, 'The location is ')
      .replace(/^Category: /, 'The category is '))).join(' ');
    const heading = `${title} has been added to the schedule.`;
    return details ? `${heading} ${templateText(details, 215)}` : heading;
  }
  const field = templateText(label.replace('About the event', 'Event description'), 90);
  if (!after) return `${field} is no longer listed.`;
  const introduction = Object.hasOwn(changeIntroductions, label) ? changeIntroductions[label] : `${field} has changed.`;
  return sentence(`${introduction} ${templateText(after, 135)}`);
}

export function invitationTemplateBody(guest: string, event: InvitationEvent): string[] {
  return [
    templateText(guest, 70),
    templateText(event.name, 120),
    templateText(event.organizerName?.trim() || event.client.name, 90),
    templateText(eventTime(event), 180),
    templateText(eventLocation(event), 160),
  ];
}

export function updateTemplateBody(
  guest: string,
  event: Pick<InvitationEvent, 'name' | 'organizerName' | 'client'>,
  changes: GuestEventChange[],
): string[] {
  const details = templateText(changes.map(describeChange).join(' '), 490);
  return [
    templateText(guest, 70),
    templateText(event.organizerName?.trim() || event.client.name, 90),
    templateText(event.name, 120),
    details,
  ];
}
