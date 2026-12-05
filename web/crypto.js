/**
 * 瀏覽器端 Web Crypto API 加解密模組
 * 與 scripts/sync-and-encrypt.mjs (Node.js node:crypto) 採用完全一致的參數：
 *   - KDF: PBKDF2-SHA256, 210,000 iterations, 16-byte salt -> 256-bit key
 *   - Cipher: AES-256-GCM, 12-byte IV, ciphertext 末尾附帶 16-byte AuthTag
 */

export const CRYPTO_PARAMS = {
  version: 1,
  alg: 'AES-256-GCM',
  kdf: 'PBKDF2-SHA256',
  iterations: 210000
};

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveKey(password, saltBytes, iterations, usages) {
  const enc = new TextEncoder();
  const baseKey = await window.crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: iterations || CRYPTO_PARAMS.iterations,
      hash: 'SHA-256'
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

/**
 * 使用密碼解密 portfolio.enc.json 物件
 * @param {object} envelope
 * @param {string} password
 * @returns {Promise<object>} 解密後的投資組合資料物件
 */
export async function decryptPayload(envelope, password) {
  if (!envelope || !envelope.salt || !envelope.iv || !envelope.ciphertext) {
    throw new Error('加密檔案格式無效');
  }
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  const key = await deriveKey(password, salt, envelope.iterations, ['decrypt']);

  const plainBuffer = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );

  const jsonText = new TextDecoder().decode(plainBuffer);
  return JSON.parse(jsonText);
}

/**
 * 瀏覽器端加密（供本機測試或手動匯出加密 JSON 使用）
 * @param {object} dataObj
 * @param {string} password
 * @returns {Promise<object>}
 */
export async function encryptPayload(dataObj, password) {
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, CRYPTO_PARAMS.iterations, ['encrypt']);
  const plainBytes = new TextEncoder().encode(JSON.stringify(dataObj));

  const cipherBuffer = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plainBytes
  );

  return {
    v: CRYPTO_PARAMS.version,
    alg: CRYPTO_PARAMS.alg,
    kdf: CRYPTO_PARAMS.kdf,
    iterations: CRYPTO_PARAMS.iterations,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuffer)),
    updatedAt: new Date().toISOString(),
    snapshotCount: Array.isArray(dataObj?.snapshots) ? dataObj.snapshots.length : 0
  };
}
