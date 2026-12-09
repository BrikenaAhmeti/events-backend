import { scheduleChanges } from '../events/application/guest-event-updates';
import { invitationTemplateBody, updateTemplateBody } from './whatsapp-templates';

describe('WhatsApp template values', () => {
  const event = {
    name: 'Riverside Forum',
    organizerName: null,
    client: { name: 'Riverfront Events' },
    startAt: new Date('2027-05-12T06:00:00Z'),
    endAt: new Date('2027-05-12T14:00:00Z'),
    timezone: 'Europe/Athens',
    venue: 'Riverside Conference Centre',
    venueAddress: '10 River Road',
    destination: null,
  };

  it('uses local time and repeats the date only when the event spans different days', () => {
    expect(invitationTemplateBody('Avery', event)).toEqual([
      'Avery',
      'Riverfront Events',
      'Riverside Forum',
      'Wednesday 12 May 2027 from 09.00 to 17.00 EEST',
      'Riverside Conference Centre, 10 River Road',
    ]);
    const overnight = { ...event, endAt: new Date('2027-05-13T14:00:00Z') };
    expect(invitationTemplateBody('Avery', overnight)[3])
      .toBe('Wednesday 12 May 2027 at 09.00 EEST to Thursday 13 May 2027 at 17.00 EEST');
  });

  it('turns schedule changes into sentences and leaves embedded links usable', () => {
    const schedule = scheduleChanges(null, {
      title: 'Dinner',
      description: 'Dinner is from 18:30–20:00',
      startAt: new Date('2027-05-12T15:30:00Z'),
      endAt: null,
      location: 'West Hall',
      category: null,
      visibility: 'SHARED',
    }, event.timezone);
    const [, , , summary] = updateTemplateBody('Avery', event, [
      ...schedule,
      { label: 'Parking', before: null, after: 'Updated hours: 08:00–18:00; map at https://example.test/map' },
    ]);
    expect(summary).toContain('Dinner has been added to the schedule. Starts on Wednesday, 12 May 2027 at 18.30');
    expect(summary).toContain('Location is West Hall. Dinner is from 18.30 to 20.00.');
    expect(summary).toContain('Updated hours 08.00 to 18.00. Map at https://example.test/map');
    expect(summary.replace('https://example.test/map', '')).not.toMatch(/[:;–—]/);
  });

  const dinner = {
    title: 'Dinner',
    description: 'A seated dinner will follow.',
    startAt: new Date('2027-05-12T15:30:00Z'),
    endAt: new Date('2027-05-12T17:00:00Z'),
    location: 'Cedar Hall',
    category: 'DINNER',
    visibility: 'SHARED',
  } as const;

  it('names the new room without repeating the time or other unchanged details', () => {
    const changes = scheduleChanges(dinner, { ...dinner, location: 'River Lounge' }, event.timezone);
    expect(updateTemplateBody('Avery', event, changes)[3]).toBe('Dinner has moved to River Lounge.');
  });

  it('reports both a time change and a cleared room on one update', () => {
    const changes = scheduleChanges(dinner, {
      ...dinner, startAt: new Date('2027-05-12T16:00:00Z'), location: null,
    }, event.timezone);
    expect(updateTemplateBody('Avery', event, changes)[3]).toBe(
      'Dinner now starts on Wednesday, 12 May 2027 at 19.00 (Europe/Athens). The location for Dinner is no longer listed.',
    );
  });

  it('finds the changed field in updates queued before field details were added', () => {
    const [change] = scheduleChanges(dinner, { ...dinner, location: 'River Lounge' }, event.timezone);
    const { label, before, after } = change;
    expect(updateTemplateBody('Avery', event, [{ label, before, after }])[3]).toBe('Dinner has moved to River Lounge.');
  });
});
