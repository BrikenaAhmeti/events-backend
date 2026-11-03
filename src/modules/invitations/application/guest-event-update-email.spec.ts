import { buildGuestEventUpdateEmail } from './guest-event-update-email';

describe('buildGuestEventUpdateEmail', () => {
  it('clearly explains updates, additions, and removals with Feliam branding and an event link', () => {
    const email = buildGuestEventUpdateEmail({
      brand: { productName: 'Feliam', websiteUrl: 'https://feliam.com', supportEmail: 'info@feliam.com' },
      companyName: 'Northstar Events', guestName: ' Avery ', eventName: 'Leadership Forum',
      eventUrl: 'https://app.feliam.com/e/leadership-forum',
      changes: [
        { label: 'Venue', before: 'Old hall', after: 'Grand Pavilion' },
        { label: 'Parking', before: null, after: 'East entrance' },
        { label: 'Shuttle', before: 'Hotel pickup', after: null },
      ],
    });
    expect(email.subject).toBe('Northstar Events: an update to Leadership Forum');
    expect(email.text).toContain('Hello Avery,');
    expect(email.text).toContain('The event creator has updated the details for Leadership Forum.');
    expect(email.html).toContain('The event creator has updated Leadership Forum.');
    expect(email.text).not.toContain('Northstar Events has updated');
    expect(email.text).toContain('Previously:\nOld hall\n\nUpdated:\nGrand Pavilion');
    expect(email.text).toContain('Added:\nEast entrance');
    expect(email.text).toContain('Removed:\nHotel pickup');
    expect(email.text).toContain('Your place on the guest list is unchanged.');
    expect(email.html).toContain('cid:feliam-logo');
    expect(email.html).toContain('Hosted by Northstar Events');
    expect(email.html).toContain('href="https://app.feliam.com/e/leadership-forum"');
    expect(email.attachments?.map(({ contentId }) => contentId)).toEqual(['feliam-logo']);
  });

  it('escapes organizer-provided content and strips newlines from the subject', () => {
    const email = buildGuestEventUpdateEmail({
      brand: { productName: 'Feliam', websiteUrl: 'https://feliam.com', supportEmail: 'info@feliam.com' },
      companyName: 'Northstar\r\nEvents', guestName: '', eventName: '<Forum>',
      eventUrl: 'https://app.feliam.com/e/forum',
      changes: [{ label: '<Venue>', before: null, after: '<script>alert("x")</script>' }],
    });
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;Venue&gt;');
    expect(email.text).toContain('Hello,');
  });
});
