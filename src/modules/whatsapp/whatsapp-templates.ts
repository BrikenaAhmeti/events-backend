import type { Event } from '@prisma/client';
import type { GuestEventChange } from '../../common/events/guest-event-update';
import { describeChange, shortText as templateText } from '../../common/events/guest-update-text';
import { whatsappText } from './whatsapp-text';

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

export function invitationTemplateBody(guest: string, event: InvitationEvent): string[] {
  return [
    templateText(guest, 70),
    templateText(event.name, 120),
    templateText(event.organizerName?.trim() || event.client.name, 90),
    templateText(eventTime(event), 180),
    templateText(eventLocation(event), 160),
  ];
}

export function chatUpdateText(eventName: string, changes: GuestEventChange[]) {
  const summary = templateText(changes.map(describeChange).join(' '), 3_500);
  return `${templateText(eventName, 120)}\n\n${summary}\n\nReply here if you have any questions.`;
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
