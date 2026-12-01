#!/usr/bin/env node
/**
 * NTU COOL Video Downloader
 * 透過 Playwright 自動登入 NTU COOL，取得課程影片的直連 MP4（或 DASH/HLS 串流）並下載至本機
 *
 * 使用方式：
 *   node download-videos.js          # 下載全部影片
 *   node download-videos.js 1        # 只下載第 1 個項目
 *   node download-videos.js 1-5      # 下載第 1 到第 5 個項目
 */

require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');

// ─── Config ───────────────────────────────────────────────────────
const CONFIG = {
  username:  process.env.NTU_USERNAME || '',
  password:  process.env.NTU_PASSWORD || '',
  courseUrl: process.env.COURSE_URL   || '',
  outputDir: process.env.OUTPUT_DIR   || '',
  headless:  process.env.HEADLESS !== 'false',
  rangeArg:  process.argv[2] || '',
};

if (!CONFIG.username || !CONFIG.password) {
  console.error('❌ 請在 .env 設定 NTU_USERNAME 和 NTU_PASSWORD');
  process.exit(1);
}
if (!CONFIG.courseUrl) {
  console.error('❌ 請在 .env 設定 COURSE_URL');
  process.exit(1);
}

// ─── Logging ─────────────────────────────────────────────────────
const ts   = () => new Date().toLocaleTimeString('zh-TW', { hour12: false });
const log  = (msg) => console.log(`[${ts()}] ${msg}`);
const info = (msg) => console.log(`[${ts()}] ℹ  ${msg}`);
const ok   = (msg) => console.log(`[${ts()}] ✓  ${msg}`);
const warn = (msg) => console.warn(`[${ts()}] ⚠  ${msg}`);
const err  = (msg) => console.error(`[${ts()}] ✗  ${msg}`);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function sanitizeName(name) {
  return name.replace(/[\\/:*?"<>|\n\r\t]/g, '_').trim().replace(/\s+/g, '_').slice(0, 100);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function deriveVideoDir(courseUrl) {
  const match = courseUrl.match(/\/courses\/(\d+)/);
  const courseId = match ? match[1] : 'course';
  return path.join(`course_${courseId}`, 'videos');
}

function normalizeModulesUrl(courseUrl) {
  if (/\/courses\/\d+\/modules\b/.test(courseUrl)) return courseUrl;
  const match = courseUrl.match(/^(https:\/\/cool\.ntu\.edu\.tw\/courses\/\d+)(?:\/)?(?:[?#].*)?$/);
  return match ? `${match[1]}/modules` : courseUrl;
}

function parseRange(arg, total) {
  if (!arg) return { start: 1, end: total };
  const rangeMatch = arg.match(/^(\d+)-(\d+)$/);
  if (rangeMatch) {
    const start = Math.max(1, parseInt(rangeMatch[1], 10));
    const end = Math.min(total, parseInt(rangeMatch[2], 10));
    return { start, end: Math.max(start, end) };
  }
  const single = parseInt(arg, 10);
  if (!Number.isNaN(single) && single >= 1) {
    const clamped = Math.min(total, single);
    return { start: clamped, end: clamped };
  }
  return { start: 1, end: total };
}

// ─── Login & Course Scraping ─────────────────────────────────────
async function fillAndVerify(page, selectors, value, label) {
  const locator = page.locator(selectors.join(', ')).locator('visible=true').first();
  await locator.waitFor({ state: 'visible', timeout: 15000 });
  await locator.fill(value);
  const actual = await locator.inputValue().catch(() => '');
  if (actual !== value) {
    throw new Error(`${label} 欄位填入失敗`);
  }
}

async function login(page) {
  info('前往 NTU COOL 登入頁...');
  await page.goto('https://cool.ntu.edu.tw/login/saml', { waitUntil: 'networkidle', timeout: 30000 });

  const userFields = [
    '#username', 'input[name="username"]', 'input[name="j_username"]',
    'input[name="UserName"]', 'input[autocomplete="username"]', 'input[type="email"]', 'input[type="text"]',
  ];
  const passFields = [
    '#password', 'input[name="password"]', 'input[name="j_password"]',
    'input[name="Password"]', 'input[autocomplete="current-password"]', 'input[type="password"]',
  ];

  await page.waitForSelector(userFields.join(', '), { timeout: 15000 });
  await fillAndVerify(page, userFields, CONFIG.username, '帳號');
  await fillAndVerify(page, passFields, CONFIG.password, '密碼');

  info('提交登入...');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle', timeout: 30000 }).catch(() => {}),
    page.keyboard.press('Enter'),
  ]);

  if (!page.url().includes('cool.ntu.edu.tw') || page.url().includes('login')) {
    warn(`登入後停留在 ${page.url()}，等待跳轉（若有 MFA/驗證碼請在瀏覽器中完成）...`);
    await page.waitForURL('**/cool.ntu.edu.tw/**', { timeout: 60000 }).catch(() => {});
  }
  ok(`已登入: ${page.url()}`);
}

async function getLectureLinks(page, courseUrl) {
  const modulesUrl = normalizeModulesUrl(courseUrl);
  info(`前往課程頁面: ${modulesUrl}`);
  await page.goto(modulesUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await page.waitForSelector('a.ig-title.title.item_link[href*="/modules/items/"]', { timeout: 15000 }).catch(() => {});

  const expandBtns = await page.$$('button.expand_module_link, .collapse_module_link');
  for (const btn of expandBtns) {
    await btn.click({ timeout: 1000 }).catch(() => {});
    await sleep(200);
  }

  return page.evaluate(() => {
    const items = [];
    const seen = new Set();
    document.querySelectorAll('a.ig-title.title.item_link[href*="/modules/items/"]').forEach((a) => {
      const href = a.getAttribute('href');
      const title = (a.getAttribute('title') || a.textContent || '').trim();
      if (!href || !title) return;
      const url = new URL(href, window.location.origin).href;
      if (seen.has(url)) return;
      seen.add(url);
      items.push({ title, url });
    });
    return items;
  });
}

// ─── Video Metadata Extraction ───────────────────────────────────
async function fetchVideoInfo(context, itemUrl) {
  const page = await context.newPage();
  let viewData = null;

  const onResponse = async (res) => {
    const url = res.url();
    if (!/cool-video\.dlc\.ntu\.edu\.tw\/api\/courses\/\d+\/videos\/\d+\/view\b/.test(url)) return;
    if (!res.ok()) return;
    try {
      viewData = await res.json();
    } catch {}
  };

  context.on('response', onResponse);

  try {
    await page.goto(itemUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForSelector('form[action*="cool-video.dlc.ntu.edu.tw"]', { timeout: 10000 }).catch(() => {});

    const hasForm = await page.locator('form[action*="cool-video.dlc.ntu.edu.tw"]').count();
    if (!hasForm) {
      return { status: 'no_lti_form' };
    }

    const [videoPage] = await Promise.all([
      context.waitForEvent('page', { timeout: 15000 }).catch(() => null),
      page.evaluate(() => {
        const form = document.querySelector('form[action*="cool-video.dlc.ntu.edu.tw"]');
        if (!form) return;
        form.setAttribute('target', '_blank');
        form.submit();
      }),
    ]);

    await page.close();

    if (!videoPage) {
      return { status: 'video_page_not_opened' };
    }

    try {
      await videoPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});

      // Wait up to 12s for /view API response
      const deadline = Date.now() + 12000;
      while (!viewData && Date.now() < deadline) {
        await sleep(300);
      }

      // Fallback: call /view API directly if not caught by listener
      if (!viewData) {
        const m = videoPage.url().match(/\/courses\/(\d+)\/videos\/(\d+)/);
        if (m) {
          const apiUrl = `https://cool-video.dlc.ntu.edu.tw/api/courses/${m[1]}/videos/${m[2]}/view`;
          const res = await videoPage.request.get(apiUrl, { timeout: 10000, failOnStatusCode: false });
          if (res.ok()) {
            viewData = await res.json().catch(() => null);
          }
        }
      }
    } finally {
      await videoPage.close().catch(() => {});
    }

    if (!viewData) {
      return { status: 'no_view_data' };
    }

    return {
      status: 'ok',
      altSourceUri: viewData.altSourceUri || null,
      sourceUri: viewData.sourceUri || null,
      length: viewData.length || null,
    };
  } catch (e) {
    await page.close().catch(() => {});
    return { status: 'error', error: e.message };
  } finally {
    context.off('response', onResponse);
  }
}

// ─── Downloaders ─────────────────────────────────────────────────
async function downloadDirectMp4(url, destPath) {
  const tempPath = `${destPath}.part`;
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }

  const totalBytes = Number(res.headers.get('content-length') || 0);
  let downloaded = 0;
  let lastLogAt = Date.now();

  const nodeStream = Readable.fromWeb(res.body);
  nodeStream.on('data', (chunk) => {
    downloaded += chunk.length;
    const now = Date.now();
    if (now - lastLogAt >= 2000) {
      lastLogAt = now;
      if (totalBytes > 0) {
        const pct = ((downloaded / totalBytes) * 100).toFixed(1);
        process.stdout.write(`\r[${ts()}] ⬇  下載進度: ${formatBytes(downloaded)} / ${formatBytes(totalBytes)} (${pct}%)   `);
      } else {
        process.stdout.write(`\r[${ts()}] ⬇  下載進度: ${formatBytes(downloaded)}   `);
      }
    }
  });

  try {
    await pipeline(nodeStream, fs.createWriteStream(tempPath));
    process.stdout.write('\n');
    fs.renameSync(tempPath, destPath);
  } catch (e) {
    process.stdout.write('\n');
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    throw e;
  }
}

function downloadWithFfmpeg(streamUrl, destPath) {
  const tempPath = `${destPath}.part.mp4`;
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', ['-y', '-i', streamUrl, '-c', 'copy', tempPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderrTail = '';
    proc.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-1000);
    });

    proc.on('error', (e) => {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      reject(e);
    });

    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(tempPath)) {
        fs.renameSync(tempPath, destPath);
        resolve();
      } else {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        reject(new Error(`ffmpeg 結束碼 ${code}: ${stderrTail.trim()}`));
      }
    });
  });
}

