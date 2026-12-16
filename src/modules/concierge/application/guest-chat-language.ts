import { detectAll } from 'tinyld';

const names = new Intl.DisplayNames(['en'], { type: 'language' });

const aliases: Record<string, string> = {
  greek: 'el', ελληνικά: 'el', ελληνικα: 'el', αγγλικά: 'en', αγγλικα: 'en',
  albanian: 'sq', shqip: 'sq', french: 'fr', français: 'fr',
  german: 'de', deutsch: 'de', spanish: 'es', español: 'es',
  italian: 'it', italiano: 'it', portuguese: 'pt', português: 'pt',
  serbian: 'sr', srpski: 'sr', croatian: 'hr', hrvatski: 'hr',
  bosnian: 'bs', bosanski: 'bs', english: 'en',
  arabic: 'ar', العربية: 'ar', chinese: 'zh', 中文: 'zh',
  japanese: 'ja', 日本語: 'ja', korean: 'ko', 한국어: 'ko',
  turkish: 'tr', türkçe: 'tr', russian: 'ru', русский: 'ru',
  hindi: 'hi', हिन्दी: 'hi', dutch: 'nl', nederlands: 'nl',
};

for (let first = 97; first <= 122; first += 1) {
  for (let second = 97; second <= 122; second += 1) {
    const code = String.fromCharCode(first, second);
    const name = names.of(code);
    if (name && name !== code) {
      aliases[name.toLowerCase()] ??= code;
      const native = new Intl.DisplayNames([code], { type: 'language' }).of(code);
      if (native && native !== code) aliases[native.toLowerCase()] ??= code;
    }
  }
}

export function languageName(code: string | null | undefined): string | null {
  if (!code || !/^[a-z]{2,3}(?:-[a-zA-Z]{2,8})?$/.test(code)) return null;
  const name = names.of(code);
  return name && name !== code ? name : null;
}

export function requestedLanguage(question: string): string | null {
  const request = question.trim().toLowerCase();
  // A question about a previous answer is not a command to repeat the mistake.
  if (/^(?:why|how come) (?:did|do|would|are) you /i.test(request)) return null;
  const greek = request.normalize('NFD').replace(/\p{M}/gu, '').match(
    /(?:^(?:παρακαλω\s+)?(?:στα\s+)?|(?:απαντησε|απαντα|μιλα|συνεχισε|γραψε)(?:\s+μου)?\s+(?:στα\s+)?)(ελληνικα|αγγλικα)(?:[ ,]+παρακαλω)?[.;!?,]*$/u,
  );
  if (greek) return aliases[greek[1]];
  const onlyLanguage = request.replace(/^(?:please\s+)?(?:in\s+)?/, '').replace(/[.!,? ]+$/, '')
    .replace(/,?\s+please$/, '');
  if (Object.hasOwn(aliases, onlyLanguage)) return aliases[onlyLanguage];
  // Require an explicit language instruction so ordinary event questions mentioning
  // a country or language do not silently change the guest's preference.
  if (!/(?:\b(?:switch|change|continue|respond|reply|answer|write|chat|talk)\s+(?:to|in|with|using)\b|^\s*(?:please\s+)?(?:speak|use)\s+(?:in\s+)?|\b(?:can you|can we|could you|please|let's|from now on|i prefer|i want|i would like|i'd like)\b.{0,35}\b(?:speak|use|prefer)\b|\b(?:fol|flas|përgjigju|vazhdo|parle|parlez|réponds|habla|hablar|responde|sprich|sprechen|antworte|govori|pričaj|odgovori|nastavi)\b)/iu.test(question))
    return null;
  const normalized = question.toLocaleLowerCase();
  const matching = Object.entries(aliases)
    .filter(([name]) => new RegExp(`(^|[^\\p{L}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu').test(normalized))
    .sort((left, right) => right[0].length - left[0].length);
  return matching[0]?.[1] ?? null;
}

// Short requests can lack enough text for statistical detection. These cues
// also keep the WhatsApp chooser and identity prompts in the guest's language.
const shortRequests: Array<[string, RegExp]> = [
  ['en', /^(?:where|when|what|why|how|which|who|can (?:i|we|you)|is (?:there|the|coffee)|i need|hello|hi|hey|thanks?|toilets?|coffee|tickets?)\b/i],
  ['el', /(?:^|\s)(?:πού|που|πότε|πώς|είναι|μπορώ|θέλω|έχει|βοήθεια|ευχαριστώ|γεια)(?!\p{L})/iu],
  ['sq', /^(?:ku (?:mund|është|eshte|janë|jane|ndodhet|ka)|a mund|kur fillon|n[ëe] [çc]far[ëe] ore|faleminderit|p[ëe]rsh[ëe]ndetje)(?!\p{L})/iu],
  ['it', /^(?:ciao|buongiorno|grazie|dove|a che ora|quando inizia)(?!\p{L})/iu],
  ['es', /^[¡¿]?(?:hola|gracias|buenos días|dónde|a qué hora)(?!\p{L})/iu],
  ['pt', /^(?:olá|obrigad[oa]|onde (?:fica|está)|a que horas)(?!\p{L})/iu],
  ['fr', /^(?:bonjour|bonsoir|merci|où|à quelle heure)(?!\p{L})/iu],
  ['de', /^(?:guten tag|danke|wo (?:ist|sind|kann)|wann)(?!\p{L})/iu],
  ['nl', /^(?:waar|hoe laat|bedankt)(?!\p{L})/iu],
  ['tr', /(?:^|\s)(?:nerede|merhaba|saat kaçta|teşekkürler)(?!\p{L})/iu],
  ['hr', /^gdje (?:je|su)\b/i],
  ['sv', /^var (?:är|finns)(?!\p{L})/iu],
  ['hu', /^hol (?:van|találom)(?!\p{L})/iu],
  ['he', /^(?:שלום|תודה|איפה)(?!\p{L})/u],
  ['ar', /^(?:أين|متى|مرحبا|شكرًا|شكرا)(?!\p{L})/u],
];

export function messageLanguage(question: string): string | null {
  const explicit = requestedLanguage(question);
  if (explicit) return explicit;
  const text = question.replace(/https?:\/\/\S+|\S+@\S+/gi, '').trim().replace(/^[^\p{L}\p{N}]+/u, '');
  if (!/\p{L}/u.test(text) || /^(ok|okay|yes|no|stop|start chat|help|events)[.!?]*$/i.test(text)) return null;
  const cue = shortRequests.find(([, pattern]) => pattern.test(text));
  if (cue) return cue[0];
  if (/\p{Script=Greek}{2}/u.test(text) && !/\p{Script=Latin}{2}/u.test(text)) return 'el';
  const [top, next] = detectAll(text);
  if (!top || top.accuracy < 0.25 || top.accuracy - (next?.accuracy ?? 0) < 0.15) return null;
  return languageName(top.lang) ? top.lang : null;
}
