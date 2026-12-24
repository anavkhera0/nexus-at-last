import crypto from 'node:crypto';

const SESSION_SECRET = process.env.NEXUS_SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function hashToken(token: string): string {
  return crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex');
}

export function sha256(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function roundMoney(value: number, precision = 2): number {
  const factor = Math.pow(10, precision);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function encryptBuffer(plaintext: Buffer, passphrase: string): Buffer {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Format: [4-byte magic 'NXBK'][16-byte salt][12-byte iv][16-byte tag][ciphertext]
  return Buffer.concat([Buffer.from('NXBK', 'utf8'), salt, iv, authTag, encrypted]);
}

export function decryptBuffer(payload: Buffer, passphrase: string): Buffer {
  if (payload.length < 48 || payload.subarray(0, 4).toString('utf8') !== 'NXBK') {
    throw new Error('Backup is not a valid encrypted Nexus archive');
  }
  const salt = payload.subarray(4, 20);
  const iv = payload.subarray(20, 32);
  const authTag = payload.subarray(32, 48);
  const ciphertext = payload.subarray(48);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function normalizeCode(code: string): string {
  return code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

export function sanitizeCsvCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').trim();
}