// ─── Main ─────────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════');
  console.log('  NTU COOL Video Downloader');
  console.log('═══════════════════════════════════════');
  log(`課程: ${CONFIG.courseUrl}`);
  log(`Headless: ${CONFIG.headless}`);

  const videoDir = CONFIG.outputDir || deriveVideoDir(CONFIG.courseUrl);
  ensureDir(videoDir);
  log(`輸出目錄: ${path.resolve(videoDir)}`);

  const browser = await chromium.launch({
    headless: CONFIG.headless,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    extraHTTPHeaders: { 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' },
  });

  const page = await context.newPage();

  try {
    await login(page);
    const items = await getLectureLinks(page, CONFIG.courseUrl);
    await page.close();

    if (items.length === 0) {
      warn('找不到任何課程項目');
      return;
    }

    const { start, end } = parseRange(CONFIG.rangeArg, items.length);
    log(`共找到 ${items.length} 個項目，本次處理範圍: [${start}..${end}]`);

    const results = [];

    for (let i = start - 1; i < end; i++) {
      const item = items[i];
      const baseName = sanitizeName(item.title);
      const destPath = path.join(videoDir, `${baseName}.mp4`);

      log(`\n[${i + 1}/${items.length}] ${item.title}`);

      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        ok(`已存在，跳過: ${destPath} (${formatBytes(fs.statSync(destPath).size)})`);
        results.push({ title: item.title, status: 'skipped', file: destPath });
        continue;
      }

      const videoInfo = await fetchVideoInfo(context, item.url);
      if (videoInfo.status !== 'ok') {
        warn(`略過（${videoInfo.status}${videoInfo.error ? `: ${videoInfo.error}` : ''}）`);
        results.push({ title: item.title, status: videoInfo.status });
        continue;
      }

      try {
        if (videoInfo.altSourceUri) {
          info('使用直連 MP4 (altSourceUri) 下載...');
          await downloadDirectMp4(videoInfo.altSourceUri, destPath);
          ok(`已儲存: ${destPath} (${formatBytes(fs.statSync(destPath).size)})`);
          results.push({ title: item.title, status: 'downloaded_mp4', file: destPath });
        } else if (videoInfo.sourceUri) {
          info('無直連 MP4，改用 ffmpeg 下載串流 (sourceUri)...');
          await downloadWithFfmpeg(videoInfo.sourceUri, destPath);
          ok(`已儲存: ${destPath} (${formatBytes(fs.statSync(destPath).size)})`);
          results.push({ title: item.title, status: 'downloaded_ffmpeg', file: destPath });
        } else {
          warn('API 回應中沒有可用的影片網址');
          results.push({ title: item.title, status: 'no_video_url' });
        }
      } catch (e) {
        err(`下載失敗: ${e.message}`);
        results.push({ title: item.title, status: 'download_failed', error: e.message });
      }

      await sleep(1000);
    }

    const summaryPath = path.join(videoDir, '_video_summary.json');
    fs.writeFileSync(summaryPath, JSON.stringify(results, null, 2), 'utf8');
    ok(`\n完成！摘要已寫入: ${summaryPath}`);
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  err(`執行失敗: ${e.message}`);
  process.exit(1);
});
