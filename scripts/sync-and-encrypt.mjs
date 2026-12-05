#!/usr/bin/env node
/**
 * GitHub Actions 自動同步與 AES-256-GCM 加密腳本（零外部依賴，原生 Node.js >= 20）
 *
 * 功能：
 * 1. 若 web/data/portfolio.enc.json 已有加密資料，先用 DASHBOARD_PASSWORD 解密取得歷史快照
 * 2. 讀取本次 Apps Script 透過 repository_dispatch 推送的新 CSV（環境變數 DISPATCH_PAYLOAD），
 *    或本機模式讀取指定資料夾內的所有 CSV（node scripts/sync-and-encrypt.mjs --local-dir ./local-csv）
 * 3. 自動相容 UTF-8 / Big5、過濾券商檔尾合計列、去重並依快照時間排序
 * 4. 重新以 PBKDF2-SHA256 (210,000 次) + AES-256-GCM 加密寫回 web/data/portfolio.enc.json
 *    → Git 歷史與 GitHub Pages 全程零明文！
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const OUTPUT_PATH = path.resolve(process.cwd(), 'web/data/portfolio.enc.json');
const KDF_ITERATIONS = 210000;

/* ----------------------------- AES-256-GCM ----------------------------- */

function deriveKey(password, salt, iterations = KDF_ITERATIONS) {
  return crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
}

