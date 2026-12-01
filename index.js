#!/usr/bin/env node
/**
 * NTU COOL VTT Downloader
 * 透過 Playwright 自動登入 NTU COOL，抓取指定課程所有錄影的 VTT 字幕檔
 *
 * 使用方式：
 *   cp .env.example .env    # 填入帳號密碼和課程 URL
 *   node index.js
 */

require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// ─── Config ───────────────────────────────────────────────────────
const CONFIG = {
  username:      process.env.NTU_USERNAME    || '',
  password:      process.env.NTU_PASSWORD    || '',
  courseUrl:     process.env.COURSE_URL      || '',
  outputDir:     process.env.OUTPUT_DIR      || '',
  vttTimeoutSec: parseInt(process.env.VTT_TIMEOUT_SEC || '30', 10),
  headless:      process.env.HEADLESS !== 'false',  // default: headless
};

// Validate
if (!CONFIG.username || !CONFIG.password) {
  console.error('❌ 請在 .env 設定 NTU_USERNAME 和 NTU_PASSWORD');
  process.exit(1);
}
if (!CONFIG.courseUrl) {
  console.error('❌ 請在 .env 設定 COURSE_URL');
  process.exit(1);
}

// ─── Logging ─────────────────────────────────────────────────────
const log  = (msg) => console.log(`[${ts()}] ${msg}`);
const info = (msg) => console.log(`[${ts()}] ℹ  ${msg}`);
const ok   = (msg) => console.log(`[${ts()}] ✓  ${msg}`);
const warn = (msg) => console.warn(`[${ts()}] ⚠  ${msg}`);
const err  = (msg) => console.error(`[${ts()}] ✗  ${msg}`);
const ts   = () => new Date().toLocaleTimeString('zh-TW', { hour12: false });

// ─── Helpers ─────────────────────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function hardTimeout(promise, ms, label) {
  let timeoutId;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve({ timedOut: true }), ms);
  });

  const result = await Promise.race([
    promise.then(value => ({ value })).catch(error => ({ error })),
    timeout,
  ]);
  clearTimeout(timeoutId);

  if (result.timedOut) {
    warn(`${label} 超過 ${Math.round(ms / 1000)} 秒，停止等待`);
    return null;
  }
  if (result.error) throw result.error;
  return result.value;
}

async function gotoFast(page, url, label) {
  info(`${label}: ${url}`);
  const navigation = page.goto(url, { waitUntil: 'commit', timeout: 10000 });

  try {
    await hardTimeout(navigation, 10000, label);
    await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
  } catch (e) {
    warn(`${label} 導頁未完整完成: ${e.message}`);
  }

  await hardTimeout(
    page.evaluate(() => window.stop()).catch(() => {}),
    3000,
    `${label} 停止載入`
  ).catch(() => {});
}

