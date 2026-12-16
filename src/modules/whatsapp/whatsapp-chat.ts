import type { GuestNotice } from '../concierge/application/guest-notices';
import { guestNamesMatch } from '../guest-access/application/guest-names-match';

export const notices = {
  welcome: {
    en: 'Your invitation is verified. I’m Feliam, your event assistant. What would you like to know about the schedule, the venue or check-in?',
    el: 'Η πρόσκλησή σας επιβεβαιώθηκε. Είμαι ο Feliam, ο ψηφιακός βοηθός της εκδήλωσης. Τι θα θέλατε να μάθετε για το πρόγραμμα, τον χώρο ή την είσοδο;',
  },
  choose: {
    en: 'Which event do you mean? Reply with its number or name. You can send EVENTS at any time to switch events.',
    el: 'Για ποια εκδήλωση ενδιαφέρεστε; Στείλτε τον αριθμό ή το όνομά της. Για να αλλάξετε εκδήλωση, γράψτε «Εκδηλώσεις».',
  },
  verify: {
    en: 'This number is linked to more than one guest. To verify your invitation here, send your full name and registration email in one message, separated by a comma.',
    el: 'Ο αριθμός αυτός αντιστοιχεί σε περισσότερους από έναν καλεσμένους. Για να επιβεβαιώσετε την πρόσκλησή σας εδώ, στείλτε το ονοματεπώνυμό σας και το email της εγγραφής σας σε ένα μήνυμα, χωρισμένα με κόμμα.',
  },
  retry: {
    en: 'I couldn’t verify those details. Please send your full name and registration email together, separated by a comma. For help, contact the event team.',
    el: 'Δεν μπόρεσα να επιβεβαιώσω τα στοιχεία σας. Στείλτε το ονοματεπώνυμό σας και το email της εγγραφής σας χωρισμένα με κόμμα. Για βοήθεια, επικοινωνήστε με τους διοργανωτές.',
  },
  inactive: {
    en: 'I couldn’t find an active invitation for this chat. Access ends four hours after the event. If you’re still within that time, check that you’re using your registered WhatsApp number or contact the organizer.',
    el: 'Δεν βρήκα ενεργή πρόσκληση για αυτή τη συνομιλία. Η πρόσβαση λήγει τέσσερις ώρες μετά το τέλος της εκδήλωσης. Αν δεν έχουν περάσει ακόμη τέσσερις ώρες, ελέγξτε αν χρησιμοποιείτε τον αριθμό WhatsApp που δηλώσατε κατά την εγγραφή σας ή επικοινωνήστε με τους διοργανωτές.',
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

type EventOption = { id: string; name: string; startAt: Date | null; timezone: string | null };

export function eventLabel(event: EventOption): string {
  const name = event.name.replace(/\s+/g, ' ').trim().slice(0, 130);
  if (!event.startAt) return name;
  try {
    const date = event.startAt.toLocaleDateString('en-GB', {
      timeZone: event.timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    });
    return `${name} (${date})`;
  } catch {
    return name;
  }
}

export function namedEvent(text: string, events: EventOption[]) {
  const question = ` ${normalizedText(text)} `;
  const matches = events.filter(event => {
    const name = normalizedText(event.name);
    return name && (name === question.trim() || (name.length > 2 && question.includes(` ${name} `)));
  });
  return matches.length === 1 ? matches[0] : null;
}

export function verifyGuest<T extends { normalizedEmail: string; fullName: string }>(text: string, guests: T[]) {
  const match = /^(.{2,200}),\s*([^\s,]+@[^\s,]+)$/u.exec(text.trim());
  if (!match) return undefined;
  return guests.find(guest => guest.normalizedEmail === match[2].toLowerCase() && guestNamesMatch(match[1], guest.fullName));
}