function encryptObject(dataObj, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(password, salt, KDF_ITERATIONS);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plainBuf = Buffer.from(JSON.stringify(dataObj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Web Crypto API AES-GCM 期待 ciphertext 末尾串接 16-byte AuthTag
  const combined = Buffer.concat([encrypted, authTag]);

  return {
    v: 1,
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256',
    iterations: KDF_ITERATIONS,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    ciphertext: combined.toString('base64'),
    updatedAt: new Date().toISOString(),
    snapshotCount: Array.isArray(dataObj?.snapshots) ? dataObj.snapshots.length : 0
  };
}

function decryptObject(envelope, password) {
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const combined = Buffer.from(envelope.ciphertext, 'base64');
  const authTag = combined.subarray(combined.length - 16);
  const ciphertext = combined.subarray(0, combined.length - 16);

  const key = deriveKey(password, salt, envelope.iterations || KDF_ITERATIONS);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

/* ----------------------------- CSV Parser ----------------------------- */

function parseCsvRows(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      // skip
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    if (row.some(c => c !== '')) rows.push(row);
  }
  return rows;
}

function parseNumber(val) {
  if (val === null || val === undefined) return 0;
  const n = parseFloat(String(val).replace(/,/g, '').replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}

function parsePercent(val) {
  if (val === null || val === undefined) return 0;
  const s = String(val).trim();
  const n = parseNumber(s);
  return s.includes('%') ? n / 100 : n;
}

function extractTimestamp(fileName, fallbackIso) {
  let m = fileName.match(/(20\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
  if (m) {
    return {
      snapTime: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`,
      snapDate: `${m[1]}/${m[2]}/${m[3]}`
    };
  }
  m = fileName.match(/(20\d{2})(\d{2})(\d{2})/);
  if (m) {
    return {
      snapTime: `${m[1]}-${m[2]}-${m[3]} 00:00:00`,
      snapDate: `${m[1]}/${m[2]}/${m[3]}`
    };
  }
  const d = fallbackIso ? new Date(fallbackIso) : new Date();
  const pad = n => String(n).padStart(2, '0');
  return {
    snapTime: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    snapDate: `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
  };
}

function decodeBuffer(buf) {
  let text = new TextDecoder('utf-8').decode(buf);
  if (!text.includes('股票名稱')) {
    try {
      const big5 = new TextDecoder('big5').decode(buf);
      if (big5.includes('股票名稱')) text = big5;
    } catch {
      // fallback
    }
  }
  return text;
}

function parseBrokerCsv(text, meta) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) return null;

  let headerIdx = 0;
  for (let i = 0; i < Math.min(rows.length, 6); i++) {
    if (rows[i].some(c => c === '股票名稱')) {
      headerIdx = i;
      break;
    }
  }

  const headerMap = {};
  rows[headerIdx].forEach((h, idx) => { headerMap[h] = idx; });
  const col = (r, key, fb) => {
    const idx = headerMap[key] !== undefined ? headerMap[key] : fb;
    return idx !== undefined && idx < r.length ? r[idx] : '';
  };

  const holdings = [];
  let footerValue = null;
  let footerCost = null;
  let footerPnl = null;
  let marginAmt = 0;
  let marginInt = 0;

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    const first = r[0] || '';
    if (!first) continue;

    if (first === '總預估損益') { footerPnl = parseNumber(r[1]); continue; }
    if (first === '總預估現值') {
      footerValue = parseNumber(r[1]);
      if (r.length >= 4) footerCost = parseNumber(r[3]);
      continue;
    }
    if (first === '總融資金額') {
      marginAmt = parseNumber(r[1]);
      if (r.length >= 4) marginInt = parseNumber(r[3]);
      continue;
    }
    if (first.startsWith('總') && r.length <= 6) continue;

    const shares = parseNumber(col(r, '股數', 1));
    const marketValue = parseNumber(col(r, '現值', 6));
    const cost = parseNumber(col(r, '付出成本', 7));
    if (shares === 0 && marketValue === 0 && cost === 0) continue;

    holdings.push({
      name: col(r, '股票名稱', 0),
      shares,
      totalPnl: parseNumber(col(r, '總損益', 2)),
      tradeType: col(r, '交易別', 3) || '現股',
      avgPrice: parseNumber(col(r, '成交均價', 4)),
      marketPrice: parseNumber(col(r, '市價', 5)),
      marketValue,
      cost,
      estPnl: parseNumber(col(r, '預估損益', 8)),
      returnRate: parsePercent(col(r, '報酬率', 9)),
      currency: col(r, '幣別', 10) || '台幣'
    });
  }

  if (holdings.length === 0) return null;
  holdings.sort((a, b) => b.marketValue - a.marketValue);

  const sumCost = holdings.reduce((s, h) => s + h.cost, 0);
  const sumValue = holdings.reduce((s, h) => s + h.marketValue, 0);
  const sumPnl = holdings.reduce((s, h) => s + h.estPnl, 0);

  const totalCost = footerCost !== null ? footerCost : sumCost;
  const totalValue = footerValue !== null ? footerValue : sumValue;
  const totalPnl = footerPnl !== null ? footerPnl : sumPnl;
  const totalReturn = totalCost > 0 ? totalPnl / totalCost : 0;

  const ts = extractTimestamp(meta.name || 'data.csv', meta.updatedAt);

  return {
    id: meta.id || `${meta.name}::${ts.snapTime}`,
    fileName: meta.name || 'data.csv',
    snapTime: ts.snapTime,
    snapDate: ts.snapDate,
    summary: {
      count: holdings.length,
      totalCost,
      totalValue,
      totalPnl,
      totalReturn,
      marginAmt,
      marginInt
    },
    holdings
  };
}

/* ----------------------------- Main ----------------------------- */

function main() {
  const password = process.env.DASHBOARD_PASSWORD;
  if (!password) {
    console.error('❌ 缺少環境變數 DASHBOARD_PASSWORD（請在 GitHub Repository Secrets 設定）。');
    process.exit(1);
  }

  // 解析 CLI 參數（支援 --local-dir ./local-csv 本機加密）
  const args = process.argv.slice(2);
  let localDir = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--local-dir' && args[i + 1]) {
      localDir = path.resolve(process.cwd(), args[i + 1]);
    }
  }

  // 解析 Apps Script 透過 repository_dispatch 推送的 payload
  let dispatchPayload = null;
  if (process.env.DISPATCH_PAYLOAD && process.env.DISPATCH_PAYLOAD.trim() !== '') {
    try {
      dispatchPayload = JSON.parse(process.env.DISPATCH_PAYLOAD);
    } catch (err) {
      console.error('❌ 無法解析 DISPATCH_PAYLOAD JSON:', err.message);
      process.exit(1);
    }
  }

  const mode = dispatchPayload?.mode || 'merge'; // 'merge' 或 'replace'

  // 1. 讀取既有的加密歷史資料（若存在且非空殼、且非 replace 模式）
  let existingSnapshots = [];
  let existingSyncUrl = '';
  if (fs.existsSync(OUTPUT_PATH)) {
    const raw = JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'));
    if (!raw.empty && raw.ciphertext) {
      try {
        const decrypted = decryptObject(raw, password);
        if (decrypted.syncWebhookUrl) existingSyncUrl = String(decrypted.syncWebhookUrl);
        if (mode !== 'replace' && Array.isArray(decrypted.snapshots)) {
          existingSnapshots = decrypted.snapshots;
          console.log(`🔓 已成功解密既有歷史快照：${existingSnapshots.length} 筆`);
        }
      } catch (err) {
        if (mode !== 'replace') {
          console.error('❌ 解密既有 portfolio.enc.json 失敗（請確認 DASHBOARD_PASSWORD 未變更，或執行完整重建推送）:', err.message);
          process.exit(1);
        }
      }
    }
  }

  // 2. 解析新匯入的 CSV 檔案
  const incomingSnapshots = [];

  if (dispatchPayload && Array.isArray(dispatchPayload.files)) {
    for (const f of dispatchPayload.files) {
      const text = f.contentBase64
        ? decodeBuffer(Buffer.from(f.contentBase64, 'base64'))
        : String(f.content || '');
      const parsed = parseBrokerCsv(text, {
        id: f.id,
        name: f.name,
        updatedAt: f.updatedAt
      });
      if (parsed) {
        incomingSnapshots.push(parsed);
        console.log(`✅ 解析雲端推送檔案：${f.name}（${parsed.holdings.length} 檔，快照 ${parsed.snapTime}）`);
      } else {
        console.warn(`⚠️ 略過無效 CSV：${f.name}`);
      }
    }
  }

  if (localDir && fs.existsSync(localDir)) {
    const entries = fs.readdirSync(localDir).filter(f => f.toLowerCase().endsWith('.csv'));
    for (const name of entries) {
      const fullPath = path.join(localDir, name);
      const stat = fs.statSync(fullPath);
      const text = decodeBuffer(fs.readFileSync(fullPath));
      const parsed = parseBrokerCsv(text, {
        id: `local::${name}`,
        name,
        updatedAt: stat.mtime.toISOString()
      });
      if (parsed) {
        incomingSnapshots.push(parsed);
        console.log(`✅ 解析本機 CSV：${name}（${parsed.holdings.length} 檔）`);
      }
    }
  }

  // 3. 合併、去重並依時間排序
  const map = new Map();
  for (const s of [...existingSnapshots, ...incomingSnapshots]) {
    const key = s.id || s.snapTime;
    map.set(key, s);
  }
  const snapshots = Array.from(map.values()).sort((a, b) => a.snapTime.localeCompare(b.snapTime));

  if (snapshots.length === 0) {
    console.log('ℹ️ 目前尚無任何快照資料，保留初始等待狀態檔。');
    return;
  }

  const syncWebhookUrl = (process.env.SYNC_WEBHOOK_URL || '').trim() || existingSyncUrl;

  const dataset = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ...(syncWebhookUrl ? { syncWebhookUrl } : {}),
    snapshots
  };

  // 4. 重新 AES-256-GCM 加密寫回
  const encryptedEnvelope = encryptObject(dataset, password);
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(encryptedEnvelope, null, 2) + '\n', 'utf8');
  console.log(`🔐 加密完成！已寫入 ${OUTPUT_PATH}（共 ${snapshots.length} 筆歷史快照）`);
}

main();
