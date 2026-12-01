# NTU COOL VTT Downloader

用 Playwright 自動登入 NTU COOL，批次下載指定課程所有錄影的 VTT 字幕檔。

## 安裝

```bash
npm install
npx playwright install chromium
```

## 設定

```bash
cp .env.example .env
```

編輯 `.env`：

```env
NTU_USERNAME=b12345678
NTU_PASSWORD=your_password
COURSE_URL=https://cool.ntu.edu.tw/courses/56682/modules
HEADLESS=true        # true = 隱藏瀏覽器；false = 顯示瀏覽器（方便除錯）
VTT_TIMEOUT_SEC=30   # 每個影片等待 VTT 的秒數
```

## 執行

### 1. 下載課程字幕（VTT）

```bash
node index.js
```

### 2. 下載課程影片（MP4）

```bash
# 下載全部影片
node download-videos.js

# 只下載第 1 個項目（建議先測試）
node download-videos.js 1

# 下載指定區間（例如第 1 到第 5 個項目）
node download-videos.js 1-5
```

> 若影片沒有直連 MP4（`altSourceUri`），腳本會自動改用 `ffmpeg` 下載串流，請確保系統已安裝 `ffmpeg`（macOS 可用 `brew install ffmpeg`）。

### 3. 偵測單一影片來源（除錯用）

```bash
node probe-video.js [項目編號]
```

## 輸出格式

```
course_56682/
├── 03-06_Lecture_Recording.txt
├── 03-13_Lecture_Recording_1.txt
├── _summary.json
└── videos/
    ├── 03-06_Lecture_Recording.mp4
    └── _video_summary.json
```

## 流程

```
1. 登入 NTU COOL (SSO)
2. 前往課程 modules 頁，列出所有項目連結
3. 逐一開啟每個項目頁
   a. 找到 LTI form (POST → cool-video.dlc.ntu.edu.tw)
   b. 先嘗試 API 直取字幕（不需要開播放器）
   c. 若 API 失敗 → 自動 submit form，開啟影片頁
   d. 攔截所有 .vtt network response（page.on('response')）
   e. 掃描 DOM 的 <track> 元素
   f. 嘗試自動播放觸發字幕載入
   g. 等待指定秒數後繼續下一個
4. 存檔到 course_{id}/ 資料夾
```

## 注意事項

- NTU COOL 用 SAML SSO 登入，第一次可能有 MFA 或驗證碼，建議 `HEADLESS=false` 先試
- VTT 是英文 ASR 自動產生，中文課程準確度有限
- 如果某個錄影抓不到 VTT，可能是該影片沒有字幕，或字幕 URL pattern 不同
- `_summary.json` 記錄每個項目的處理結果
