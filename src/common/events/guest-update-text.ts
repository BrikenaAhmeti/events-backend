import type { GuestEventChange, ScheduleUpdateField } from './guest-event-update';
import { plainMessageText } from './plain-message-text';

export function shortText(value: string, maximum: number): string {
  const plain = plainMessageText(value).replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (plain.length <= maximum) return plain;
  const shortened = plain.slice(0, maximum - 1).replace(/\s+\S*$/, '').trimEnd();
  return `${shortened}…`;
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
  const introductions: Record<ScheduleUpdateField, string> = {
    title: 'The session is now called',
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
      ? sentence(`${introductions[field]} ${shortText(value, 145)}`)
      : removals[field] ?? '',
  ).filter(Boolean).join(' ');
  return details || `${title} has changed. Ask me for the latest details.`;
}

export function describeChange({ label, before, after, scheduleFields }: GuestEventChange): string {
  if (label === 'Event status' && after === 'Cancelled') return 'The event has been cancelled.';
  if (label.startsWith('Schedule: ')) {
    const title = shortText(label.slice('Schedule: '.length), 90);
    if (!after) return `${title} has been removed from the schedule.`;
    if (before) return describeScheduleUpdate(title, before, after, scheduleFields);
    const [, ...lines] = after.split('\n');
    const details = lines.map((line) => sentence(line
      .replace(/^Starts: /, 'It starts on ')
      .replace(/^Ends: /, 'It ends on ')
      .replace(/^Location: /, 'The location is ')
      .replace(/^Category: /, 'The category is '))).join(' ');
    const heading = `${title} has been added to the schedule.`;
    return details ? `${heading} ${shortText(details, 215)}` : heading;
  }
  const field = shortText(label.replace('About the event', 'Event description'), 90);
  if (!after) return `${field} is no longer listed.`;
  const introduction = Object.hasOwn(changeIntroductions, label) ? changeIntroductions[label] : `${field} has changed.`;
  return sentence(`${introduction} ${shortText(after, 135)}`);
}
