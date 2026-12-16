import { messageLanguage } from '../concierge/application/guest-chat-language';
import { chatCommand, verifyGuest } from './whatsapp-chat';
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

  it('requires both details for shared numbers and matches the web name rules', () => {
    const guest = { fullName: 'María Vidal', normalizedEmail: 'maria@example.test' };
    expect(verifyGuest('Maria Vidal, MARIA@example.test', [guest])).toBe(guest);
    expect(verifyGuest('Maria, maria@example.test', [guest])).toBeUndefined();
    expect(verifyGuest('Maria Vidal, another@example.test', [guest])).toBeUndefined();
  });
});
