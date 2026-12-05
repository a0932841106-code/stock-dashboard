import { decryptPayload } from './crypto.js';
import {
  buildPortfolioDataset,
  computeSnapshotDiff,
  decodeCsvBuffer,
  parseBrokerCsvText
} from './parser.js';

const STORAGE_KEY_LOCAL = 'stock_dashboard_pw_v1';
const STORAGE_KEY_SESSION = 'stock_dashboard_pw_session_v1';
const STORAGE_KEY_WEBHOOK = 'stock_dashboard_webhook_v1';

const CHART_PALETTE = [
  '#22d3ee', '#38bdf8', '#818cf8', '#a78bfa',
  '#f472b6', '#fb7185', '#fbbf24', '#34d399',
  '#2dd4bf', '#60a5fa', '#c084fc', '#fb923c'
];

const state = {
  cloudEnvelope: null,
  dataset: null,
  activePassword: '',
  isSyncingCloud: false,
  sourceMode: 'cloud', // 'cloud' | 'local'
  selectedSnapIdx: 0,
  selectedStock: '',
  activeTab: 'overview',
  privacyMode: false,
  pnlChartMode: 'amount', // 'amount' | 'rate'
  trendChartMode: 'value', // 'value' | 'pnl' | 'return'
  holdingsFilter: 'all',
  holdingsSearch: '',
  sortKey: 'marketValue',
  sortDir: 'desc',
  charts: {
    allocation: null,
    pnl: null,
    trend: null,
    stockHistory: null
  }
};

/* ----------------------------- DOM Refs ----------------------------- */
const $ = id => document.getElementById(id);

const els = {
  lockView: $('lock-view'),
  appView: $('app-view'),
  cloudStatus: $('cloud-status-banner'),
  unlockForm: $('unlock-form'),
  pwInput: $('password-input'),
  togglePwBtn: $('toggle-pw-btn'),
  rememberBox: $('remember-device'),
  unlockError: $('unlock-error'),
  unlockBtn: $('unlock-btn'),
  lockLocalCsvBtn: $('lock-local-csv-btn'),
  csvFileInput: $('csv-file-input'),

  modeBadge: $('mode-badge'),
  snapshotSelect: $('snapshot-select'),
  cloudSyncBtn: $('cloud-sync-btn'),
  privacyBtn: $('privacy-btn'),
  importCsvBtn: $('import-csv-btn'),
  exportCsvBtn: $('export-csv-btn'),
  lockBtn: $('lock-btn'),
  metaStrip: $('meta-strip'),
  footerSyncTime: $('footer-sync-time'),

  kpiValue: $('kpi-value'),
  kpiValBadge: $('kpi-val-badge'),
  kpiValSub: $('kpi-val-sub'),
  kpiCost: $('kpi-cost'),
  kpiCountBadge: $('kpi-count-badge'),
  kpiCostSub: $('kpi-cost-sub'),
  kpiPnl: $('kpi-pnl'),
  kpiReturnBadge: $('kpi-return-badge'),
  kpiPnlSub: $('kpi-pnl-sub'),
  kpiWinBadge: $('kpi-win-badge'),
  kpiBest: $('kpi-best'),
  kpiBestSub: $('kpi-best-sub'),
  kpiTopBadge: $('kpi-top-badge'),
  kpiTopName: $('kpi-top-name'),
  kpiTopSub: $('kpi-top-sub'),

  trendSub: $('trend-sub'),
  overviewBody: $('overview-table-body'),
  gotoHoldingsBtn: $('goto-holdings-btn'),

  holdingsSearch: $('holdings-search'),
  holdingsBody: $('holdings-table-body'),
  holdingsFoot: $('holdings-table-foot'),

  diffSubtitle: $('diff-subtitle'),
  diffBadges: $('diff-badges'),
  diffBody: $('diff-table-body'),
  diffFoot: $('diff-table-foot'),

  stockSelect: $('stock-select'),
  stockChips: $('stock-chips'),
  shShares: $('sh-shares'),
  shPrice: $('sh-price'),
  shVal: $('sh-val'),
  shPnl: $('sh-pnl'),
  stockHistoryBody: $('stock-history-body'),
  toast: $('toast')
};

/* ----------------------------- Formatters ----------------------------- */
function fmtMoney(val, showSign = false) {
  if (state.privacyMode) return '••••••';
  const n = Math.round(Number(val) || 0);
  const absStr = Math.abs(n).toLocaleString('en-US');
  if (n > 0) return showSign ? `+$${absStr}` : `$${absStr}`;
  if (n < 0) return `-$${absStr}`;
  return '$0';
}

function fmtInt(val, showSign = false) {
  const n = Math.round(Number(val) || 0);
  const absStr = Math.abs(n).toLocaleString('en-US');
  if (n > 0) return showSign ? `+${absStr}` : absStr;
  if (n < 0) return `-${absStr}`;
  return '0';
}

function fmtPrice(val) {
  const n = Number(val) || 0;
  return n === 0 ? '-' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtPct(val, showSign = false) {
  const pct = (Number(val) || 0) * 100;
  const s = Math.abs(pct).toFixed(2) + '%';
  if (pct > 0) return showSign ? `+${s}` : s;
  if (pct < 0) return `-${s}`;
  return '0.00%';
}

function gainLossClass(val) {
  const n = Number(val) || 0;
  if (n > 0) return 'text-gain';
  if (n < 0) return 'text-loss';
  return 'text-muted';
}

function gainLossPillClass(val) {
  const n = Number(val) || 0;
  if (n > 0) return 'pill pill-gain';
  if (n < 0) return 'pill pill-loss';
  return 'pill pill-slate';
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => els.toast.classList.add('hidden'), 3200);
}

