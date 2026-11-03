import { buildEmail, type EmailBrand } from '../../../infrastructure/email/email-template';
import type { GuestEventChange } from '../../events/application/guest-event-updates';

export function buildGuestEventUpdateEmail(input: {
  brand: EmailBrand;
  companyName: string;
  guestName: string;
  eventName: string;
  changes: GuestEventChange[];
  eventUrl: string;
}) {
  return buildEmail({
    brand: input.brand,
    hostName: input.companyName,
    subject: `${input.companyName}: an update to ${input.eventName}`,
    preheader: `The event creator has updated ${input.eventName}. Please review the changes before your visit.`,
    eyebrow: 'Event update',
    heading: input.eventName,
    greeting: input.guestName.trim() ? `Hello ${input.guestName.trim()},` : 'Hello,',
    paragraphs: [
      `The event creator has updated the details for ${input.eventName}. We’re writing to keep you informed so you can plan your visit with confidence.`,
      'Please review the changes below. These details replace the corresponding information shared previously.',
    ],
    details: input.changes.map((change) => ({
      label: change.label,
      value: change.before === null ? `Added:\n${change.after}`
        : change.after === null ? `Removed:\n${change.before}`
          : `Previously:\n${change.before}\n\nUpdated:\n${change.after}`,
    })),
    action: { label: 'View event details', url: input.eventUrl },
    afterAction: `Open the event page for the latest information and access to your ${input.brand.productName} guest concierge. If prompted, use the name and email address on your invitation.`,
    notice: 'Your place on the guest list is unchanged. Please contact the event creator if you have questions about these updates.',
    reason: `Sent for ${input.companyName} through ${input.brand.productName}. You received this update because you were invited to ${input.eventName}.`,
  });
}
