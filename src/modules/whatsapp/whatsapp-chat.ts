import type { GuestNotice } from '../concierge/application/guest-notices';

export const notices = {
  welcome: {
    en: 'Welcome! I’m Feliam, your event assistant. What would you like to know about the schedule, directions or check-in?',
    el: 'Καλώς ήρθατε! Είμαι ο Feliam, ο ψηφιακός βοηθός της εκδήλωσης. Τι θα θέλατε να μάθετε για το πρόγραμμα, τις οδηγίες πρόσβασης ή την είσοδο;',
  },
  choose: {
    en: 'Which events would you like to ask about? Reply with a name, one or more numbers (for example, 1, 2), or ALL. Send EVENTS any time to switch.',
    el: 'Για ποιες εκδηλώσεις ενδιαφέρεστε; Στείλτε το όνομα μιας εκδήλωσης, έναν ή περισσότερους αριθμούς (π.χ. 1, 2) ή «Όλες». Για να αλλάξετε επιλογή, γράψτε «Εκδηλώσεις».',
  },
  switch: {
    en: 'You have another active invitation. Reply with 1 to open this event.',
    el: 'Έχετε άλλη μία ενεργή πρόσκληση. Στείλτε 1 για να ανοίξετε την εκδήλωση.',
  },
  selected: {
    en: 'What would you like to know? I’ll answer separately for each selected event. Send EVENTS to change your selection.',
    el: 'Τι θα θέλατε να μάθετε; Θα απαντήσω ξεχωριστά για κάθε εκδήλωση που επιλέξατε. Για να αλλάξετε επιλογή, γράψτε «Εκδηλώσεις».',
  },
  shared: {
    en: 'There are several invitations for this event on this number. Tap Start chat on your own invitation or reply to it here in WhatsApp.',
    el: 'Στον αριθμό αυτό έχουν σταλεί περισσότερες από μία προσκλήσεις για την ίδια εκδήλωση. Πατήστε «Start chat» στη δική σας πρόσκληση ή απαντήστε σε αυτήν εδώ στο WhatsApp.',
  },
  ended: {
    en: 'Thank you for getting in touch. This event has ended, and the guest chat is now closed. For further assistance, please contact the event team.',
    el: 'Ευχαριστούμε για το μήνυμά σας. Η εκδήλωση ολοκληρώθηκε και η συνομιλία με τον ψηφιακό βοηθό έχει κλείσει. Για περισσότερες πληροφορίες, επικοινωνήστε με τους διοργανωτές.',
  },
  cancelled: {
    en: 'This event has been cancelled. If you have any questions, please contact the event team.',
    el: 'Η εκδήλωση έχει ακυρωθεί. Για τυχόν ερωτήσεις, επικοινωνήστε με τους διοργανωτές.',
  },
  inactive: {
    en: 'I couldn’t find an active invitation for this chat. Please contact the event team for help.',
    el: 'Δεν βρήκα ενεργή πρόσκληση για αυτή τη συνομιλία. Για βοήθεια, επικοινωνήστε με τους διοργανωτές.',
  },
  help: {
    en: 'Ask me about the schedule, directions or check-in here in WhatsApp. You can also contact the event team by email.',
    el: 'Μπορείτε να με ρωτήσετε εδώ στο WhatsApp για το πρόγραμμα, τις οδηγίες πρόσβασης ή την είσοδο. Μπορείτε επίσης να επικοινωνήσετε με τους διοργανωτές μέσω email.',
  },
  stop: {
    en: 'You’ve unsubscribed from Feliam messages on WhatsApp.',
    el: 'Δεν θα λαμβάνετε πλέον μηνύματα από το Feliam στο WhatsApp.',
  },
} satisfies Record<string, GuestNotice>;

