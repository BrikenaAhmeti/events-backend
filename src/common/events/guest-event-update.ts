import { z } from 'zod';

export const GUEST_EVENT_UPDATE_ACTION = 'GUEST_EVENT_UPDATED';

const updateMetadataSchema = z.object({
  eventName: z.string(),
  changes: z.array(z.object({ label: z.string(), before: z.string().nullable(), after: z.string().nullable() })),
});

// Only return guest-facing labels. Audit actors, contact details, and internal metadata stay on the server.
export function guestEventUpdateSummary(record?: { id: string; createdAt: Date; metadata: unknown }) {
  if (!record) return null;
  const parsed = updateMetadataSchema.safeParse(record.metadata);
  if (!parsed.success || !parsed.data.changes.length) return null;
  return {
    id: record.id,
    createdAt: record.createdAt,
    eventName: parsed.data.eventName,
    fields: [...new Set(parsed.data.changes.map(({ label }) => label))],
  };
}
