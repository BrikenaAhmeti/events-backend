import { messageLanguage } from '../concierge/application/guest-chat-language';
import { chatCommand, eventLabel, eventSelection, replyParts } from './whatsapp-chat';
import { whatsappText } from './whatsapp-text';

describe('WhatsApp guest chat', () => {
  it.each([
    ['Where can I go for a coffee', 'en'],
    ['Why did you reply in Greek when I asked in English', 'en'],
    ['Πού είναι οι τουαλέτες στην Αποθήκη Δ;', 'el'],
    ['Πότε είναι το coffee break;', 'el'],
    ['Where is Αποθήκη Δ;', 'en'],
    ['Απάντησε στα αγγλικά', 'en'],
    ['Reply in Greek, please.', 'el'],
    ['Où puis-je prendre un café ?', 'fr'],
    ['¿Dónde están los baños?', 'es'],
    ['Ku mund të pi një kafe?', 'sq'],
    ['Ku është tualeti?', 'sq'],
    ['Dove sono i bagni?', 'it'],
    ['Wo gibt es Kaffee?', 'de'],
    ['Gde je toalet?', 'sr'],
    ['Onde fica o banheiro?', 'pt'],
    ['Tuvalet nerede?', 'tr'],
    ['Gdzie jest wejście?', 'pl'],
    ['Waar zijn de toiletten?', 'nl'],
    ['Var finns toaletten?', 'sv'],
    ['Где находится вход?', 'ru'],
    ['أين يمكنني أن أشرب القهوة؟', 'ar'],
    ['שלום', 'he'],
    ['洗手间在哪里？', 'zh'],
    ['トイレはどこですか？', 'ja'],
    ['화장실이 어디인가요?', 'ko'],
    ['कॉफ़ी कहाँ मिलेगी?', 'hi'],
    ['কোথায় কফি পাব?', 'bn'],
    ['สวัสดี', 'th'],
    ['In italiano, please.', 'it'],
    ['Suomi', 'fi'],
    ['Español', 'es'],
    ['2', null], ['👍', null],
  ])('detects the language of %s', (text, expected) => {
    expect(messageLanguage(text)).toBe(expected);
  });

  it('keeps useful line breaks and links without sending Markdown', () => {
    expect(whatsappText('## **Coffee**\n\n* **River Lounge** at *20:15*\n- [Map](https://example.test/e/one_two)\n\n\n**Enjoy!**'))
      .toBe('Coffee\n\n• River Lounge at 20:15\n• Map (https://example.test/e/one_two)\n\nEnjoy!');
    expect(whatsappText('Καφές στο **River Lounge** στις **20:15**.')).toBe('Καφές στο River Lounge στις 20:15.');
  });

  it('recognizes native help, event selection and opt-out commands', () => {
    expect(chatCommand('Βοήθεια!')).toBe('help');
    expect(chatCommand('Εκδηλώσεις')).toBe('events');
    expect(chatCommand('Διακοπή')).toBe('stop');
    expect(chatCommand('Stop by the café?')).toBeNull();
  });

  const options = ['Spring Forum', 'Summer Forum', 'Autumn Forum', 'Winter Forum', 'Festival'].map((name, i) =>
    ({ id: String(i), name, startAt: new Date('2027-01-05T12:30:00Z'), timezone: 'UTC', venue: 'East Hall' }));
  const listed = options.map(event => event.id);

  it('selects several invitations by stable list position, name or all', () => {
    expect(eventSelection('1, 3 and 5', options, listed)?.ids).toEqual(['0', '2', '4']);
    expect(eventSelection('٢، ٣', options, listed)?.ids).toEqual(['1', '2']);
    expect(eventSelection('1 και 3', options, listed)?.ids).toEqual(['0', '2']);
    expect(eventSelection('1, 6', options, listed)?.ids).toEqual([]);
    expect(eventSelection('2', options.slice(1), listed)?.ids).toEqual(['1']);
    expect(eventSelection('ALL', options, listed)?.ids).toEqual(listed);
    expect(eventSelection('Όλες', options, listed)?.ids).toEqual(listed);
    expect(eventSelection('both', options.slice(0, 2))?.ids).toEqual(['0', '1']);
    expect(eventSelection('Where are both events?', options.slice(0, 2))?.choiceOnly).toBe(false);
    expect(eventSelection('Spring Forum and Festival', options)).toEqual({ ids: ['0', '4'], choiceOnly: true });
    expect(eventSelection('What time is dinner?', options)).toBeUndefined();
  });

  it('keeps same-name events distinct by time and venue', () => {
    const duplicates = [options[0], { ...options[0], id: 'other', venue: 'West Hall' }];
    expect(eventSelection('Spring Forum', duplicates)?.ids).toEqual([]);
    expect(eventLabel(duplicates[0])).toContain('12:30');
    expect(eventLabel(duplicates[1])).toContain('West Hall');
  });

  it('preserves the last answer when a reply needs several WhatsApp messages', () => {
    const parts = replyParts(['A'.repeat(3899), 'B'.repeat(2894), 'Last event'].join('\n\n'));
    expect(parts.every(part => part.length <= 4096)).toBe(true);
    expect(parts.at(-1)).toContain('Last event');
  });
});
