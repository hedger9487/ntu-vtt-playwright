#!/usr/bin/env node
/**
 * NTU COOL Video Probe
 * 針對單一課程項目，偵測播放時實際載入的影片串流或檔案來源（.m3u8 / .mp4 / API JSON / <video> DOM）
 *
 * 使用方式：
 *   node probe-video.js [項目編號，預設 1]
 */

require('dotenv').config();
const { chromium } = require('playwright');

const CONFIG = {
  username:  process.env.NTU_USERNAME || '',
  password:  process.env.NTU_PASSWORD || '',
  courseUrl: process.env.COURSE_URL   || '',
  headless:  process.env.HEADLESS !== 'false',
  itemIndex: Math.max(1, parseInt(process.argv[2] || '1', 10)),
};

if (!CONFIG.username || !CONFIG.password || !CONFIG.courseUrl) {
  console.error('❌ 請先在 .env 設定 NTU_USERNAME、NTU_PASSWORD 與 COURSE_URL');
  process.exit(1);
}

const ts   = () => new Date().toLocaleTimeString('zh-TW', { hour12: false });
const log  = (msg) => console.log(`[${ts()}] ${msg}`);
const info = (msg) => console.log(`[${ts()}] ℹ  ${msg}`);
const ok   = (msg) => console.log(`[${ts()}] ✓  ${msg}`);
const warn = (msg) => console.warn(`[${ts()}] ⚠  ${msg}`);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function normalizeModulesUrl(courseUrl) {
  if (/\/courses\/\d+\/modules\b/.test(courseUrl)) return courseUrl;
  const match = courseUrl.match(/^(https:\/\/cool\.ntu\.edu\.tw\/courses\/\d+)(?:\/)?(?:[?#].*)?$/);
  return match ? `${match[1]}/modules` : courseUrl;
}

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

async function collectModuleItems(page) {
  const modulesUrl = normalizeModulesUrl(CONFIG.courseUrl);
  info(`前往課程頁面: ${modulesUrl}`);
  await page.goto(modulesUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('a.ig-title.title.item_link[href*="/modules/items/"]', { timeout: 10000 }).catch(() => {});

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

function isInterestingVideoResponse(url, contentType) {
  const u = url.toLowerCase();
  const ct = (contentType || '').toLowerCase();
  if (ct.startsWith('video/') || ct.includes('mpegurl') || ct.includes('dash+xml')) return true;
  if (/\.(m3u8|mpd|mp4|m4s|ts)(\?|$)/i.test(u)) return true;
  if (u.includes('cool-video.dlc.ntu.edu.tw/api/') && ct.includes('json')) return true;
  if (u.includes('files-1.dlc.ntu.edu.tw') && !u.includes('.vtt') && !u.includes('.srt')) return true;
  return false;
}

function extractMediaHintsFromJson(obj, prefix = '', results = []) {
  if (typeof obj === 'string') {
    const v = obj.trim();
    if (/^https?:\/\//i.test(v) || /\.(m3u8|mp4|mpd)(\?|$)/i.test(v)) {
      results.push({ path: prefix, value: v });
    }
    return results;
  }
  if (!obj || typeof obj !== 'object') return results;
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => extractMediaHintsFromJson(item, `${prefix}[${i}]`, results));
    return results;
  }
  for (const [k, v] of Object.entries(obj)) {
    extractMediaHintsFromJson(v, prefix ? `${prefix}.${k}` : k, results);
  }
  return results;
}

async function clickPlay(page) {
  const selectors = [
    '.vjs-big-play-button',
    '.vjs-play-control',
    'button[aria-label*="播放"]',
    'button[aria-label*="Play" i]',
    'video',
  ];
  for (const sel of selectors) {
    const loc = page.locator(sel).locator('visible=true').first();
    if (await loc.count().catch(() => 0)) {
      try {
        await loc.click({ timeout: 2500 });
        ok(`已點擊播放: ${sel}`);
        return true;
      } catch {}
    }
  }
  return false;
}

async function main() {
  const browser = await chromium.launch({ headless: CONFIG.headless });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    extraHTTPHeaders: { 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' },
  });
  const page = await context.newPage();

  try {
    await login(page);
    const items = await collectModuleItems(page);
    if (items.length === 0) {
      warn('找不到任何課程項目');
      return;
    }

    const idx = Math.min(CONFIG.itemIndex - 1, items.length - 1);
    const target = items[idx];
    log(`\n偵測項目 [${idx + 1}/${items.length}]: ${target.title}`);
    log(`URL: ${target.url}`);

    await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('form[action*="cool-video.dlc.ntu.edu.tw"]', { timeout: 10000 }).catch(() => {});

    const hasForm = await page.locator('form[action*="cool-video.dlc.ntu.edu.tw"]').count();
    if (!hasForm) {
      warn('此項目沒有 cool-video LTI form，請指定其他項目編號（例如: node probe-video.js 2）');
      return;
    }

    const captured = [];
    const seen = new Set();

    context.on('response', async (res) => {
      const url = res.url();
      const ct = res.headers()['content-type'] || '';
      const u = url.toLowerCase();
      const isAsset = /\.(js|css|png|jpg|jpeg|gif|svg|woff2?|ico)(\?|$)/i.test(u);
      const isDlc = u.includes('dlc.ntu.edu.tw');
      if (!isInterestingVideoResponse(url, ct) && !(isDlc && !isAsset)) return;
      if (seen.has(url)) return;
      seen.add(url);

      const entry = { status: res.status(), contentType: ct, url };
      if (ct.includes('json')) {
        try {
          const json = await res.json();
          entry.jsonHints = extractMediaHintsFromJson(json);
          entry.jsonKeys = Object.keys(json || {});
        } catch {}
      }
      captured.push(entry);
    });

    const [videoPage] = await Promise.all([
      context.waitForEvent('page', { timeout: 15000 }).catch(() => null),
      page.evaluate(() => {
        const form = document.querySelector('form[action*="cool-video.dlc.ntu.edu.tw"]');
        form.setAttribute('target', '_blank');
        form.submit();
      }),
    ]);

    if (!videoPage) {
      warn('影片分頁未開啟');
      return;
    }

    await videoPage.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await sleep(3000);

    // Try clicking play on main page or any iframe
    let played = await clickPlay(videoPage);
    if (!played) {
      for (const frame of videoPage.frames()) {
        if (frame === videoPage.mainFrame()) continue;
        const clicked = await frame.evaluate(() => {
          const el = document.querySelector('.vjs-big-play-button, button[aria-label*="Play" i], button[aria-label*="播放"], video');
          if (el) { el.click(); return true; }
          return false;
        }).catch(() => false);
        if (clicked) {
          ok(`已在 iframe 點擊播放: ${frame.url()}`);
          played = true;
          break;
        }
      }
    }
    if (!played) warn('找不到可點擊的播放按鈕');

    info('等待影片串流請求 (10 秒)...');
    await sleep(10000);

    const frameUrls = videoPage.frames().map(f => f.url());
    const domVideos = [];
    for (const frame of videoPage.frames()) {
      const vids = await frame.evaluate(() => {
        return [...document.querySelectorAll('video')].map((v) => ({
          src: v.src || null,
          currentSrc: v.currentSrc || null,
          sources: [...v.querySelectorAll('source')].map(s => ({ src: s.src, type: s.type })),
        }));
      }).catch(() => []);
      if (vids.length > 0) {
        domVideos.push({ frameUrl: frame.url(), videos: vids });
      }
    }

    const pageTextSnippet = await videoPage.evaluate(() => (document.body?.innerText || '').trim().slice(0, 400)).catch(() => '');

    console.log('\n══════════════ 偵測結果 ══════════════');
    console.log('影片頁 URL:', videoPage.url());
    console.log('頁面文字摘要:', JSON.stringify(pageTextSnippet));
    console.log('\n[Frames]');
    console.log(JSON.stringify(frameUrls, null, 2));
    console.log('\n[DOM <video> 元素]');
    console.log(JSON.stringify(domVideos, null, 2));

    console.log('\n[攔截到的關鍵 Response]');
    for (const item of captured) {
      console.log(`- (${item.status}) [${item.contentType}] ${item.url}`);
      if (item.jsonKeys) console.log('  JSON keys:', item.jsonKeys.join(', '));
      if (item.jsonHints && item.jsonHints.length > 0) {
        console.log('  JSON 內含 URL:', JSON.stringify(item.jsonHints, null, 2));
      }
    }
    console.log('══════════════════════════════════════\n');

    await videoPage.close();
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error('❌ 執行失敗:', e);
  process.exit(1);
});
