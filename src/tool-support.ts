export function isToolCallingUnsupported(message: string): boolean {
  const text = message.toLowerCase();
  return /(?:does not support|doesn't support|do not support|not supported|unsupported)[^\\n]{0,100}\\btools?\\b/.test(text) ||
    /\\btools?\\b[^\\n]{0,100}(?:not supported|unsupported|unavailable)/.test(text) ||
    /tool[_ -]?calling[^\\n]{0,100}(?:not supported|unsupported|unavailable)/.test(text);
}