/* ----------------------------- Init & Auth ----------------------------- */
async function init() {
  bindEvents();
  await loadCloudEnvelope();

  // 嘗試使用記住的密碼自動解鎖
  const savedPw = localStorage.getItem(STORAGE_KEY_LOCAL) || sessionStorage.getItem(STORAGE_KEY_SESSION);
  if (savedPw && state.cloudEnvelope && !state.cloudEnvelope.empty && state.cloudEnvelope.ciphertext) {
    try {
      const decrypted = await decryptPayload(state.cloudEnvelope, savedPw);
      state.activePassword = savedPw;
      enterDashboard(decrypted, 'cloud');
    } catch {
      localStorage.removeItem(STORAGE_KEY_LOCAL);
      sessionStorage.removeItem(STORAGE_KEY_SESSION);
    }
  }
}

async function loadCloudEnvelope() {
  try {
    const res = await fetch(`./data/portfolio.enc.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const env = await res.json();
    state.cloudEnvelope = env;

    if (env.empty || !env.ciphertext) {
      els.cloudStatus.className = 'status-pill status-empty';
      els.cloudStatus.textContent = '⏳ 尚未收到首次雲端同步資料，可直接點下方載入本機 CSV 預覽。';
      els.unlockBtn.disabled = true;
    } else {
      const count = env.snapshotCount || '?';
      const updated = env.updatedAt ? new Date(env.updatedAt).toLocaleString('zh-TW') : '';
      els.cloudStatus.className = 'status-pill status-ready';
      els.cloudStatus.textContent = `✅ 雲端加密資料已就緒（共 ${count} 筆快照｜更新於 ${updated}）`;
      els.unlockBtn.disabled = false;
    }
  } catch (err) {
    els.cloudStatus.className = 'status-pill status-empty';
    els.cloudStatus.textContent = 'ℹ️ 無法讀取雲端加密檔（可直接使用下方本機 CSV 預覽模式）。';
    els.unlockBtn.disabled = true;
    console.warn('loadCloudEnvelope:', err);
  }
}

async function handleUnlock(e) {
  e.preventDefault();
  const pw = els.pwInput.value;
  if (!pw || !state.cloudEnvelope || !state.cloudEnvelope.ciphertext) return;

  els.unlockError.classList.add('hidden');
  els.unlockBtn.disabled = true;
  els.unlockBtn.textContent = '🔐 正在本地端解密…';

  try {
    const decrypted = await decryptPayload(state.cloudEnvelope, pw);
    if (!decrypted || !Array.isArray(decrypted.snapshots) || decrypted.snapshots.length === 0) {
      throw new Error('解密後找不到有效快照資料');
    }
    if (els.rememberBox.checked) {
      localStorage.setItem(STORAGE_KEY_LOCAL, pw);
    } else {
      sessionStorage.setItem(STORAGE_KEY_SESSION, pw);
    }
    state.activePassword = pw;
    els.pwInput.value = '';
    enterDashboard(decrypted, 'cloud');
  } catch (err) {
    els.unlockError.textContent = '❌ 密碼錯誤或資料無法解密，請確認後再試。';
    els.unlockError.classList.remove('hidden');
  } finally {
    els.unlockBtn.disabled = false;
    els.unlockBtn.textContent = '🔓 解密並進入儀表板';
  }
}

async function handleLocalCsvFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  const parsedList = [];

  for (const file of Array.from(fileList)) {
    const buf = await file.arrayBuffer();
    const text = await decodeCsvBuffer(buf);
    const snap = parseBrokerCsvText(text, {
      id: `local::${file.name}`,
      fileName: file.name,
      updatedAt: new Date(file.lastModified).toISOString()
    });
    if (snap) parsedList.push(snap);
  }

  if (parsedList.length === 0) {
    showToast('⚠️ 找不到有效的券商「證券未實現彙總」CSV 資料。');
    return;
  }

  const existing = state.dataset?.snapshots || [];
  const merged = buildPortfolioDataset(existing, parsedList);
  enterDashboard(merged, 'local');
  showToast(`✅ 已載入 ${parsedList.length} 份本機 CSV（共 ${merged.snapshots.length} 筆快照）`);
}

function enterDashboard(dataset, mode) {
  state.dataset = dataset;
  state.sourceMode = mode;
  state.selectedSnapIdx = dataset.snapshots.length - 1;

  const latest = dataset.snapshots[state.selectedSnapIdx];
  state.selectedStock = latest?.holdings?.[0]?.name || '';

  els.lockView.classList.add('hidden');
  els.appView.classList.remove('hidden');

  if (mode === 'cloud') {
    els.modeBadge.textContent = 'AES-256 雲端同步';
    els.modeBadge.className = 'badge badge-cyan';
  } else {
    els.modeBadge.textContent = '本機 CSV 預覽模式';
    els.modeBadge.className = 'badge pill-amber';
  }

  populateSnapshotSelect();
  renderAll();
}

function lockDashboard() {
  state.dataset = null;
  state.activePassword = '';
  localStorage.removeItem(STORAGE_KEY_LOCAL);
  sessionStorage.removeItem(STORAGE_KEY_SESSION);
  Object.values(state.charts).forEach(ch => ch && ch.destroy());
  state.charts = { allocation: null, pnl: null, trend: null, stockHistory: null };
  els.appView.classList.add('hidden');
  els.lockView.classList.remove('hidden');
  els.pwInput.focus();
}

/* ----------------------------- Rendering ----------------------------- */
function populateSnapshotSelect() {
  const snaps = state.dataset.snapshots;
  els.snapshotSelect.innerHTML = snaps
    .map((s, idx) => `<option value="${idx}" ${idx === state.selectedSnapIdx ? 'selected' : ''}>${escapeHtml(s.snapTime)} (${s.summary.count} 檔)</option>`)
    .join('');
}

function renderAll() {
  if (!state.dataset || state.dataset.snapshots.length === 0) return;
  const snaps = state.dataset.snapshots;
  const curr = snaps[state.selectedSnapIdx];
  const prev = state.selectedSnapIdx > 0 ? snaps[state.selectedSnapIdx - 1] : null;

  els.metaStrip.textContent = `資料基準：${curr.snapTime}（${curr.fileName}）｜累積 ${snaps.length} 筆快照`;
  els.footerSyncTime.textContent = `最後建置：${new Date(state.dataset.generatedAt).toLocaleString('zh-TW')}`;

  renderKpis(curr, prev);
  renderOverviewTable(curr);
  renderHoldingsTable(curr);
  renderDiffTab(snaps, state.selectedSnapIdx);
  renderStockHistoryTab(snaps);
  renderCharts(snaps, curr);
}

function renderKpis(curr, prev) {
  const { summary, holdings } = curr;
  const valDiff = prev ? summary.totalValue - prev.summary.totalValue : 0;
  const pnlDiff = prev ? summary.totalPnl - prev.summary.totalPnl : 0;

  // Card 1: Total Market Value
  els.kpiValue.textContent = fmtMoney(summary.totalValue);
  els.kpiValBadge.textContent = state.selectedSnapIdx === state.dataset.snapshots.length - 1 ? '最新快照' : '歷史快照';
  els.kpiValSub.innerHTML = prev
    ? `較前期 <span class="${gainLossClass(valDiff)} mono">${fmtMoney(valDiff, true)}</span>`
    : `融資 ${fmtMoney(summary.marginAmt)}｜利息 ${fmtMoney(summary.marginInt)}`;

  // Card 2: Total Cost
  els.kpiCost.textContent = fmtMoney(summary.totalCost);
  els.kpiCountBadge.textContent = `${summary.count} 檔持股`;
  const avgPerStock = summary.count > 0 ? summary.totalCost / summary.count : 0;
  els.kpiCostSub.textContent = `平均單檔投入 ${fmtMoney(avgPerStock)}`;

  // Card 3: Unrealized P&L & Return
  els.kpiPnl.textContent = fmtMoney(summary.totalPnl, true);
  els.kpiPnl.className = `kpi-num mono ${gainLossClass(summary.totalPnl)}`;
  els.kpiReturnBadge.textContent = fmtPct(summary.totalReturn, true);
  els.kpiReturnBadge.className = gainLossPillClass(summary.totalReturn);
  els.kpiPnlSub.innerHTML = prev
    ? `較前期損益 <span class="${gainLossClass(pnlDiff)} mono">${fmtMoney(pnlDiff, true)}</span>`
    : '初始快照基準（匯入第 2 份顯示變動）';

  // Card 4: Win / Loss & Best Performer
  const gains = holdings.filter(h => h.estPnl > 0).length;
  const losses = holdings.filter(h => h.estPnl < 0).length;
  const best = [...holdings].sort((a, b) => b.returnRate - a.returnRate)[0];
  els.kpiWinBadge.textContent = `${gains} 盈 / ${losses} 虧`;
  els.kpiBest.textContent = best ? best.name : '-';
  els.kpiBestSub.innerHTML = best
    ? `報酬率 <span class="${gainLossClass(best.returnRate)} mono">${fmtPct(best.returnRate, true)}</span>（${fmtMoney(best.estPnl, true)}）`
    : '-';

  // Card 5: Top Holding
  const top = holdings[0];
  const topWeight = top && summary.totalValue > 0 ? top.marketValue / summary.totalValue : 0;
  els.kpiTopBadge.textContent = `佔比 ${fmtPct(topWeight)}`;
  els.kpiTopName.textContent = top ? top.name : '-';
  els.kpiTopSub.textContent = top
    ? `現值 ${fmtMoney(top.marketValue)}｜${fmtInt(top.shares)} 股`
    : '-';
}

function renderOverviewTable(curr) {
  const totalVal = curr.summary.totalValue || 1;
  els.overviewBody.innerHTML = curr.holdings
    .map(h => {
      const weight = h.marketValue / totalVal;
      return `
        <tr class="clickable" data-stock="${escapeHtml(h.name)}">
          <td class="stock-name-cell">${escapeHtml(h.name)}</td>
          <td class="num">${fmtInt(h.shares)}</td>
          <td class="num">${fmtPrice(h.avgPrice)}</td>
          <td class="num">${fmtPrice(h.marketPrice)}</td>
          <td class="num">${fmtMoney(h.cost)}</td>
          <td class="num">${fmtMoney(h.marketValue)}</td>
          <td class="num ${gainLossClass(h.estPnl)}">${fmtMoney(h.estPnl, true)}</td>
          <td class="num"><span class="${gainLossPillClass(h.returnRate)} mono">${fmtPct(h.returnRate, true)}</span></td>
          <td>
            <div class="weight-cell">
              <div class="weight-bar"><div class="weight-fill" style="width:${(weight * 100).toFixed(1)}%"></div></div>
              <span class="mono" style="width:52px;text-align:right;font-size:12px;">${fmtPct(weight)}</span>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderHoldingsTable(curr) {
  const totalVal = curr.summary.totalValue || 1;
  const q = state.holdingsSearch.trim().toLowerCase();

  let list = curr.holdings.map(h => ({
    ...h,
    weight: h.marketValue / totalVal,
    priceGap: h.avgPrice > 0 ? (h.marketPrice - h.avgPrice) / h.avgPrice : 0
  }));

  if (q) list = list.filter(h => h.name.toLowerCase().includes(q));
  if (state.holdingsFilter === 'gain') list = list.filter(h => h.estPnl > 0);
  if (state.holdingsFilter === 'loss') list = list.filter(h => h.estPnl < 0);

  const dir = state.sortDir === 'asc' ? 1 : -1;
  list.sort((a, b) => {
    if (state.sortKey === 'name') return a.name.localeCompare(b.name, 'zh-Hant') * dir;
    return ((a[state.sortKey] || 0) - (b[state.sortKey] || 0)) * dir;
  });

  // Update header sort indicator
  document.querySelectorAll('#tab-holdings th[data-sort]').forEach(th => {
    th.classList.remove('sorted-asc', 'sorted-desc');
    if (th.dataset.sort === state.sortKey) {
      th.classList.add(state.sortDir === 'asc' ? 'sorted-asc' : 'sorted-desc');
    }
  });

  els.holdingsBody.innerHTML = list.length === 0
    ? '<tr><td colspan="11" style="text-align:center;color:var(--text-muted);padding:24px;">查無符合條件的持股</td></tr>'
    : list.map(h => `
      <tr class="clickable" data-stock="${escapeHtml(h.name)}">
        <td class="stock-name-cell">${escapeHtml(h.name)}</td>
        <td><span class="pill pill-slate">${escapeHtml(h.tradeType)}</span></td>
        <td class="num">${fmtInt(h.shares)}</td>
        <td class="num">${fmtPrice(h.avgPrice)}</td>
        <td class="num">${fmtPrice(h.marketPrice)}</td>
        <td class="num">${fmtMoney(h.cost)}</td>
        <td class="num">${fmtMoney(h.marketValue)}</td>
        <td class="num ${gainLossClass(h.estPnl)}">${fmtMoney(h.estPnl, true)}</td>
        <td class="num"><span class="${gainLossPillClass(h.returnRate)} mono">${fmtPct(h.returnRate, true)}</span></td>
        <td class="num">${fmtPct(h.weight)}</td>
        <td class="num ${gainLossClass(h.priceGap)}">${fmtPct(h.priceGap, true)}</td>
      </tr>
    `).join('');

  const sumShares = list.reduce((s, h) => s + h.shares, 0);
  const sumCost = list.reduce((s, h) => s + h.cost, 0);
  const sumVal = list.reduce((s, h) => s + h.marketValue, 0);
  const sumPnl = list.reduce((s, h) => s + h.estPnl, 0);
  const sumRet = sumCost > 0 ? sumPnl / sumCost : 0;
  const sumWeight = sumVal / totalVal;

  els.holdingsFoot.innerHTML = `
    <tr>
      <td>篩選合計（${list.length} 檔）</td>
      <td>-</td>
      <td class="num">${fmtInt(sumShares)}</td>
      <td class="num">-</td>
      <td class="num">-</td>
      <td class="num">${fmtMoney(sumCost)}</td>
      <td class="num">${fmtMoney(sumVal)}</td>
      <td class="num ${gainLossClass(sumPnl)}">${fmtMoney(sumPnl, true)}</td>
      <td class="num ${gainLossClass(sumRet)}">${fmtPct(sumRet, true)}</td>
      <td class="num">${fmtPct(sumWeight)}</td>
      <td class="num">-</td>
    </tr>
  `;
}

function renderDiffTab(snaps, idx) {
  const { curr, prev, rows } = computeSnapshotDiff(snaps, idx);
  els.diffSubtitle.textContent = prev
    ? `比較：${prev.snapTime} → ${curr.snapTime}`
    : `目前僅有 1 筆快照（${curr.snapTime}）；匯入第 2 份以上 CSV 後將自動產生前後期異動對照。`;

  const counts = rows.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] || 0) + 1;
    return acc;
  }, {});

  const badgeHtml = [];
  if (counts['新增買進']) badgeHtml.push(`<span class="pill pill-cyan">新增買進 ${counts['新增買進']}</span>`);
  if (counts['加碼']) badgeHtml.push(`<span class="pill pill-gain">加碼 ${counts['加碼']}</span>`);
  if (counts['減碼']) badgeHtml.push(`<span class="pill pill-amber">減碼 ${counts['減碼']}</span>`);
  if (counts['已出清']) badgeHtml.push(`<span class="pill pill-loss">已出清 ${counts['已出清']}</span>`);
  if (badgeHtml.length === 0) {
    badgeHtml.push(`<span class="pill pill-slate">${prev ? '持股張數無異動' : '初始快照基準'}</span>`);
  }
  els.diffBadges.innerHTML = badgeHtml.join('');

  const statusPill = st => {
    if (st === '新增買進') return 'pill pill-cyan';
    if (st === '加碼') return 'pill pill-gain';
    if (st === '減碼') return 'pill pill-amber';
    if (st === '已出清') return 'pill pill-loss';
    return 'pill pill-slate';
  };

  els.diffBody.innerHTML = rows.map(r => `
    <tr class="clickable" data-stock="${escapeHtml(r.name)}">
      <td class="stock-name-cell">${escapeHtml(r.name)}</td>
      <td><span class="${statusPill(r.status)}">${r.status}</span></td>
      <td class="num">${fmtInt(r.prevShares)}</td>
      <td class="num">${fmtInt(r.currShares)}</td>
      <td class="num ${gainLossClass(r.sharesDiff)}">${fmtInt(r.sharesDiff, true)}</td>
      <td class="num">${fmtPrice(r.prevAvg)}</td>
      <td class="num">${fmtPrice(r.currAvg)}</td>
      <td class="num">${fmtPrice(r.prevPrice)}</td>
      <td class="num">${fmtPrice(r.currPrice)}</td>
      <td class="num">${fmtMoney(r.prevVal)}</td>
      <td class="num">${fmtMoney(r.currVal)}</td>
      <td class="num ${gainLossClass(r.valDiff)}">${fmtMoney(r.valDiff, true)}</td>
      <td class="num ${gainLossClass(r.pnlDiff)}">${fmtMoney(r.pnlDiff, true)}</td>
    </tr>
  `).join('');

  const totPrevVal = rows.reduce((s, r) => s + r.prevVal, 0);
  const totCurrVal = rows.reduce((s, r) => s + r.currVal, 0);
  const totValDiff = totCurrVal - totPrevVal;
  const totPnlDiff = rows.reduce((s, r) => s + r.pnlDiff, 0);

  els.diffFoot.innerHTML = `
    <tr>
      <td>合計</td>
      <td>-</td>
      <td class="num">${fmtInt(rows.reduce((s, r) => s + r.prevShares, 0))}</td>
      <td class="num">${fmtInt(rows.reduce((s, r) => s + r.currShares, 0))}</td>
      <td class="num">${fmtInt(rows.reduce((s, r) => s + r.sharesDiff, 0), true)}</td>
      <td class="num">-</td><td class="num">-</td><td class="num">-</td><td class="num">-</td>
      <td class="num">${fmtMoney(totPrevVal)}</td>
      <td class="num">${fmtMoney(totCurrVal)}</td>
      <td class="num ${gainLossClass(totValDiff)}">${fmtMoney(totValDiff, true)}</td>
      <td class="num ${gainLossClass(totPnlDiff)}">${fmtMoney(totPnlDiff, true)}</td>
    </tr>
  `;
}

