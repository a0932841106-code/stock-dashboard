# 台股投資組合互動儀表板（AES-256 加密 ＋ 自動雲端同步）

深色科技感個人台股持股追蹤 Web App，串接 **Google Drive (`Hi5`) → Apps Script 主動推送 → GitHub Actions 自動 AES-256-GCM 加密 → GitHub Pages**，全程零明文資產資料暴露於 Git 歷史或公開網頁。

## 功能特色
- **🔐 前端 AES-256-GCM 密碼鎖**：採用 PBKDF2-SHA256 (210,000 次迭代) + AES-256-GCM 加密 `web/data/portfolio.enc.json`，公開 GitHub Pages 上僅看得到解鎖頁，輸入密碼後在瀏覽器本地解密。
- **📊 深色金融互動儀表板**：5 張 KPI 總覽卡片、持股配置環圈圖、紅漲綠跌損益／報酬率排行柱狀圖、總資產 vs 總成本歷史折線圖。
- **🔄 前後期異動 & 📈 個股歷史鑽取**：自動追蹤歷次 CSV 的加碼／減碼／新增買進／已出清，並支援點擊任一標的查看歷史股數、均價與市價變化。
- **👁️ 一鍵隱私遮罩 & 📂 本機 CSV 離線試算**：隨時遮蔽金額只看百分比，或拖放本機 CSV 離線模擬。
- **⚡ 零建置架構**：免在本機安裝 Node.js / Git 即可直接部署上線。

---

## 10 分鐘上線設定教學

### 步驟 1：建立 GitHub Repository 並上傳檔案
1. 登入 GitHub，點右上角 **+** → **New repository**，名稱取為 `stock-dashboard`，設為 **Public**（免費版 GitHub Pages 需求；你的資料全程 AES-256 加密，外人無法解讀）。
2. 將本資料夾內的全部檔案上傳到該 Repo（包含隱藏資料夾 `.github/workflows/sync-and-deploy.yml`、`.gitignore`、`scripts/`、`web/`、`apps-script/`、`README.md`）。

### 步驟 2：設定儀表板解鎖密碼（GitHub Secrets）
1. 進入 Repo 的 **Settings → Secrets and variables → Actions**。
2. 點 **New repository secret**：
   - **Name**：`DASHBOARD_PASSWORD`
   - **Secret**：填入你自訂的儀表板解鎖密碼（建議 12 碼以上英數混合）
   - 點 **Add secret**。

### 步驟 3：啟用 GitHub Pages
1. 進入 Repo 的 **Settings → Pages**。
2. 在 **Build and deployment → Source** 下拉選單選擇 **GitHub Actions**。
3. 切到上方 **Actions** 分頁，點選 `Sync Encrypted Portfolio & Deploy Pages` → **Run workflow** 執行一次，即可取得你的專屬網址 `https://<你的帳號>.github.io/stock-dashboard/`。

### 步驟 4：建立 GitHub Token（給 Apps Script 推送用）
1. 點右上角頭像 → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**。
2. **Repository access** 選擇 **Only select repositories** → 勾選 `stock-dashboard`。
3. **Permissions → Repository permissions**：將 **Contents** 設為 **Read and write**（其餘維持 No access）。
4. 產生後複製 `github_pat_...` 字串。

### 步驟 5：貼上 Apps Script 啟用自動同步（方案 B）
1. 前往 [script.google.com](https://script.google.com) 建立新專案（或加在你原本試算表的 Apps Script 裡）。
2. 貼上 `apps-script/PushToGitHub.gs` 的完整程式碼並儲存。
3. 修改 `saveConfigOnce()` 裡的 `GITHUB_OWNER`、`GITHUB_REPO`、`GITHUB_TOKEN`，在上方函式選單選擇 **`saveConfigOnce`** 按「執行」一次（首次會要求授權存取 Google Drive 與外部網址）。
4. 接著選擇 **`pushAllCsvToGitHub`** 按「執行」，把 `Hi5` 資料夾內現有的 CSV 推送過去；約 30 秒後重新整理你的 GitHub Pages 網址，輸入密碼就能看到完整儀表板！
5. 最後選擇 **`enableAutoSyncEvery15Min`**（或 **`enableAutoSyncHourly`**）執行一次——以後只要把券商新下載的 CSV 丟進 `Hi5` 資料夾，網頁就會自動加密更新！