function sanitizeName(name) {
  return name.replace(/[\\/:*?"<>|\n\r\t]/g, '_').trim().replace(/\s+/g, '_').slice(0, 80);
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function maskUsername(username) {
  if (!username) return '';
  const at = username.indexOf('@');
  if (at <= 1) return `${username[0] || ''}***`;
  return `${username.slice(0, 2)}***${username.slice(at)}`;
}

async function fillAndVerify(page, selectors, value, label) {
  const locator = page.locator(selectors.join(', ')).locator('visible=true').first();
  await locator.waitFor({ state: 'visible', timeout: 15000 });

  await locator.fill(value);
  let actual = await locator.inputValue().catch(() => '');

  if (actual !== value) {
    warn(`${label} 欄位填入後讀回不一致，改用 DOM 方式重填`);
    await locator.evaluate((el, v) => {
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;

      if (setter) setter.call(el, v);
      else el.value = v;

      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    actual = await locator.inputValue().catch(() => '');
  }

  if (actual !== value) {
    throw new Error(`${label} 欄位填入失敗：預期長度 ${value.length}，實際長度 ${actual.length}`);
  }

  return locator;
}

function deriveCourseFolder(courseUrl) {
  // Extract course ID from URL e.g. /courses/56682/
  const match = courseUrl.match(/\/courses\/(\d+)/);
  const courseId = match ? match[1] : 'course';
  return `course_${courseId}`;
}

function extractCourseId(url) {
  return url?.match(/\/courses\/(\d+)/)?.[1] || null;
}

function extractCourseVideoId(url) {
  return url?.match(/\/courses\/\d+\/videos\/(\d+)/)?.[1] || null;
}

function resolveUrl(url, base) {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

function decodeDataSubtitle(url) {
  if (!url || !url.toLowerCase().startsWith('data:text/vtt')) return null;

  const comma = url.indexOf(',');
  if (comma === -1) return null;

  const meta = url.slice(0, comma).toLowerCase();
  const payload = url.slice(comma + 1);

  try {
    if (meta.includes(';base64')) {
      return Buffer.from(payload, 'base64').toString('utf8');
    }
    return decodeURIComponent(payload);
  } catch {
    return payload;
  }
}

function normalizeSubtitleContent(text, sourceUrl = '') {
  if (!text || typeof text !== 'string') return text;

  const decodedData = decodeDataSubtitle(text);
  if (decodedData) return normalizeSubtitleContent(decodedData, sourceUrl || 'data:text/vtt');

  const trimmed = text.trimStart();
  if (trimmed.startsWith('WEBVTT')) return text;
  if (!isVTTContent(text)) return text;

  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const converted = [];
  for (const line of lines) {
    const trimmedLine = line.trim();
    if (/^\d+$/.test(trimmedLine)) continue;
    converted.push(line.replace(
      /(\d{2}:\d{2}:\d{2}),(\d{3})\s+-->\s+(\d{2}:\d{2}:\d{2}),(\d{3})/g,
      '$1.$2 --> $3.$4'
    ));
  }

  const suffix = sourceUrl ? `\nNOTE source: ${sourceUrl}\n\n` : '\n\n';
  return `WEBVTT${suffix}${converted.join('\n').trimStart()}`;
}

function countChineseChars(text) {
  return (text.match(/[\u4e00-\u9fff]/g) || []).length;
}

function countLatinChars(text) {
  return (text.match(/[A-Za-z]/g) || []).length;
}

function isChineseSubtitleContent(text) {
  if (!isVTTContent(text)) return false;
  const chinese = countChineseChars(text);
  const latin = countLatinChars(text);

  // COOL subtitle pairs are very clear: English tracks usually have 0 CJK chars,
  // while Chinese tracks can still contain English terms like ETF, DeFi, Web3.
  return chinese >= 80 && chinese >= latin * 0.12;
}

function subtitleFingerprint(content) {
  return content
    .replace(/^NOTE source:.*$/gm, '')
    .replace(/\s+/g, ' ')
    .slice(0, 20000);
}

function filterChineseSubtitles(vtts) {
  const chinese = vtts.filter(v => isChineseSubtitleContent(v.content));
  const seen = new Set();

  return chinese.filter((v) => {
    const key = subtitleFingerprint(v.content);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeModulesUrl(courseUrl) {
  if (/\/courses\/\d+\/modules\b/.test(courseUrl)) return courseUrl;
  const match = courseUrl.match(/^(https:\/\/cool\.ntu\.edu\.tw\/courses\/\d+)(?:\/)?(?:[?#].*)?$/);
  return match ? `${match[1]}/modules` : courseUrl;
}

async function collectModuleItemLinks(page) {
  return page.evaluate(() => {
    const items = [];
    const seen = new Set();
    const selector = 'a.ig-title.title.item_link[href*="/modules/items/"]';

    document.querySelectorAll(selector).forEach((a) => {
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

async function findLTIFormInfo(page) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const formInfo = await page.evaluate(() => {
      const form = document.querySelector('form[action*="cool-video.dlc.ntu.edu.tw"]');
      if (!form) return null;
      const action = form.getAttribute('action');
      const videoId = action?.match(/\/videos\/(\d+)/)?.[1] || null;
      return { action, videoId };
    }).catch(() => null);

    if (formInfo) return formInfo;
    await sleep(500);
  }

  return null;
}

function saveVTT(outputDir, filename, content) {
  ensureDir(outputDir);
  const filepath = path.join(outputDir, filename);
  fs.writeFileSync(filepath, content, 'utf8');
  ok(`已儲存: ${filepath} (${Math.round(content.length / 1024)}KB)`);
  return filepath;
}

// ─── Login ───────────────────────────────────────────────────────
async function login(page) {
  info('前往登入頁...');
  await page.goto('https://cool.ntu.edu.tw/login/saml', {
    waitUntil: 'networkidle', timeout: 30000
  });

  // May redirect to SSO — handle both direct login and SSO redirect
  const currentUrl = page.url();
  info(`登入頁 URL: ${currentUrl}`);

  // NTU uses Shibboleth / SAML SSO
  // Fill in username/password wherever the form is
  await page.waitForSelector([
    '#username',
    'input[name="username"]',
    'input[name="j_username"]',
    'input[name="UserName"]',
    'input[autocomplete="username"]',
    'input[type="email"]',
    'input[type="text"]',
  ].join(', '), {
    timeout: 15000
  });

  // Try common field names
  const userFields = [
    '#username',
    'input[name="username"]',
    'input[name="j_username"]',
    'input[name="UserName"]',
    'input[autocomplete="username"]',
    'input[type="email"]',
    'input[type="text"]',
  ];
  const passFields = [
    '#password',
    'input[name="password"]',
    'input[name="j_password"]',
    'input[name="Password"]',
    'input[autocomplete="current-password"]',
    'input[type="password"]',
  ];

  info(`填入帳號: ${maskUsername(CONFIG.username)}`);
  await fillAndVerify(page, userFields, CONFIG.username, '帳號');
  await fillAndVerify(page, passFields, CONFIG.password, '密碼');

  info('提交登入...');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle', timeout: 30000 }).catch(() => {}),
    page.keyboard.press('Enter'),
  ]);

  // Check if login succeeded
  const finalUrl = page.url();
  if (finalUrl.includes('cool.ntu.edu.tw') && !finalUrl.includes('login')) {
    ok(`登入成功 → ${finalUrl}`);
  } else {
    // Some SSO flows have extra steps
    warn(`登入後 URL: ${finalUrl}，嘗試繼續...`);
    await page.waitForURL('**/cool.ntu.edu.tw/**', { timeout: 20000 }).catch(() => {});
  }
}

// ─── Get all lecture links from modules page ──────────────────────
async function getLectureLinks(page, courseUrl) {
  const modulesUrl = normalizeModulesUrl(courseUrl);
  await gotoFast(page, modulesUrl, '前往課程頁');

  let links = [];
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    links = await collectModuleItemLinks(page).catch(() => []);
    if (links.length > 0) break;
    await sleep(500);
  }

  // Expand all modules (click "展開" buttons if any)
  const expandBtns = await page.$$('button.expand_module_link, .collapse_module_link');
  for (const btn of expandBtns) {
    await btn.click({ timeout: 1000 }).catch(() => {});
    await sleep(300);
  }

  const expandedLinks = await collectModuleItemLinks(page).catch(() => []);
  if (expandedLinks.length > links.length) links = expandedLinks;

  ok(`找到 ${links.length} 個課程項目 URL`);
  if (links.length === 0) {
    warn(`目前 URL: ${page.url()}`);
  }

  links.forEach((item, index) => {
    info(`  [${index + 1}] ${item.title} → ${item.url}`);
  });

  return links;
}

async function clickVideoPlay(page, timeoutMs = 12000) {
  info(`  點擊播放以觸發字幕請求...`);

  const playSelectors = [
    '.vjs-big-play-button',
    '.vjs-play-control',
    'button[aria-label*="播放"]',
    'button[aria-label*="Play" i]',
    '[role="button"][aria-label*="播放"]',
    '[role="button"][aria-label*="Play" i]',
    '[title*="播放"]',
    '[title*="Play" i]',
    '[class*="play" i]',
    '[id*="play" i]',
  ];

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of playSelectors) {
      const locator = page.locator(sel).locator('visible=true').first();
      if (await locator.count().catch(() => 0)) {
        try {
          await locator.click({ timeout: 2500 });
          ok(`  已點擊播放按鈕: ${sel}`);
          return true;
        } catch {}
      }
    }

    const videoBox = await page.locator('video').first().boundingBox().catch(() => null);
    if (videoBox) {
      try {
        await page.mouse.click(videoBox.x + videoBox.width / 2, videoBox.y + videoBox.height / 2);
        ok(`  已點擊影片中央`);
        return true;
      } catch {}
    }

    try {
      const clicked = await page.evaluate(() => {
        const candidates = [
          '.vjs-big-play-button',
          '.vjs-play-control',
          '[aria-label*="播放"]',
          '[aria-label*="Play" i]',
          '[title*="播放"]',
          '[title*="Play" i]',
          '[class*="play" i]',
          '[id*="play" i]',
          'video',
        ];

        for (const sel of candidates) {
          const el = document.querySelector(sel);
          if (!el) continue;
          el.click();
          return sel;
        }
        return null;
      });

      if (clicked) {
        ok(`  已用 DOM click 觸發播放: ${clicked}`);
        return true;
      }
    } catch {}

    await sleep(500);
  }

  warn(`  找不到可點擊的播放控制`);
  return false;
}

function subtitleDisplayName(url) {
  if (!url) return 'subtitle';
  if (url.toLowerCase().startsWith('data:text/vtt')) return 'data:text/vtt';
  return path.basename(url.split('?')[0]) || 'subtitle';
}

async function collectSubtitleResponse(response, capturedUrls, collectedVTTs, label) {
  const url = response.url();
  if (!isVTTUrl(url)) return;
  if (capturedUrls.has(url)) return;

  try {
    const text = await response.text();
    if (!isVTTContent(text)) return;
    capturedUrls.add(url);
    collectedVTTs.push({ url, content: normalizeSubtitleContent(text, url) });
    ok(`  攔截到字幕${label ? ` (${label})` : ''}: ${subtitleDisplayName(url)} (${Math.round(text.length/1024)}KB)`);
  } catch {}
}

// ─── Process a single lecture item ───────────────────────────────
async function processLecture(browser, item, outputDir, capturedUrls) {
  info(`\n處理: "${item.title}"`);
  info(`URL: ${item.url}`);

  const collectedVTTs = [];

  // ── Open Canvas item page ───────────────────────────────────────
  const page = await browser.newPage();

  // Intercept all network responses to catch VTT
  page.on('response', async (response) => {
    await collectSubtitleResponse(response, capturedUrls, collectedVTTs);
  });

  try {
    await gotoFast(page, item.url, '  開啟課程項目');

    // ── Find and submit LTI form ──────────────────────────────────
    const formInfo = await findLTIFormInfo(page);

    if (!formInfo) {
      warn(`  找不到 LTI form，跳過`);
      await page.close();
      return collectedVTTs;
    }

    info(`  LTI form → video ID: ${formInfo.videoId}`);

    // ── Try direct API first ──────────────────────────────────────
    const apiVTTs = await tryDirectAPI(page, formInfo, item.url);
    if (apiVTTs.length > 0) {
      for (const v of apiVTTs) {
        if (!capturedUrls.has(v.url)) {
          capturedUrls.add(v.url);
          collectedVTTs.push(v);
          ok(`  API 取得 VTT: ${path.basename(v.url.split('?')[0])}`);
        }
      }
    }

    if (collectedVTTs.length > 0) {
      const chineseVTTs = filterChineseSubtitles(collectedVTTs);
      if (chineseVTTs.length > 0) {
        await page.close();
        return chineseVTTs;
      }
      warn(`  API 目前只取得英文字幕，繼續開影片頁找中文字幕`);
    }

    // ── Open video page in new tab via form submit ────────────────
    info(`  API 未命中，點擊 submit 開啟影片頁...`);

    const [videoPage] = await Promise.all([
      // Wait for new page opened by form submit (target="_blank")
      browser.waitForEvent('page', { timeout: 15000 }).catch(() => null),
      page.evaluate(() => {
        const form = document.querySelector('form[action*="cool-video.dlc.ntu.edu.tw"]');
        if (!form) return;
        form.setAttribute('target', '_blank');
        form.submit();
      })
    ]);

    await page.close(); // done with canvas page

    if (!videoPage) {
      warn(`  影片頁未開啟`);
      return collectedVTTs;
    }

    // ── Listen on video page for VTT responses ────────────────────
    videoPage.on('response', async (response) => {
      await collectSubtitleResponse(response, capturedUrls, collectedVTTs, '影片頁');
    });

    info(`  等待影片頁可操作...`);
    await videoPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await videoPage.bringToFront().catch(() => {});

    const videoApiVTTs = await tryDirectAPI(videoPage, formInfo, item.url, videoPage.url());
    if (videoApiVTTs.length > 0) {
      for (const v of videoApiVTTs) {
        if (!capturedUrls.has(v.url)) {
          capturedUrls.add(v.url);
          collectedVTTs.push(v);
          ok(`  影片 API 取得字幕: ${subtitleDisplayName(v.url)}`);
        }
      }
    }

    if (collectedVTTs.length > 0) {
      const chineseVTTs = filterChineseSubtitles(collectedVTTs);
      if (chineseVTTs.length > 0) {
        await videoPage.close();
        return chineseVTTs;
      }
      warn(`  影片 API 目前只取得英文字幕，繼續等待其他字幕來源`);
    }

    await clickVideoPlay(videoPage);
    await sleep(2000);

    // ── Scan DOM for <track> elements ─────────────────────────────
    const trackUrls = await videoPage.evaluate(() => {
      const urls = new Set();
      document.querySelectorAll('track[src]').forEach(t => { if (t.src) urls.add(t.src); });
      // Also scan HTML source for subtitle URL patterns
      const html = document.documentElement.innerHTML;
      const re = /["'`](https?:\/\/[^"'`\s]*\.(?:vtt|srt)[^"'`\s]*?)["'`]/gi;
      const dataRe = /["'`](data:text\/vtt[^"'`]*?)["'`]/gi;
      let m;
      while ((m = re.exec(html)) !== null) urls.add(m[1]);
      while ((m = dataRe.exec(html)) !== null) urls.add(m[1]);
      return [...urls];
    });

    for (const tUrl of trackUrls) {
      if (capturedUrls.has(tUrl)) continue;
      try {
        let text = decodeDataSubtitle(tUrl);
        if (!text) {
          const res = await videoPage.request.get(tUrl, { timeout: 8000, failOnStatusCode: false });
          if (!res.ok()) continue;
          text = await res.text();
        }
        if (isVTTContent(text)) {
          capturedUrls.add(tUrl);
          collectedVTTs.push({ url: tUrl, content: normalizeSubtitleContent(text, tUrl) });
          ok(`  DOM track: ${subtitleDisplayName(tUrl)}`);
        }
      } catch {}
    }

    // ── Click play again if the first click did not trigger VTT ────
    if (collectedVTTs.length === 0) {
      await clickVideoPlay(videoPage);
    }

    // ── Wait for VTT responses ─────────────────────────────────────
    info(`  等待 VTT 請求 (${CONFIG.vttTimeoutSec}s)...`);
    const deadline = Date.now() + CONFIG.vttTimeoutSec * 1000;
    while (Date.now() < deadline) {
      if (collectedVTTs.length > 0) break;
      await sleep(1000);
    }

    await videoPage.close();

  } catch (e) {
    err(`  處理失敗: ${e.message}`);
    await page.close().catch(() => {});
  }

  return filterChineseSubtitles(collectedVTTs);
}

// ─── Direct API probe (no browser rendering) ──────────────────────
async function tryDirectAPI(page, formInfo, itemUrl = '', videoPageUrl = '') {
  const { videoId, action } = formInfo;
  if (!videoId || !action) return [];

  const base = new URL(action).origin;
  const courseId = extractCourseId(itemUrl)
    || extractCourseId(videoPageUrl)
    || extractCourseId(action)
    || extractCourseId(CONFIG.courseUrl);
  const courseVideoId = extractCourseVideoId(videoPageUrl)
    || extractCourseVideoId(action)
    || extractCourseVideoId(itemUrl);
  const vtts = [];
  const seen = new Set();

  const endpoints = new Set([
    `${base}/api/v1/videos/${videoId}/captions`,
    `${base}/api/v1/videos/${videoId}/subtitles`,
    `${base}/videos/${videoId}/captions.json`,
    `${base}/api/videos/${videoId}/tracks`,
  ]);

  if (courseId) {
    endpoints.add(`${base}/api/courses/${courseId}/video-sources/${videoId}/subtitles/view`);
    endpoints.add(`${base}/api/courses/${courseId}/video-sources/${videoId}/subtitles`);
    endpoints.add(`${base}/api/courses/${courseId}/videos/${videoId}/subtitles/view`);
    endpoints.add(`${base}/api/courses/${courseId}/videos/${videoId}/view`);

    if (courseVideoId && courseVideoId !== videoId) {
      endpoints.add(`${base}/api/courses/${courseId}/videos/${courseVideoId}/subtitles/view`);
      endpoints.add(`${base}/api/courses/${courseId}/videos/${courseVideoId}/view`);
      endpoints.add(`${base}/api/courses/${courseId}/videos/${courseVideoId}/summary`);
    }
  }

  for (const url of endpoints) {
    await collectSubtitlesFromUrl(page, url, base, vtts, seen);
  }

  return vtts;
}

async function collectSubtitlesFromUrl(page, url, base, vtts, seen) {
  const dataText = decodeDataSubtitle(url);
  if (dataText) {
    const key = `data:${dataText.length}:${dataText.slice(0, 40)}`;
    if (!seen.has(key) && isVTTContent(dataText)) {
      seen.add(key);
      vtts.push({ url: 'data:text/vtt', content: normalizeSubtitleContent(dataText, 'data:text/vtt') });
    }
    return;
  }

  if (isVTTContent(url) && !/^https?:\/\//i.test(url)) {
    const key = `inline:${url.length}:${url.slice(0, 40)}`;
    if (!seen.has(key)) {
      seen.add(key);
      vtts.push({ url: 'inline:subtitle', content: normalizeSubtitleContent(url, 'inline:subtitle') });
    }
    return;
  }

  const full = resolveUrl(url, base);
  if (!full || seen.has(full)) return;
  seen.add(full);

  try {
    const res = await page.request.get(full, {
      headers: { Accept: 'application/json, text/plain, */*' },
      timeout: 8000,
      failOnStatusCode: false,
    });
    if (!res.ok()) return;

    const text = await res.text();
    if (isVTTContent(text)) {
      vtts.push({ url: full, content: normalizeSubtitleContent(text, full) });
      return;
    }

    try {
      const json = JSON.parse(text);
      const resources = extractSubtitleResourcesFromJSON(json, base);
      for (const resource of resources) {
        if (resource.type === 'content') {
          await collectSubtitlesFromUrl(page, resource.content, base, vtts, seen);
        } else {
          await collectSubtitlesFromUrl(page, resource.url, base, vtts, seen);
        }
      }
    } catch {}
  } catch {}
}

function extractSubtitleResourcesFromJSON(obj, base, resources = []) {
  if (typeof obj === 'string') {
    const value = obj.trim();
    if (!value) return resources;

    if (value.toLowerCase().startsWith('data:text/vtt') || isVTTContent(value)) {
      resources.push({ type: 'content', content: value });
    } else if (isSubtitleResourceUrl(value)) {
      resources.push({ type: 'url', url: resolveUrl(value, base) });
    }
    return resources;
  }

  if (!obj || typeof obj !== 'object') return resources;
  if (Array.isArray(obj)) {
    obj.forEach(item => extractSubtitleResourcesFromJSON(item, base, resources));
    return resources;
  }

  for (const value of Object.values(obj)) {
    extractSubtitleResourcesFromJSON(value, base, resources);
  }
  return resources;
}

function isSubtitleResourceUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const u = url.trim().toLowerCase();
  const looksLikeUrl = u.startsWith('http://')
    || u.startsWith('https://')
    || u.startsWith('/')
    || u.startsWith('./')
    || u.startsWith('../');
  return looksLikeUrl && isVTTUrl(u);
}

function isVTTUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const u = url.toLowerCase();
  return u.startsWith('data:text/vtt')
    || u.includes('.vtt')
    || u.includes('.srt')
    || u.includes('/subtitles/')
    || u.includes('subtitle')
    || (u.includes('caption') && (u.includes('format=vtt') || u.includes('.json') || u.includes('/api/')));
}

function isVTTContent(text) {
  if (!text || typeof text !== 'string') return false;
  const t = text.trim();
  return t.startsWith('WEBVTT') || (t.includes('-->') && t.length > 30);
}

// ─── Main ─────────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════');
  console.log('  NTU COOL VTT Downloader (Playwright)');
  console.log('═══════════════════════════════════════');
  log(`課程: ${CONFIG.courseUrl}`);
  log(`Headless: ${CONFIG.headless}`);
  log(`VTT 等待: ${CONFIG.vttTimeoutSec}s`);

  // Derive output directory name from course URL
  const courseFolder = CONFIG.outputDir || deriveCourseFolder(CONFIG.courseUrl);
  ensureDir(courseFolder);
  log(`輸出目錄: ${path.resolve(courseFolder)}`);

  const browser = await chromium.launch({
    headless: CONFIG.headless,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    // Accept all languages
    extraHTTPHeaders: { 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' }
  });

  const page = await context.newPage();

  try {
    // ── Login ─────────────────────────────────────────────────────
    await login(page);

    // ── Get lecture list ──────────────────────────────────────────
    const coursePage = await context.newPage();
    await page.close();
    const lectures = await getLectureLinks(coursePage, CONFIG.courseUrl);
    await coursePage.close();

    if (lectures.length === 0) {
      warn('沒有找到任何錄影連結');
      await browser.close();
      return;
    }

    log(`\n共 ${lectures.length} 個項目，開始逐一處理...\n`);

    const capturedUrls = new Set(); // avoid duplicate downloads
    const results = [];

    for (let i = 0; i < lectures.length; i++) {
      const item = lectures[i];
      log(`\n[${i+1}/${lectures.length}] ${item.title}`);

      const vtts = await processLecture(context, item, courseFolder, capturedUrls);

      if (vtts.length > 0) {
        // Save each transcript
        const savedPaths = [];
        vtts.forEach((vtt, idx) => {
          const ext = '.txt';
          const baseName = sanitizeName(item.title);
          const filename = vtts.length > 1
            ? `${baseName}_${idx+1}${ext}`
            : `${baseName}${ext}`;
          const saved = saveVTT(courseFolder, filename, vtt.content);
          savedPaths.push(saved);
        });
        results.push({ title: item.title, vtts: savedPaths });
      } else {
        warn(`  無 VTT: ${item.title}`);
        results.push({ title: item.title, vtts: [] });
      }

      // Brief pause between items
      await sleep(1500);
    }

    // ── Summary ───────────────────────────────────────────────────
    console.log('\n═══════════════════════════════════════');
    console.log('  完成');
    console.log('═══════════════════════════════════════');
    const success = results.filter(r => r.vtts.length > 0);
    const failed  = results.filter(r => r.vtts.length === 0);
    ok(`成功抓取: ${success.length}/${results.length}`);
    ok(`輸出路徑: ${path.resolve(courseFolder)}/`);
    if (failed.length > 0) {
      warn(`未抓到 VTT (${failed.length}):`);
      failed.forEach(r => warn(`  - ${r.title}`));
    }

    // Write summary JSON
    const summaryPath = path.join(courseFolder, '_summary.json');
    fs.writeFileSync(summaryPath, JSON.stringify(results, null, 2), 'utf8');
    ok(`摘要: ${summaryPath}`);

  } catch (e) {
    err(`執行失敗: ${e.message}`);
    console.error(e);
  } finally {
    await browser.close();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