function renderStockHistoryTab(snaps) {
  const nameSet = new Set();
  snaps[snaps.length - 1].holdings.forEach(h => nameSet.add(h.name));
  snaps.forEach(s => s.holdings.forEach(h => nameSet.add(h.name)));
  const allNames = Array.from(nameSet);

  if (!allNames.includes(state.selectedStock)) {
    state.selectedStock = allNames[0] || '';
  }

  els.stockSelect.innerHTML = allNames
    .map(n => `<option value="${escapeHtml(n)}" ${n === state.selectedStock ? 'selected' : ''}>${escapeHtml(n)}</option>`)
    .join('');

  els.stockChips.innerHTML = allNames
    .map(n => `<button type="button" class="stock-chip ${n === state.selectedStock ? 'active' : ''}" data-chip="${escapeHtml(n)}">${escapeHtml(n)}</button>`)
    .join('');

  const records = [];
  for (const s of snaps) {
    const found = s.holdings.find(h => h.name === state.selectedStock);
    if (found) records.push({ snapTime: s.snapTime, snapDate: s.snapDate, ...found });
  }

  const latest = records[records.length - 1];
  if (latest) {
    els.shShares.textContent = `${fmtInt(latest.shares)} 股`;
    els.shPrice.textContent = `${fmtPrice(latest.avgPrice)} / ${fmtPrice(latest.marketPrice)}`;
    els.shVal.textContent = `${fmtMoney(latest.marketValue)} / ${fmtMoney(latest.cost)}`;
    els.shPnl.textContent = `${fmtMoney(latest.estPnl, true)} (${fmtPct(latest.returnRate, true)})`;
    els.shPnl.className = `mono ${gainLossClass(latest.estPnl)}`;
  }

  els.stockHistoryBody.innerHTML = [...records].reverse().map(r => `
    <tr>
      <td class="mono">${escapeHtml(r.snapTime)}</td>
      <td class="num">${fmtInt(r.shares)}</td>
      <td class="num">${fmtPrice(r.avgPrice)}</td>
      <td class="num">${fmtPrice(r.marketPrice)}</td>
      <td class="num">${fmtMoney(r.cost)}</td>
      <td class="num">${fmtMoney(r.marketValue)}</td>
      <td class="num ${gainLossClass(r.estPnl)}">${fmtMoney(r.estPnl, true)}</td>
      <td class="num"><span class="${gainLossPillClass(r.returnRate)} mono">${fmtPct(r.returnRate, true)}</span></td>
    </tr>
  `).join('');

  renderStockHistoryChart(records);
}

