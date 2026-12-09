export function internationalWhatsAppNumber(value: string | null | undefined): string | null {
  const phone = value?.trim().replace(/^00/, '+');
  if (!phone || !/^\+[0-9 ().-]+$/.test(phone)) return null;
  const digits = phone.replace(/\D/g, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}
