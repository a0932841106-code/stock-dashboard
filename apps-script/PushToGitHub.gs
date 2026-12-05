/**
 * 方案 B：Google Apps Script 主動推送腳本（監控 Hi5 資料夾 → 觸發 GitHub Actions 加密部署）
 *
 * 使用方式：
 * 1. 前往 https://script.google.com 新增專案（或直接加在原本試算表的 Apps Script 裡新增檔案）
 * 2. 修改下方 saveConfigOnce() 中的 GITHUB_OWNER、GITHUB_REPO、GITHUB_TOKEN，執行一次 saveConfigOnce
 * 3. 執行一次 pushAllCsvToGitHub 推送 Hi5 資料夾內所有現有 CSV
 * 4. 執行一次 enableAutoSyncEvery15Min（或 enableAutoSyncHourly）啟用全自動監控！
 */

const DEFAULT_FOLDER_ID = '1dnfWe1puXylLHBvw8P7dElaZoC_GXI2f';
const MAX_BATCH_BYTES = 40000; // 安全低於 GitHub repository_dispatch 65KB 上限

/**
 * 步驟 1：首次設定（填入你的資訊後，在上方函式選單選 saveConfigOnce 按「執行」一次即可）
 * 執行成功後可將此處的 TOKEN 改回空白字串，密碼會安全儲存在 Script Properties 中。
 */
function saveConfigOnce() {
  const props = PropertiesService.getScriptProperties();
  props.setProperties({
    FOLDER_ID: DEFAULT_FOLDER_ID,
    GITHUB_OWNER: 'a0932841106-code',
    GITHUB_REPO:  'stock-dashboard',
    GITHUB_TOKEN: 'github_pat_請貼上你的Token' // Fine-grained PAT（僅需該 Repo 的 Contents: Read and write）
  });
  Logger.log('✅ 設定已儲存至 Script Properties！請接著執行 pushAllCsvToGitHub 進行首次同步。');
  ensureSyncKey_();
}

/**
 * 網頁一鍵同步端點（部署為「網頁應用程式」後由儀表板按鈕呼叫）
 * 需帶入正確 ?key=<SYNC_KEY>，安全防未授權觸發，且回傳內容不含任何持股個資
 */
function doGet(e) {
  const props = PropertiesService.getScriptProperties();
  const expectedKey = props.getProperty('SYNC_KEY');
  const providedKey = (e && e.parameter && e.parameter.key) ? String(e.parameter.key) : '';

  if (!expectedKey || providedKey !== expectedKey) {
    return jsonResponse_({ ok: false, error: 'Unauthorized: 驗證金鑰無效' });
  }

  const action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action) : 'sync';
  try {
    if (action === 'rebuild') {
      const count = pushAllCsvToGitHub();
      return jsonResponse_({
        ok: true,
        action: 'rebuild',
        count: count,
        message: count > 0
          ? `已推送全部 ${count} 份 CSV 重建，約 25 秒後自動刷新。`
          : 'Hi5 資料夾內沒有 CSV 檔案。'
      });
    }
    const res = syncNewCsvToGitHub();
    return jsonResponse_({
      ok: true,
      action: 'sync',
      count: res.count,
      files: res.files,
      message: res.count > 0
        ? `已偵測並推送 ${res.count} 份新 CSV，等待 GitHub 加密部署中…`
        : '目前已是最新（Hi5 資料夾沒有新的 CSV 檔案）。'
    });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/**
 * 產生（或取得）網頁一鍵同步金鑰，並印出需填入 GitHub Secret (SYNC_WEBHOOK_URL) 的說明
 */
function initSyncKey() {
  const key = ensureSyncKey_();
  Logger.log('🔑 SYNC_KEY 已就緒（已安全儲存於 Script Properties）。');
  Logger.log('請於「部署 → 新增部署作業 → 網頁應用程式」取得 /exec 網址後，在後方加上 ?key=' + key);
  return key;
}

function ensureSyncKey_() {
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('SYNC_KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '');
    props.setProperty('SYNC_KEY', key);
  }
  return key;
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 步驟 2（日常排程自動呼叫）：僅偵測 Hi5 資料夾內「尚未推送過」的新 CSV 並送往 GitHub Actions
 */
function syncNewCsvToGitHub() {
  const cfg = getConfig_();
  const props = PropertiesService.getScriptProperties();
  const pushedIds = new Set(JSON.parse(props.getProperty('PUSHED_FILE_IDS') || '[]'));

  const allCsv = listCsvFiles_(cfg.folderId);
  const newCsv = allCsv.filter(item => !pushedIds.has(item.id));

  if (newCsv.length === 0) {
    Logger.log('ℹ️ Hi5 資料夾沒有新的 CSV 檔案。');
    return { count: 0, files: [] };
  }

  Logger.log(`🚀 發現 ${newCsv.length} 份新 CSV，開始推送至 GitHub Actions...`);
  dispatchBatches_(cfg, newCsv, 'merge');

  newCsv.forEach(item => pushedIds.add(item.id));
  props.setProperty('PUSHED_FILE_IDS', JSON.stringify(Array.from(pushedIds)));
  Logger.log(`✅ 推送完成！GitHub Actions 約 20～40 秒內會完成 AES-256 加密並更新 GitHub Pages。`);
  return { count: newCsv.length, files: newCsv.map(f => f.name) };
}

/**
 * 步驟 3（首次同步／完整重建）：忽略已推送紀錄，將 Hi5 內所有 CSV 重新推送並重建加密檔
 */
function pushAllCsvToGitHub() {
  const cfg = getConfig_();
  const props = PropertiesService.getScriptProperties();
  const allCsv = listCsvFiles_(cfg.folderId);

  if (allCsv.length === 0) {
    Logger.log('⚠️ Hi5 資料夾目前沒有任何 CSV 檔案。');
    return 0;
  }

  Logger.log(`🔄 開始完整推送 ${allCsv.length} 份 CSV 至 GitHub Actions...`);
  dispatchBatches_(cfg, allCsv, 'replace');

  const ids = allCsv.map(item => item.id);
  props.setProperty('PUSHED_FILE_IDS', JSON.stringify(ids));
  Logger.log(`✅ 完整推送完成！請至 GitHub Repo 的 Actions 分頁查看部署進度。`);
  return allCsv.length;
}

/**
 * 啟用每 5 分鐘自動偵測推送（最短免費即時排程）
 */
function enableAutoSyncEvery5Min() {
  disableAutoSync();
  ScriptApp.newTrigger('syncNewCsvToGitHub').timeBased().everyMinutes(5).create();
  Logger.log('✅ 已啟用「每 5 分鐘自動偵測 Hi5 並推送至 GitHub」。');
}

/**
 * 啟用每 15 分鐘自動偵測推送
 */
function enableAutoSyncEvery15Min() {
  disableAutoSync();
  ScriptApp.newTrigger('syncNewCsvToGitHub').timeBased().everyMinutes(15).create();
  Logger.log('✅ 已啟用「每 15 分鐘自動偵測 Hi5 並推送至 GitHub」。');
}

/**
 * 啟用每小時自動偵測推送
 */
function enableAutoSyncHourly() {
  disableAutoSync();
  ScriptApp.newTrigger('syncNewCsvToGitHub').timeBased().everyHours(1).create();
  Logger.log('✅ 已啟用「每小時自動偵測 Hi5 並推送至 GitHub」。');
}

/**
 * 停用所有自動推送排程
 */
function disableAutoSync() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'syncNewCsvToGitHub') {
      ScriptApp.deleteTrigger(t);
    }
  });
  Logger.log('⏹️ 已清除自動推送排程。');
}