/* ----------------------------- Charts ----------------------------- */
function renderCharts(snaps, curr) {
  if (typeof window.Chart === 'undefined') return;
  window.Chart.defaults.color = '#8ea1b8';
  window.Chart.defaults.borderColor = 'rgba(27, 40, 56, 0.75)';
  window.Chart.defaults.font.family = "'Inter', 'Noto Sans TC', sans-serif";

  renderAllocationChart(curr);
  renderPnlChart(curr);
  renderTrendChart(snaps);
}

function renderAllocationChart(curr) {
  if (state.charts.allocation) state.charts.allocation.destroy();
  const ctx = $('chart-allocation');
  const totalVal = curr.summary.totalValue || 1;

  state.charts.allocation = new window.Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: curr.holdings.map(h => h.name),
      datasets: [{
        data: curr.holdings.map(h => h.marketValue),
        backgroundColor: curr.holdings.map((_, i) => CHART_PALETTE[i % CHART_PALETTE.length]),
        borderColor: '#0d141d',
        borderWidth: 2,
        hoverOffset: 8
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '64%',
      onClick: (_, elements) => {
        if (elements.length > 0) {
          const stock = curr.holdings[elements[0].index]?.name;
          if (stock) jumpToStockHistory(stock);
        }
      },
      plugins: {
        legend: {
          position: 'right',
          labels: { boxWidth: 11, padding: 12, color: '#cbd5e1', font: { size: 12 } }
        },
        tooltip: {
          backgroundColor: '#0b121b',
          borderColor: '#273a52',
          borderWidth: 1,
          callbacks: {
            label: c => {
              const val = c.parsed;
              const pct = ((val / totalVal) * 100).toFixed(2);
              return ` ${c.label}: ${fmtMoney(val)} (${pct}%)`;
            }
          }
        }
      }
    }
  });
}