export function normalizedText(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/ς/g, 'σ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function chatCommand(text: string) {
  const command = normalizedText(text);
  if (/^(stop|unsubscribe|opt ?out|διακοπη|σταματησε|διαγραφη)$/.test(command)) return 'stop';
  if (/^(events|switch event|change event|my events|εκδηλωσεισ|αλλαγη εκδηλωσησ)$/.test(command)) return 'events';
  if (/^(help|support|human|contact( the)? organi[sz]er|βοηθεια|υποστηριξη|επικοινωνια|διοργανωτησ)$/.test(command) ||
    /(?:speak|talk) to (?:someone|a person|a human)/i.test(command)) return 'help';
  if (/^(start chat|start|verify|hi|hello|hey|γεια|γεια σου|γεια σασ|καλημερα|καλησπερα|εναρξη|επιβεβαιωση)( feliam)?$/.test(command))
    return 'start';
  return null;
}

type EventOption = { id: string; name: string; startAt: Date | null; timezone: string | null; venue?: string | null };

export function eventLabel(event: EventOption): string {
  const name = event.name.replace(/\s+/g, ' ').trim().slice(0, 130);
  const venue = event.venue?.replace(/\s+/g, ' ').trim();
  const location = venue && venue.length <= 65 && !name.includes(venue) ? ' · ' + venue : '';
  if (!event.startAt) return name + location;
  try {
    const date = event.startAt.toLocaleDateString('en-GB', {
      timeZone: event.timezone || 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
    });
    return `${name} (${date})${location}`;
  } catch {
    return name;
  }
}

// Numeric choices always refer to the snapshot the guest saw, even when an
// invitation arrives or expires between messages. An empty selection is invalid.
export function eventSelection(text: string, events: EventOption[], listed?: string[]) {
  const normalized = normalizedText(text);
  const ids = listed ?? events.map(event => event.id);
  const all = /^(?:all|all events|all of them|both|both events|both of them|ολα|ολεσ|και τα δυο|και οι δυο|αμφοτερεσ|tous|toutes|todos|tutti|alle|te gjitha)$/.test(normalized);
  const scope = /\b(all|both) (?:my |the )?events\b/i.exec(normalized);
  if (all || scope) {
    const both = /^(?:both|και τα δυο|και οι δυο|αμφοτερεσ)/.test(normalized) || scope?.[1] === 'both';
    return { ids: both && ids.length !== 2 ? [] : ids, choiceOnly: all };
  }
  if (listed) {
    const digits = text.trim().normalize('NFKC').replace(/[٠-٩۰-۹]/g, n => String(n.charCodeAt(0) & 15));
    const parts = digits.replace(/[.)]$/, '').split(/(?:[,،、&+\s]+|\band\b|και)+/iu);
    if (parts.every(part => /^\d+$/.test(part))) {
      const selected = parts.map(part => listed[Number(part) - 1]);
      return { ids: selected.every(Boolean) ? [...new Set(selected)] : [], choiceOnly: true };
    }
  }
  const matches = events.map(event => ({ id: event.id, name: normalizedText(event.name) }))
    .filter(({ name }) => name && (name === normalized || (name.length > 2 && (' ' + normalized + ' ').includes(' ' + name + ' '))));
  if (!matches.length) return undefined;
  const exact = matches.filter(m => m.name === normalized);
  const unique = exact.length ? exact : matches.filter(m =>
    !matches.some(other => other.name !== m.name && (' ' + other.name + ' ').includes(' ' + m.name + ' ')));
  const ambiguous = new Set(unique.map(m => m.name)).size !== unique.length;
  const rest = unique.reduce((value, m) => value.replace(' ' + m.name + ' ', ' '), ' ' + normalized + ' ').trim();
  return { ids: ambiguous ? [] : unique.map(m => m.id), choiceOnly: !rest || /^(and|και|et|und|y|e)$/.test(rest) };
}

export function replyParts(body: string): string[] {
  const parts = [];
  while (body.length > 4096) {
    const chunk = body.slice(0, 4096);
    const cut = [chunk.lastIndexOf('\n\n'), chunk.lastIndexOf('\n'), chunk.lastIndexOf(' ')]
      .find(index => index > 0) ?? (/[\uD800-\uDBFF]$/.test(chunk) ? 4095 : 4096);
    parts.push(body.slice(0, cut).trimEnd());
    body = body.slice(cut).trimStart();
  }
  if (body) parts.push(body);
  return parts;
}
