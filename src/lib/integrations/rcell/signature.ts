// Cara menandatangani permintaan RCELL v1. Murni Web Crypto tanpa impor, sehingga file ini bisa disalin apa adanya
// ke adapter Sites dan dipakai server yang sama: aturan tanda tangan hanya ditulis sekali.

export type SignedParts = {
  keyId: string; audience: string; method: string; path: string; query: string;
  body: string; timestamp: string; nonce: string; subject: string;
};

const encoder = new TextEncoder();
const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');

export async function canonicalRequest(parts: SignedParts): Promise<string> {
  const digest = hex(await crypto.subtle.digest('SHA-256', encoder.encode(parts.body)));
  return ['v1', parts.keyId, parts.audience, parts.method.toUpperCase(), parts.path, parts.query, digest, parts.timestamp, parts.nonce, parts.subject].join('\n');
}

export async function signRequest(secret: string, parts: SignedParts): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(await canonicalRequest(parts))));
}

/** Header lengkap untuk satu permintaan. Nonce dan timestamp harus baru pada setiap pengiriman, termasuk saat mencoba ulang. */
export async function signedHeaders(input: { secret: string; keyId: string; audience: string; subject: string; path: string; body: string; now?: number; nonce?: string }) {
  const timestamp = String(Math.floor((input.now ?? Date.now()) / 1000)), nonce = input.nonce ?? crypto.randomUUID();
  const signature = await signRequest(input.secret, { keyId: input.keyId, audience: input.audience, method: 'POST', path: input.path, query: '', body: input.body, timestamp, nonce, subject: input.subject });
  return {
    'content-type': 'application/json', 'x-rcell-version': 'v1', 'x-rcell-key-id': input.keyId, 'x-rcell-timestamp': timestamp,
    'x-rcell-nonce': nonce, 'x-rcell-subject': input.subject, 'x-rcell-signature': signature,
  };
}