function renderPnlChart(curr) {
  if (state.charts.pnl) state.charts.pnl.destroy();
  const ctx = $('chart-pnl');
  const isRate = state.pnlChartMode === 'rate';
  const sorted = [...curr.holdings].sort((a, b) =>
    isRate ? b.returnRate - a.returnRate : b.estPnl - a.estPnl
  );

  const values = sorted.map(h => (isRate ? +(h.returnRate * 100).toFixed(2) : h.estPnl));
  const colors = values.map(v => (v >= 0 ? 'rgba(244, 63, 94, 0.85)' : 'rgba(16, 185, 129, 0.85)'));

  state.charts.pnl = new window.Chart(ctx, {
    type: 'bar',
    data: {
      labels: sorted.map(h => h.name),
      datasets: [{
        label: isRate ? '報酬率 (%)' : '預估損益 (NT$)',
        data: values,
        backgroundColor: colors,
        borderRadius: 6,
        maxBarThickness: 28
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      onClick: (_, elements) => {
        if (elements.length > 0) {
          const stock = sorted[elements[0].index]?.name;
          if (stock) jumpToStockHistory(stock);
        }
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#0b121b',
          borderColor: '#273a52',
          borderWidth: 1,
          callbacks: {
            label: c => (isRate ? ` ${c.parsed.x > 0 ? '+' : ''}${c.parsed.x.toFixed(2)}%` : ` ${fmtMoney(c.parsed.x, true)}`)
          }
        }
      },
      scales: {
        x: {
          grid: { color: 'rgba(27, 40, 56, 0.65)' },
          ticks: {
            callback: v => (isRate ? `${v}%` : (state.privacyMode ? '•••' : Number(v).toLocaleString()))
          }
        },
        y: {
          grid: { display: false },
          ticks: { color: '#dce6f2', font: { size: 12 } }
        }
      }
    }
  });
}

function renderTrendChart(snaps) {
  if (state.charts.trend) state.charts.trend.destroy();
  const ctx = $('chart-trend');
  els.trendSub.textContent = snaps.length === 1
    ? '目前為第 1 筆基準快照；匯入第 2 份以上 CSV 後將自動繪製完整趨勢折線圖'
    : `共累積 ${snaps.length} 筆快照（${snaps[0].snapDate} ～ ${snaps[snaps.length - 1].snapDate}）`;

  const labels = snaps.map(s => s.snapDate);
  let datasets = [];
  let isPct = false;

  if (state.trendChartMode === 'value') {
    datasets = [
      {
        label: '總預估現值',
        data: snaps.map(s => s.summary.totalValue),
        borderColor: '#22d3ee',
        backgroundColor: 'rgba(34, 211, 238, 0.14)',
        fill: true,
        tension: 0.3,
        pointRadius: 4
      },
      {
        label: '總投入成本',
        data: snaps.map(s => s.summary.totalCost),
        borderColor: '#94a3b8',
        borderDash: [5, 5],
        fill: false,
        tension: 0.3,
        pointRadius: 3
      }
    ];
  } else if (state.trendChartMode === 'pnl') {
    datasets = [{
      label: '總預估損益',
      data: snaps.map(s => s.summary.totalPnl),
      borderColor: '#fb7185',
      backgroundColor: 'rgba(244, 63, 94, 0.14)',
      fill: true,
      tension: 0.3,
      pointRadius: 4
    }];
  } else {
    isPct = true;
    datasets = [{
      label: '總報酬率 (%)',
      data: snaps.map(s => +(s.summary.totalReturn * 100).toFixed(2)),
      borderColor: '#fbbf24',
      backgroundColor: 'rgba(251, 191, 36, 0.12)',
      fill: true,
      tension: 0.3,
      pointRadius: 4
    }];
  }

  state.charts.trend = new window.Chart(ctx, {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: '#cbd5e1' } },
        tooltip: {
          backgroundColor: '#0b121b',
          borderColor: '#273a52',
          borderWidth: 1,
          callbacks: {
            label: c => (isPct ? ` ${c.dataset.label}: ${c.parsed.y > 0 ? '+' : ''}${c.parsed.y}%` : ` ${c.dataset.label}: ${fmtMoney(c.parsed.y, state.trendChartMode === 'pnl')}`)
          }
        }
      },
      scales: {
        y: {
          ticks: {
            callback: v => (isPct ? `${v}%` : (state.privacyMode ? '•••' : Number(v).toLocaleString()))
          }
        }
      }
    }
  });
}