/* ============================= 內部工具函式 ============================= */

function getConfig_() {
  const props = PropertiesService.getScriptProperties();
  const folderId = props.getProperty('FOLDER_ID') || DEFAULT_FOLDER_ID;
  const owner = props.getProperty('GITHUB_OWNER');
  const repo = props.getProperty('GITHUB_REPO');
  const token = props.getProperty('GITHUB_TOKEN');

  if (!owner || !repo || !token || owner.includes('你的GitHub帳號') || token.includes('請貼上')) {
    throw new Error('請先修改並執行一次 saveConfigOnce()，填入正確的 GITHUB_OWNER、GITHUB_REPO 與 GITHUB_TOKEN。');
  }
  return { folderId, owner, repo, token };
}

function listCsvFiles_(folderId) {
  const folder = DriveApp.getFolderById(folderId);
  const files = folder.getFiles();
  const list = [];

  while (files.hasNext()) {
    const file = files.next();
    if (file.isTrashed()) continue;
    const name = file.getName();
    if (!name.toLowerCase().endsWith('.csv')) continue;

    const bytes = file.getBlob().getBytes();
    list.push({
      id: file.getId(),
      name: name,
      updatedAt: file.getLastUpdated().toISOString(),
      contentBase64: Utilities.base64Encode(bytes)
    });
  }

  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

function dispatchBatches_(cfg, items, initialMode) {
  const batches = [];
  let current = [];
  let currentSize = 0;

  for (const item of items) {
    const itemSize = JSON.stringify(item).length;
    if (current.length > 0 && currentSize + itemSize > MAX_BATCH_BYTES) {
      batches.push(current);
      current = [];
      currentSize = 0;
    }
    current.push(item);
    currentSize += itemSize;
  }
  if (current.length > 0) batches.push(current);

  const url = `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/dispatches`;

  batches.forEach((batch, idx) => {
    const payload = {
      event_type: 'csv_sync',
      client_payload: {
        mode: idx === 0 ? initialMode : 'merge',
        pushedAt: new Date().toISOString(),
        files: batch
      }
    };

    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    const code = res.getResponseCode();
    if (code < 200 || code >= 300) {
      throw new Error(`GitHub API 回傳錯誤 (${code}): ${res.getContentText()}`);
    }
    Logger.log(`📤 批次 ${idx + 1}/${batches.length} 推送成功（含 ${batch.length} 份檔案）`);
    if (idx < batches.length - 1) Utilities.sleep(2000);
  });
}
