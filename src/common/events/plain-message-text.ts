// WhatsApp displays the outer stars of Markdown's double-star bold syntax.
// Send plain text, retaining paragraph breaks, list structure and useful links.
export function plainMessageText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^[ \t]*[-+*]\s+(?=\S)/gm, '• ')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, '$1 ($2)')
    .replace(/<\/?(?:strong|b|em|i|code)>/gi, '')
    .replace(/(?<![\p{L}\p{N}])_{1,2}([^_\n]+)_{1,2}(?![\p{L}\p{N}])/gu, '$1')
    .replace(/[\\]?[*`]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