function renderStockHistoryChart(records) {
  if (typeof window.Chart === 'undefined') return;
  if (state.charts.stockHistory) state.charts.stockHistory.destroy();
  const ctx = $('chart-stock-history');

  state.charts.stockHistory = new window.Chart(ctx, {
    type: 'line',
    data: {
      labels: records.map(r => r.snapDate),
      datasets: [
        {
          label: '市價',
          data: records.map(r => r.marketPrice),
          borderColor: '#22d3ee',
          backgroundColor: 'rgba(34, 211, 238, 0.12)',
          fill: true,
          tension: 0.25,
          pointRadius: 4
        },
        {
          label: '成交均價',
          data: records.map(r => r.avgPrice),
          borderColor: '#fbbf24',
          borderDash: [5, 5],
          fill: false,
          tension: 0.25,
          pointRadius: 3
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: '#cbd5e1' } }
      }
    }
  });
}

/* ----------------------------- Navigation & Export ----------------------------- */
function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach(p => {
    const match = p.id === `tab-${tabName}`;
    p.classList.toggle('hidden', !match);
    p.classList.toggle('active', match);
  });
}

function jumpToStockHistory(stockName) {
  state.selectedStock = stockName;
  switchTab('stock-history');
  renderStockHistoryTab(state.dataset.snapshots);
}

