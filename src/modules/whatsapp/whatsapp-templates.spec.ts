import { scheduleChanges } from '../events/application/guest-event-updates';
import { chatUpdateText, invitationTemplateBody, updateTemplateBody } from './whatsapp-templates';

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
      'Riverside Forum',
      'Riverfront Events',
      'Wed 12 May 2027, 09:00–17:00 EEST',
      'Riverside Conference Centre, 10 River Road',
    ]);
    const overnight = { ...event, endAt: new Date('2027-05-13T14:00:00Z') };
    expect(invitationTemplateBody('Avery', overnight)[3])
      .toBe('Wed 12 May 2027, 09:00 to Thu 13 May 2027, 17:00 EEST');
  });

  it('keeps the venue itinerary intact without duplicating it or cutting through an address', () => {
    const venue = 'Day 1: Agora Modiano. Day 2: Warehouses C and D, Port of Thessaloniki. Closing party: Ypsilon.';
    const body = invitationTemplateBody('**Avery**', {
      ...event, venue, venueAddress: 'Day 1: Agora Modiano, Ermou and Vasileos Irakleiou Street, 546...', destination: 'Thessaloniki',
      startAt: new Date('2026-12-16T16:30:00Z'), endAt: new Date('2026-12-17T20:00:00Z'),
    });
    expect(body[0]).toBe('Avery');
    expect(body[3]).toBe('Wed 16 Dec 2026, 18:30 to Thu 17 Dec 2026, 22:00 EET');
    expect(body[4]).toBe(venue);
    expect(invitationTemplateBody('Avery', { ...event, venue: null, venueAddress: null })[4]).toBe('Venue to be confirmed');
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
    expect(summary).toContain('Dinner has been added to the schedule. It starts on Wednesday, 12 May 2027 at 18:30');
    expect(summary).toContain('The location is West Hall. Dinner is from 18:30–20:00.');
    expect(summary).toContain('Updated hours: 08:00–18:00; map at https://example.test/map');
    expect(summary).not.toContain('*');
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
      'Dinner now starts on Wednesday, 12 May 2027 at 19:00 (Europe/Athens). The location for Dinner is no longer listed.',
    );
  });

  it('includes multiple changes in an active conversation beyond the template length', () => {
    const changes = Array.from({ length: 18 }, (_, index) => {
      const session = { ...dinner, title: `Session ${index + 1}` };
      return scheduleChanges(session, { ...session, location: 'North Pavilion' }, event.timezone)[0];
    });
    const message = chatUpdateText('**Forum**', changes);
    expect(message).toContain('Session 18 has moved to North Pavilion.');
    expect(message).not.toMatch(/\*|Cedar Hall/);
    expect(updateTemplateBody('Avery', event, changes)[3].length).toBeLessThanOrEqual(490);
  });

  it('finds the changed field in updates queued before field details were added', () => {
    const [change] = scheduleChanges(dinner, { ...dinner, location: 'River Lounge' }, event.timezone);
    const { label, before, after } = change;
    expect(updateTemplateBody('Avery', event, [{ label, before, after }])[3]).toBe('Dinner has moved to River Lounge.');
  });
});
