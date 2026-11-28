import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const SAVE_INTERVAL_MS = 30_000;

function parseKey(key) {
  if (typeof key !== 'string' || !key) return null;
  const buf = Buffer.from(key, 'base64');
  return buf.length === 32 ? buf : null;
}

function encrypt(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  });
}

function decrypt(key, raw) {
  const env = JSON.parse(raw);
  if (env.v !== 1) throw new Error('unsupported envelope version');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(env.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function createStore({ dir, key, logger = console } = {}) {
  const keyBuf = parseKey(key);
  const stores = new Map(); // name -> { map, encrypted, file }
  const dirty = new Set();
  let timer = null;
  let sigtermHandler = null;
  let warnedMissingKey = false;

  function register(name, map, { encrypted = false } = {}) {
    if (encrypted && !keyBuf) {
      if (!warnedMissingKey) {
        warnedMissingKey = true;
        logger.warn(
          'SESSION_ENCRYPTION_KEY is missing or invalid: encrypted stores are not persisted, and people will need to sign in again after a restart.',
        );
      }
      return;
    }
    stores.set(name, {
      map,
      encrypted,
      file: path.join(dir, `${name}.${encrypted ? 'enc' : 'json'}`),
    });
  }

  function markDirty(name) {
    if (stores.has(name)) dirty.add(name);
  }

  async function writeOne(name) {
    const s = stores.get(name);
    const json = JSON.stringify([...s.map.entries()]);
    const content = s.encrypted ? encrypt(keyBuf, json) : json;
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${s.file}.tmp`;
    await fs.writeFile(tmp, content, { mode: 0o600 });
    await fs.rename(tmp, s.file);
  }

  async function saveNow() {
    const names = [...dirty];
    dirty.clear();
    for (const name of names) {
      try {
        await writeOne(name);
      } catch (err) {
        dirty.add(name);
        logger.error(`Could not save store "${name}": ${err.code || 'write failed'}`);
      }
    }
  }

  async function load() {
    for (const [name, s] of stores) {
      let raw;
      try {
        raw = await fs.readFile(s.file, 'utf8');
      } catch (err) {
        if (err.code !== 'ENOENT') logger.warn(`Could not read store "${name}"; starting empty.`);
        continue;
      }
      try {
        const text = s.encrypted ? decrypt(keyBuf, raw) : raw;
        const entries = JSON.parse(text);
        if (!Array.isArray(entries)) throw new Error('bad shape');
        s.map.clear();
        for (const [k, v] of entries) s.map.set(k, v);
      } catch {
        s.map.clear();
        logger.warn(
          s.encrypted
            ? `Stored "${name}" could not be decrypted (key missing or changed): dropped, people will need to sign in again.`
            : `Stored "${name}" could not be read: starting empty.`,
        );
      }
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      saveNow().catch(() => {});
    }, SAVE_INTERVAL_MS);
    timer.unref();
    sigtermHandler = () => {
      saveNow().finally(() => process.exit(0));
    };
    process.once('SIGTERM', sigtermHandler);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (sigtermHandler) process.off('SIGTERM', sigtermHandler);
    sigtermHandler = null;
  }

  return { register, markDirty, saveNow, load, start, stop };
}