function exportCurrentCsv() {
  if (!state.dataset) return;
  const curr = state.dataset.snapshots[state.selectedSnapIdx];
  const headers = ['快照時間', '股票名稱', '交易別', '幣別', '股數', '成交均價', '市價', '付出成本', '現值', '預估損益', '報酬率'];
  const lines = [headers.join(',')];
  for (const h of curr.holdings) {
    lines.push([
      curr.snapTime,
      `"${h.name.replace(/"/g, '""')}"`,
      h.tradeType,
      h.currency,
      h.shares,
      h.avgPrice,
      h.marketPrice,
      h.cost,
      h.marketValue,
      h.estPnl,
      `${(h.returnRate * 100).toFixed(2)}%`
    ].join(','));
  }
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `持股報表_${curr.snapDate.replace(/\//g, '')}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('✅ 已匯出目前快照 CSV 報表');
}

/* ----------------------------- Event Wiring ----------------------------- */
function bindEvents() {
  els.unlockForm.addEventListener('submit', handleUnlock);

  els.togglePwBtn.addEventListener('click', () => {
    const isPw = els.pwInput.type === 'password';
    els.pwInput.type = isPw ? 'text' : 'password';
    els.togglePwBtn.textContent = isPw ? '🙈' : '👁';
  });

  els.lockLocalCsvBtn.addEventListener('click', () => els.csvFileInput.click());
  els.importCsvBtn.addEventListener('click', () => els.csvFileInput.click());
  els.csvFileInput.addEventListener('change', async e => {
    await handleLocalCsvFiles(e.target.files);
    e.target.value = '';
  });

  els.snapshotSelect.addEventListener('change', e => {
    state.selectedSnapIdx = Number(e.target.value);
    renderAll();
  });

  els.privacyBtn.addEventListener('click', () => {
    state.privacyMode = !state.privacyMode;
    els.privacyBtn.classList.toggle('active-toggle', state.privacyMode);
    els.privacyBtn.textContent = state.privacyMode ? '🙈 已開啟遮罩' : '👁️ 隱私遮罩';
    renderAll();
  });

  els.cloudSyncBtn.addEventListener('click', handleCloudSyncClick);

  els.exportCsvBtn.addEventListener('click', exportCurrentCsv);
  els.lockBtn.addEventListener('click', lockDashboard);

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  els.gotoHoldingsBtn.addEventListener('click', () => switchTab('holdings'));

  // Mini chart switches
  document.querySelectorAll('[data-pnl-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.pnlChartMode = btn.dataset.pnlMode;
      document.querySelectorAll('[data-pnl-mode]').forEach(b => b.classList.toggle('active', b === btn));
      renderPnlChart(state.dataset.snapshots[state.selectedSnapIdx]);
    });
  });

  document.querySelectorAll('[data-trend-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.trendChartMode = btn.dataset.trendMode;
      document.querySelectorAll('[data-trend-mode]').forEach(b => b.classList.toggle('active', b === btn));
      renderTrendChart(state.dataset.snapshots);
    });
  });

  // Holdings search & filter
  els.holdingsSearch.addEventListener('input', e => {
    state.holdingsSearch = e.target.value;
    renderHoldingsTable(state.dataset.snapshots[state.selectedSnapIdx]);
  });

  document.querySelectorAll('[data-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.holdingsFilter = btn.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach(b => b.classList.toggle('active', b === btn));
      renderHoldingsTable(state.dataset.snapshots[state.selectedSnapIdx]);
    });
  });

  // Sortable headers
  document.querySelectorAll('#tab-holdings th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
      } else {
        state.sortKey = key;
        state.sortDir = key === 'name' ? 'asc' : 'desc';
      }
      renderHoldingsTable(state.dataset.snapshots[state.selectedSnapIdx]);
    });
  });

  // Row click -> Stock history drill-down
  [els.overviewBody, els.holdingsBody, els.diffBody].forEach(tbody => {
    tbody.addEventListener('click', e => {
      const tr = e.target.closest('tr[data-stock]');
      if (tr) jumpToStockHistory(tr.dataset.stock);
    });
  });

  // Stock history selectors
  els.stockSelect.addEventListener('change', e => {
    state.selectedStock = e.target.value;
    renderStockHistoryTab(state.dataset.snapshots);
  });

  els.stockChips.addEventListener('click', e => {
    const btn = e.target.closest('button[data-chip]');
    if (btn) {
      state.selectedStock = btn.dataset.chip;
      renderStockHistoryTab(state.dataset.snapshots);
    }
  });
}

async function handleCloudSyncClick() {
  if (state.isSyncingCloud) return;

  let webhookUrl = (state.dataset?.syncWebhookUrl || '').trim() || (localStorage.getItem(STORAGE_KEY_WEBHOOK) || '').trim();
  if (!webhookUrl) {
    const input = window.prompt(
      '尚未設定雲端同步網址（GitHub Secret: SYNC_WEBHOOK_URL）。\n若你已部署 Apps Script 網頁應用程式，請貼上完整網址（含 ?key=...）：'
    );
    if (!input || !input.trim().startsWith('https://')) return;
    webhookUrl = input.trim();
    localStorage.setItem(STORAGE_KEY_WEBHOOK, webhookUrl);
  }

  state.isSyncingCloud = true;
  els.cloudSyncBtn.disabled = true;
  els.cloudSyncBtn.textContent = '⏳ 掃描 Hi5 中…';

  const prevUpdatedAt = state.cloudEnvelope?.updatedAt || '';

  try {
    let pushedCount = null;
    try {
      const res = await fetch(webhookUrl, { method: 'GET', redirect: 'follow' });
      const data = await res.json();
      if (!data.ok) {
        showToast(`❌ 同步失敗：${data.error || '請檢查同步金鑰與 Apps Script 部署'}`);
        return;
      }
      pushedCount = Number(data.count) || 0;
      if (pushedCount === 0) {
        showToast('✅ 目前已是最新（Hi5 資料夾無新 CSV）');
        return;
      }
      showToast(`🚀 已推送 ${pushedCount} 份新 CSV，正在等待 GitHub 加密部署…`);
    } catch (fetchErr) {
      // 若瀏覽器阻擋跨網域重定向回應，改以 no-cors 發送並輪詢加密檔更新時間
      await fetch(webhookUrl, { method: 'GET', mode: 'no-cors', redirect: 'follow' });
      showToast('🚀 已送出同步請求，正在等待 GitHub 加密部署…');
    }

    // 輪詢 portfolio.enc.json 最多 90 秒，一旦加密檔更新即自動原地解密刷新
    const maxAttempts = 18;
    for (let i = 1; i <= maxAttempts; i++) {
      const sec = i * 5;
      els.cloudSyncBtn.textContent = `⏳ 加密部署中 (${sec}s)…`;
      await new Promise(r => setTimeout(r, 5000));

      try {
        const res = await fetch(`./data/portfolio.enc.json?t=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) continue;
        const env = await res.json();
        if (env.ciphertext && env.updatedAt && env.updatedAt !== prevUpdatedAt) {
          state.cloudEnvelope = env;
          if (state.activePassword) {
            const decrypted = await decryptPayload(env, state.activePassword);
            state.dataset = decrypted;
            state.sourceMode = 'cloud';
            state.selectedSnapIdx = decrypted.snapshots.length - 1;
            populateSnapshotSelect();
            renderAll();
            showToast(`🎉 同步完成！已自動更新至最新快照（共 ${decrypted.snapshots.length} 筆）`);
          } else {
            showToast('🎉 雲端加密檔已更新！請重新整理並輸入密碼檢視。');
          }
          return;
        }
      } catch {
        // continue polling
      }
    }

    showToast('ℹ️ 已送出同步請求；若 GitHub Pages 快取尚未刷新，請稍候 10 秒再按 F5。');
  } catch (err) {
    showToast(`❌ 無法連線至同步端點：${err.message}`);
  } finally {
    state.isSyncingCloud = false;
    els.cloudSyncBtn.disabled = false;
    els.cloudSyncBtn.textContent = '🔄 同步雲端 CSV';
  }
}

init();
