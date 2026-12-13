// Only an HTTPS origin can receive credentials. Reject paths before URL
// normalization so even a path that resolves to "/" is never silently lost.
export function parseServerOrigin(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  const match = /^(?:https:\/\/)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?\/*$/i.exec(raw);
  if (!match || (match[2] && Number(match[2]) === 0)) return null;
  const ipv6 = match[1].startsWith('[');
  if (!ipv6) {
    const host = match[1].replace(/\.$/, '');
    if (host.length > 253 || host.split('.').some(label =>
      !label.length || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return null;
  }
  try {
    const url = new URL(/^https:\/\//i.test(raw) ? raw : 'https://' + raw);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
    if (!ipv6 && match[1].toLowerCase() !== url.hostname) return null;
    return url.origin;
  } catch {
    return null;
  }
}
