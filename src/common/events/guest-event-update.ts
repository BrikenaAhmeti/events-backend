import { z } from 'zod';
import { describeChange, shortText } from './guest-update-text';

export const GUEST_EVENT_UPDATE_ACTION = 'GUEST_EVENT_UPDATED';
export const guestUpdateFields = { id: true, createdAt: true, metadata: true } as const;
export const latestGuestUpdate = {
  where: { action: GUEST_EVENT_UPDATE_ACTION },
  orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
  take: 1,
  select: guestUpdateFields,
};

const value = z.string().nullable();
const scheduleFields = z.object({
  title: value, startAt: value, endAt: value, location: value, description: value, category: value,
}).partial();
const changeSchema = z.object({
  label: z.string(), before: value, after: value,
  scheduleId: z.string().optional(), scheduleFields: scheduleFields.optional(),
});
const updateMetadataSchema = z.object({ eventName: z.string(), changes: z.array(changeSchema).min(1) });

export type ScheduleUpdateField = keyof z.infer<typeof scheduleFields>;
export type GuestEventChange = z.infer<typeof changeSchema>;
type RecordInput = { id: string; createdAt: Date; metadata: unknown };

// Only describe values already visible on the guest page. Custom facts, contacts
// and any unknown fields retain their labels, never their raw audit values.
const publicDetails = new Set([
  'Event name', 'Venue', 'Venue address', 'Destination', 'Time zone', 'Start date and time', 'End date and time',
]);

export function guestEventUpdateSummary(record?: RecordInput) {
  return summarizeGuestUpdates(record ? [record] : []);
}

// Records are in chronological order. A later move or removal supersedes earlier
// instructions about that session, even if the title changed between polls.
export function summarizeGuestUpdates(records: RecordInput[]) {
  const changes = new Map<string, GuestEventChange>();
  let revision: { id: string; createdAt: Date; eventName: string } | undefined;
  for (const { id, createdAt, metadata } of records) {
    const parsed = updateMetadataSchema.safeParse(metadata);
    if (!parsed.success) continue;
    revision = { id, createdAt, eventName: parsed.data.eventName };
    for (const change of parsed.data.changes) {
      const key = change.scheduleId ?? change.label;
      const previous = changes.get(key);
      if (previous && change.after && previous.after && change.label.startsWith('Schedule: ')) {
        change.before = previous.before;
        change.scheduleFields = previous.scheduleFields && change.scheduleFields
          ? { ...previous.scheduleFields, ...change.scheduleFields } : undefined;
      }
      changes.set(key, change);
    }
  }
  if (!revision) return null;
  const details = Array.from(changes, ([key, change]) => ({
    key,
    label: shortText(change.label, 220),
    text: change.label.startsWith('Schedule: ') || publicDetails.has(change.label)
      ? describeChange(change) : null,
  }));
  return { ...revision, fields: [...new Set(details.map(item => item.label))], details };
}
