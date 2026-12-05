/**
 * 瀏覽器端台灣券商「證券未實現彙總 CSV」解析與彙整引擎
 * 供「本機載入 CSV 預覽 / 模擬」與前端即時重算使用，邏輯與 scripts/sync-and-encrypt.mjs 完全一致。
 */

export function parseCsvRows(text) {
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
      // ignore CR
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

export function parseNumber(val) {
  if (val === null || val === undefined) return 0;
  const cleaned = String(val).replace(/,/g, '').replace(/%/g, '').trim();
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : 0;
}

export function parsePercent(val) {
  if (val === null || val === undefined) return 0;
  const s = String(val).trim();
  const n = parseNumber(s);
  return s.includes('%') ? n / 100 : n;
}

export function extractTimestamp(fileName, fallbackIso) {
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
  const y = d.getFullYear(), mo = pad(d.getMonth() + 1), da = pad(d.getDate());
  const hh = pad(d.getHours()), mm = pad(d.getMinutes()), ss = pad(d.getSeconds());
  return {
    snapTime: `${y}-${mo}-${da} ${hh}:${mm}:${ss}`,
    snapDate: `${y}/${mo}/${da}`
  };
}

export async function decodeCsvBuffer(arrayBuffer) {
  let text = new TextDecoder('utf-8').decode(arrayBuffer);
  if (!text.includes('股票名稱')) {
    try {
      const big5 = new TextDecoder('big5').decode(arrayBuffer);
      if (big5.includes('股票名稱')) text = big5;
    } catch {
      // ignore if browser lacks big5 decoder
    }
  }
  return text;
}

export function parseBrokerCsvText(text, meta = {}) {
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
  rows[headerIdx].forEach((h, idx) => {
    headerMap[h] = idx;
  });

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

    if (first === '總預估損益') {
      footerPnl = parseNumber(r[1]);
      continue;
    }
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

  const fileName = meta.fileName || 'uploaded.csv';
  const ts = extractTimestamp(fileName, meta.updatedAt);

  return {
    id: meta.id || `${fileName}::${ts.snapTime}`,
    fileName,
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

/**
 * 合併新舊快照（依檔案 ID / 快照時間去重並由舊到新排序）
 */
export function buildPortfolioDataset(existingSnapshots = [], incomingSnapshots = []) {
  const byKey = new Map();
  for (const s of [...existingSnapshots, ...incomingSnapshots]) {
    if (!s || !s.snapTime) continue;
    const key = s.id || s.snapTime;
    byKey.set(key, s);
  }
  const snapshots = Array.from(byKey.values()).sort((a, b) =>
    a.snapTime.localeCompare(b.snapTime)
  );
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    snapshots
  };
}

/**
 * 計算指定快照與前一期快照的逐股異動比較
 */
export function computeSnapshotDiff(snapshots, selectedIndex) {
  const curr = snapshots[selectedIndex];
  const prev = selectedIndex > 0 ? snapshots[selectedIndex - 1] : null;
  if (!curr) return { curr: null, prev: null, rows: [] };

  const currMap = new Map(curr.holdings.map(h => [h.name, h]));
  const prevMap = new Map(prev ? prev.holdings.map(h => [h.name, h]) : []);
  const allNames = Array.from(new Set([...currMap.keys(), ...prevMap.keys()]));

  const rows = allNames.map(name => {
    const c = currMap.get(name);
    const p = prevMap.get(name);
    const prevShares = p ? p.shares : 0;
    const currShares = c ? c.shares : 0;
    const prevVal = p ? p.marketValue : 0;
    const currVal = c ? c.marketValue : 0;
    const prevPnl = p ? p.estPnl : 0;
    const currPnl = c ? c.estPnl : 0;

    let status = '持股不變';
    if (!prev) status = '初始快照';
    else if (prevShares === 0 && currShares > 0) status = '新增買進';
    else if (prevShares > 0 && currShares === 0) status = '已出清';
    else if (currShares > prevShares) status = '加碼';
    else if (currShares < prevShares) status = '減碼';

    return {
      name,
      status,
      prevShares,
      currShares,
      sharesDiff: currShares - prevShares,
      prevAvg: p ? p.avgPrice : 0,
      currAvg: c ? c.avgPrice : 0,
      prevPrice: p ? p.marketPrice : 0,
      currPrice: c ? c.marketPrice : 0,
      prevVal,
      currVal,
      valDiff: currVal - prevVal,
      pnlDiff: prev ? currPnl - prevPnl : 0
    };
  });

  rows.sort((a, b) => b.currVal - a.currVal || b.prevVal - a.prevVal);
  return { curr, prev, rows };
}
