// Shared by every page this server renders.

// Escapes text for HTML content and for double- or single-quoted attributes.
export const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

// AGPL-3.0 section 13: people who use this service over a network can get its source.
export const SOURCE_URL = 'https://github.com/zhiganov/itfti-server';
export const SOURCE_FOOTER = `<p><a href="${SOURCE_URL}">Source code</a></p>`;

// What a person typed into a handle box: no surrounding spaces and no leading "@".
// Returns '' when nothing is left (or the value is not text).
export const cleanHandle = (value) => (typeof value === 'string' ? value.trim().replace(/^@+/, '').trim() : '');
