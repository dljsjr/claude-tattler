// Same rules as the `sanitize-filename` npm package with an empty replacement,
// which Sandpiper uses to name identity files. The two must agree or a peer's
// identity file name would differ between harnesses.

const ILLEGAL_RE = /[/?<>\\:*|"]/g;
const CONTROL_RE = /[\x00-\x1f\x80-\x9f]/g;
const RESERVED_RE = /^\.+$/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const MAX_FILENAME_BYTES = 255;

function stripTrailingDotsAndSpaces(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === '.' || value[end - 1] === ' ')) {
    end--;
  }
  return value.slice(0, end);
}

/** Cuts to at most `maxBytes` UTF-8 bytes without splitting a character. */
function truncateUtf8Bytes(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const char of value) {
    bytes += Buffer.byteLength(char, 'utf8');
    if (bytes > maxBytes) {
      break;
    }
    result += char;
  }
  return result;
}

export function sanitizeFilename(input: string): string {
  const sanitized = input
    .replace(ILLEGAL_RE, '')
    .replace(CONTROL_RE, '')
    .replace(RESERVED_RE, '')
    .replace(WINDOWS_RESERVED_RE, '');
  return truncateUtf8Bytes(stripTrailingDotsAndSpaces(sanitized), MAX_FILENAME_BYTES);
}
