import Database from 'better-sqlite3-multiple-ciphers';
import { parseEncryptionKey } from './encryption.js';

export function openDatabase(filename, options = {}) {
  const { key, ...sqliteOptions } = options;
  const explicitPlaintext = key === '';
  const resolvedKey = key === undefined ? process.env.SCALETAG_ENCRYPTION_KEY : key;
  if (process.env.NODE_ENV === 'production' && !explicitPlaintext && !resolvedKey)
    throw new Error('Production requires SCALETAG_ENCRYPTION_KEY to open SQLite databases');
  const bytes = resolvedKey ? parseEncryptionKey(resolvedKey) : null;
  try {
    const db = new Database(filename, sqliteOptions);
    try {
      if (bytes) {
        db.pragma("cipher='sqlcipher'");
        db.key(bytes);
      }
      db.prepare('SELECT count(*) FROM sqlite_master').get();
      return db;
    } catch {
      db.close();
      throw new Error('Cannot open database: encryption key is missing or incorrect, or migration is required');
    }
  } finally { bytes?.fill(0); }
}
