import { guestEventUpdateSummary, summarizeGuestUpdates, type GuestEventChange } from '../../../common/events/guest-event-update';
import { scheduleChanges } from '../../events/application/guest-event-updates';
import { guestUpdates } from './guest-updates';

const dinner = {
  id: 'session-one', title: 'Dinner', visibility: 'SHARED', location: 'East Hall',
  startAt: new Date('2027-06-10T14:00:00Z'), endAt: null, description: null, category: null,
};
const later = { ...dinner, startAt: new Date('2027-06-10T16:00:00Z'), location: 'West Hall' };
const moved = { ...later, location: '**River Lounge**' };
const zone = 'Europe/Athens';
const revision = (id: string, changes: GuestEventChange[]) => ({
  id, createdAt: new Date(), metadata: { eventName: 'Forum', changes, actorEmail: 'staff@private.test' },
});

describe('published guest updates', () => {
  it('reports the current local time and only the last room across rapid edits', () => {
    const first = revision('a', scheduleChanges(dinner, later, zone));
    const second = revision('b', scheduleChanges(later, moved, zone));
    const update = summarizeGuestUpdates([first, second]);
    expect(update?.details).toHaveLength(1);
    expect(update?.details[0].text).toContain('19:00 (Europe/Athens)');
    expect(update?.details[0].text).toContain('Dinner has moved to River Lounge.');
    expect(JSON.stringify(update)).not.toMatch(/West Hall|East Hall|staff@|17:00|\*/);
  });

  it('replaces a move with a removal without sharing staff text or old details', () => {
    const privateItem = { ...moved, title: 'Staff briefing', visibility: 'STAFF', location: 'Back office' };
    const edit = revision('a', scheduleChanges(dinner, moved, zone));
    const removal = revision('b', scheduleChanges(moved, privateItem, zone));
    expect(summarizeGuestUpdates([edit, removal])?.details[0].text).toBe('Dinner has been removed from the schedule.');
    const recent = guestUpdates([removal, edit]);
    expect(recent.answer('What changed?')).toBe('Dinner has been removed from the schedule.');
    expect(recent.context).not.toMatch(/Staff briefing|Back office|River Lounge|East Hall|staff@/);
  });

  it('keeps separate sessions with the same title and ignores unexpected metadata', () => {
    const second = { ...later, id: 'session-two' };
    const [first] = scheduleChanges(dinner, moved, zone);
    const update = guestEventUpdateSummary(revision('a', [
      { ...first, scheduleFields: { ...first.scheduleFields, ...{ privateNote: 'Private note' } } },
      ...scheduleChanges(null, second, zone),
    ]));
    expect(update?.details.map(item => item.key)).toEqual([dinner.id, second.id]);
    expect(update?.details[1].text).toContain('Dinner has been added to the schedule.');
    expect(JSON.stringify(update)).not.toContain('Private note');
  });

  it('distinguishes general updates from schedule questions after an unrelated edit', () => {
    const recent = guestUpdates([
      revision('b', [{ label: 'Venue', before: 'Old Pavilion', after: 'New Pavilion' }]),
      revision('a', scheduleChanges(dinner, moved, zone)),
    ]);
    expect(recent.answer('What are the latest changes?')).toBe('The venue is now New Pavilion.');
    expect(recent.answer('What changed in the schedule?')).toContain('River Lounge');
    expect(recent.context).toContain('New Pavilion');
    expect(recent.context).toContain('19:00 (Europe/Athens)');
    expect(recent.context).not.toMatch(/East Hall|Old Pavilion|staff@/);
    expect(recent.answer('Τι άλλαξε στο πρόγραμμα;')).toBeUndefined();
    expect(recent.answer('Where is dinner?')).toBeUndefined();
  });

  it('never invents changes from the current schedule or malformed entries', () => {
    const recent = guestUpdates([{ id: 'bad', createdAt: new Date(), metadata: { actorName: 'Editor' } }]);
    expect(recent.answer('Any updates?')).toContain('hasn’t posted');
    expect(recent.answer('Schedule changes?')).toContain('no recent schedule changes');
    expect(recent.context).not.toContain('Editor');
  });
});
