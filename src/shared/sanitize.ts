const URL_REGEX = /https?:\/\/[^\s'"<>]+/gi;
const BEARER_REGEX = /(bearer\s+)[A-Za-z0-9._~+/=-]+/gi;

export function sanitizeLogLine(line: string | null | undefined): string {
  if (!line) {
    return '';
  }
  return String(line)
    .replace(URL_REGEX, '[URL]')
    .replace(BEARER_REGEX, '$1[REDACTED]')
    .trim();
}
