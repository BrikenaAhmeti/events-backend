import { guestEventUpdateSummary } from '../../../common/events/guest-event-update';

type Revision = NonNullable<Parameters<typeof guestEventUpdateSummary>[0]>;

// Keep the latest published edit and the latest schedule edit separate. Editing
// parking after moving a session must not hide the move, or revive an older time.
export function guestUpdates(records: Revision[]) {
  const updates = records.map(guestEventUpdateSummary).filter(update => update !== null);
  const latest = updates[0];
  const schedule = updates.map(update => update.details.filter(item => item.label.startsWith('Schedule: ')))
    .find(details => details.length);
  const describe = (details: typeof schedule) =>
    details?.map(item => item.text ?? `${item.label} changed.`).join(' ') || 'None recorded.';
  return {
    context: [
      `Latest published guest update: ${describe(latest?.details)}`,
      `Latest published schedule update: ${describe(schedule)}`,
    ].join('\n').slice(0, 6_000),
    // Common, unambiguous questions can be answered exactly from the notice.
    // Other languages, specific sessions and follow-ups use the same facts below.
    answer(question: string): string | undefined {
      const text = question.trim().toLowerCase().replace(/[?!.]+$/, '').trim();
      const match = /^(?:what (?:has )?changed|(?:(?:are there )?any |(?:what are the )?(?:latest |recent )?)(?:schedule |agenda )?(?:updates|changes))(?: (?:to|on|in) the (?:schedule|agenda|event))?$/.test(text);
      if (!match) return;
      const scheduleOnly = /\b(schedule|agenda)\b/.test(text);
      const details = scheduleOnly ? schedule : latest?.details;
      if (!details?.length) return scheduleOnly
        ? 'There are no recent schedule changes to report.'
        : 'The organizer hasn’t posted any updates yet.';
      if (details.some(item => !item.text)) return;
      const answer = details.map(item => item.text).join('\n\n');
      return answer.length <= 4_000 ? answer : undefined;
    },
  };
}
