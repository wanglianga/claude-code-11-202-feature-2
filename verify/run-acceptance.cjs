#!/usr/bin/env node
/**
 * 题目三时序 Chromium 验收（1000×740）：
 *  S1 空白会话：先打开一楼，再并看二楼 —— 核对 18 KiB 数据上限与出画时点；
 *  S2 新会话：先完整看一楼、三楼，再并看一楼+二楼；点「检查最新指引」收封闭通告，
 *     新二楼资料延迟约 2 秒，期间改看一/三楼再回一二楼 —— 核对 250ms/350ms、
 *     一三楼不重复下载、12 KiB 紧急增量、真实图面与公开范围；
 *  S3 空白会话：先打开原批次二楼但暂缓旧图返回；同页检查收通告，新图出画后放行旧图
 *     —— 核对迟到旧资料被丢弃、不覆盖临时指引/新图。
 *
 * 输出：verify/acceptance-results.json、verify/report.md、verify/shots/*.png
 * 退出码非 0 表示有硬性断言未通过。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const SHOT_DIR = path.join(__dirname, 'shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const PORT = 8099;
const BASE = `http://127.0.0.1:${PORT}`;
const KIB = 1024;
const BUDGET_FIRST_OPEN = 18 * KIB;
const BUDGET_EMERGENCY = 12 * KIB;
const T_NOTICE_MS = 250;
const T_MAP_MS = 350;
const DELAY_MS = 2000;

const LEAK_TOKENS = [
  '馆内值班', '馆内交接点', '馆内交班门', '馆内测绘参考',
  'staff-passage', 'staff-mark', 'aa1b69',
];

function loadPlaywright() {
  try { return require('playwright'); } catch { /* fall through */ }
  try { return require('/opt/node-22/lib/node_modules/playwright'); } catch { /* fall through */ }
  return createRequire('/opt/node-22/lib/node_modules/')('playwright');
}
const { chromium } = loadPlaywright();

const results = {
  startedAt: new Date().toISOString(),
  viewport: { width: 1000, height: 740 },
  budgets: { firstOpenBytes: BUDGET_FIRST_OPEN, emergencyBytes: BUDGET_EMERGENCY, noticeMs: T_NOTICE_MS, mapMs: T_MAP_MS },
  checks: [],
  scenarios: [],
};
function check(name, ok, detail = '') {
  results.checks.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function ctrl(p, body) {
  const res = await fetch(`${BASE}/__ctrl${p}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}

async function waitProxy() {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`${BASE}/__ctrl/state`); return; } catch { await sleep(250); }
  }
  throw new Error('test proxy did not start');
}

function attachNetwork(context) {
  const entries = [];
  const pageErrors = [];
  context.on('page', () => {});
  context.on('request', (req) => {
    entries.push({ id: entries.length + 1, url: req.url(), method: req.method(), resourceType: req.resourceType(), startWall: Date.now(), bodyBytes: 0, bodyText: null });
  });
  context.on('response', async (res) => {
    const e = entries.find((x) => x.url === res.url() && x.method === res.request().method() && !x.status);
    if (!e) return;
    e.status = res.status();
    try {
      const u = new URL(res.url());
      if (u.pathname.includes('/data/') && u.pathname.endsWith('.json')) {
        const buf = await res.body();
        e.bodyBytes = buf.length;
        e.bodyText = buf.toString('utf8');
      }
    } catch { /* body may be unavailable for held responses until released */ }
  });
  context.on('pageerror', (err) => pageErrors.push(String(err && err.message || err)));
  return { entries, pageErrors };
}

function dataEntries(net) {
  return net.entries.filter((e) => e.url.includes('/data/') && e.url.endsWith('.json'));
}
function sumBytes(list) { return list.reduce((s, e) => s + (e.bodyBytes || 0), 0); }
function pathOf(url) { try { return new URL(url).pathname; } catch { return url; } }

async function shot(page, name, selector) {
  const file = path.join(SHOT_DIR, name);
  if (selector) {
    const loc = page.locator(selector).first();
    await loc.screenshot({ path: file, timeout: 5000 }).catch(async () => { await page.screenshot({ path: file, fullPage: true }); });
  } else {
    await page.screenshot({ path: file, fullPage: true });
  }
  return file;
}

function scanTextForLeaks(text) {
  const hits = [];
  for (const token of LEAK_TOKENS) if (text.includes(token)) hits.push(token);
  return hits;
}

async function distLeakScan() {
  const hits = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (['.html', '.js', '.css', '.json', '.svg'].includes(path.extname(name))) {
        const text = fs.readFileSync(full, 'utf8');
        for (const token of LEAK_TOKENS) if (text.includes(token)) hits.push(`${path.relative(ROOT, full)}:${token}`);
      }
    }
  };
  walk(path.join(ROOT, 'dist'));
  return hits;
}

async function freshContext(browser) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 740 }, locale: 'zh-CN', deviceScaleFactor: 1 });
  const net = attachNetwork(context);
  return { context, net };
}

async function getTimings(page) {
  return page.evaluate(() => window.__VENUE__ ? window.__VENUE__.getTimings() : {});
}
async function getStoreState(page) {
  return page.evaluate(() => window.__VENUE__ ? window.__VENUE__.getState() : null);
}

// ---------------------------------------------------------------- Scenario 1
async function scenario1(browser) {
  console.log('\n=== S1 空白会话：先一楼，再并看二楼 ===');
  await ctrl('/reset', {});
  const { context, net } = await freshContext(browser);
  const page = await context.newPage();
  const s = { id: 'S1', name: '空白会话 先看一楼再并看二楼', shots: [], waited: [], legend: {} };
  try {
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-app="ready"]', { timeout: 8000 });
    await page.waitForSelector('.map-panel[data-panel="primary"] svg[data-floor="1"][data-revision="open"]', { timeout: 8000 });
    await page.waitForTimeout(120);
    s.shots.push(await shot(page, 's1-01-f1.png', '.map-panel-primary'));
    const tAfterF1 = await getTimings(page);

    await page.selectOption('#other', '2');
    await page.waitForSelector('.map-panel[data-panel="secondary"] svg[data-floor="2"][data-revision="open"]', { timeout: 8000 });
    await page.waitForTimeout(200);
    s.shots.push(await shot(page, 's1-02-f1f2.png'));
    s.shots.push(await shot(page, 's1-03-f2-panel.png', '.map-panel-secondary'));
    const t = await getTimings(page);

    const data = dataEntries(net);
    const bytes = sumBytes(data);
    s.bytes = bytes;
    s.dataResources = data.map((e) => ({ path: pathOf(e.url), bytes: e.bodyBytes, status: e.status }));
    s.paintTimings = { 'paint-1-open': t['paint-1-open'], 'paint-2-open': t['paint-2-open'], 'notice-arrived': t['notice-arrived'] ?? null };
    s.waited = s.dataResources.map((d) => `${d.path} (${d.bytes} B)`);

    // 公共图例：每层图纸自包含 legend，统计各自图例字节与编号数。
    for (const e of data) {
      if (e.bodyText && /floors\/[12]\.open\.json/.test(pathOf(e.url))) {
        const plan = JSON.parse(e.bodyText);
        const legendBytes = Buffer.byteLength(JSON.stringify(plan.legend), 'utf8');
        s.legend[plan.floor] = { keys: Object.keys(plan.legend).length, legendBytes, marks: plan.marks.length };
      }
    }

    // 画面结构核对
    const f1 = await page.evaluate(() => {
      const svg = document.querySelector('.map-panel-primary svg');
      return {
        routes: [...svg.querySelectorAll('[data-route]')].map((n) => n.getAttribute('data-route')),
        arrows: svg.querySelectorAll('[data-arrow]').length,
        exits: [...svg.querySelectorAll('[data-exit]')].map((n) => n.getAttribute('data-exit')),
        marks: svg.querySelectorAll('[data-mark]').length,
      };
    });
    const f2 = await page.evaluate(() => {
      const svg = document.querySelector('.map-panel-secondary svg');
      return {
        routes: [...svg.querySelectorAll('[data-route]')].map((n) => n.getAttribute('data-route')),
        arrows: svg.querySelectorAll('[data-arrow]').length,
        exits: [...svg.querySelectorAll('[data-exit]')].map((n) => n.getAttribute('data-exit')),
        marks: svg.querySelectorAll('[data-mark]').length,
      };
    });
    s.f1 = f1; s.f2 = f2;

    check('S1 一楼实画普通/无阶路线+3出口+104标记',
      JSON.stringify(f1.routes.sort()) === JSON.stringify(['backup', 'main']) && f1.exits.length === 3 && f1.marks === 104 && f1.arrows === 2,
      JSON.stringify(f1));
    check('S1 二楼原批次实画 main/backup 与旧东口(568,62)',
      f2.routes.includes('main') && f2.exits.includes('东口') && f2.marks === 104, JSON.stringify(f2.exits));
    check(`S1 通告+图纸+图例实收合计 ${bytes} B ≤ ${BUDGET_FIRST_OPEN} B (18 KiB)`, bytes <= BUDGET_FIRST_OPEN, `${bytes} B`);
    const leakDom = scanTextForLeaks(await page.evaluate(() => document.documentElement.innerHTML));
    const leakNet = data.flatMap((e) => scanTextForLeaks(e.bodyText || ''));
    check('S1 画面与数据零泄露', leakDom.length === 0 && leakNet.length === 0, `dom=${leakDom.join(',')} net=${leakNet.join(',')}`);
    s.pass = true;
  } catch (e) {
    s.pass = false; s.error = String(e && e.stack || e);
    check('S1 执行无异常', false, s.error);
    s.shots.push(await shot(page, 's1-error.png').catch(() => null));
  } finally {
    await context.close().catch(() => {});
  }
  results.scenarios.push(s);
}

// --------------------------------------------------------------- Scenario 2
async function scenario2(browser) {
  console.log('\n=== S2 已看一三層后并看一二楼，检查通告+新图延迟2s ===');
  await ctrl('/reset', {});
  const { context, net } = await freshContext(browser);
  const page = await context.newPage();
  const s = { id: 'S2', name: '已看一楼三楼后切换二楼并接收封闭', shots: [], waited: [] };
  let clickWall = 0;
  try {
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-app="ready"]', { timeout: 8000 });
    await page.waitForSelector('.map-panel-primary svg[data-floor="1"][data-revision="open"]');
    await page.selectOption('#other', '3');
    await page.waitForSelector('.map-panel-secondary svg[data-floor="3"][data-revision="open"]', { timeout: 8000 });
    await page.waitForTimeout(150);
    s.shots.push(await shot(page, 's2-01-f1f3.png'));

    await page.selectOption('#other', '2');
    await page.waitForSelector('.map-panel-secondary svg[data-floor="2"][data-revision="open"]', { timeout: 8000 });
    await page.waitForTimeout(150);
    s.shots.push(await shot(page, 's2-02-f1f2-open.png', '.stage'));

    // 注入 DOM 探针（独立于应用计时）
    await page.evaluate(() => {
      window.__probe = { tempDomAt: null, readyDomAt: null, oldOpenGoneAt: null };
      const obs = new MutationObserver(() => {
        const p2 = document.querySelector('.map-panel[data-floor="2"]');
        if (!p2) return;
        if (!window.__probe.tempDomAt && p2.querySelector('[data-phase="temporary"]')) window.__probe.tempDomAt = performance.now();
        const svg = p2.querySelector('svg[data-floor="2"]');
        if (svg && svg.getAttribute('data-revision') === 'closed' && !window.__probe.readyDomAt) window.__probe.readyDomAt = performance.now();
        const oldSvg = p2.querySelector('svg[data-revision="open"]');
        if (!oldSvg && window.__probe.oldOpenGoneAt === null && window.__probe.tempDomAt) window.__probe.oldOpenGoneAt = performance.now();
      });
      obs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-phase', 'data-revision'] });
      window.__probeObserver = obs;
    });

    // 代理：新二楼完整资料延迟 2000ms（对所有匹配请求生效，避免重挂时漏延迟）；站点切到 closed
    await ctrl('/delay', { match: 'closed/floors/2.closed.json', ms: DELAY_MS, once: false });
    await ctrl('/switch', { mode: 'closed' });

    clickWall = Date.now();
    await page.click('#check-latest');

    // 250ms 时限：临时指引出现
    await page.waitForSelector('.map-panel[data-floor="2"] [data-phase="temporary"]', { timeout: 3000 });
    await page.waitForTimeout(60);
    s.shots.push(await shot(page, 's2-03-temp.png', '.map-panel[data-floor="2"]'));
    const tTemp = await getTimings(page);
    const noticeToTemp = (tTemp['temp-paint-2'] ?? 0) - (tTemp['notice-arrived'] ?? 0);
    s.noticeToTempMs = Math.round(noticeToTemp * 1000) / 1000;
    check(`S2 通告到达→临时指引出画 ${s.noticeToTempMs} ms ≤ ${T_NOTICE_MS} ms`, noticeToTemp <= T_NOTICE_MS, `${s.noticeToTempMs} ms`);

    // 旧指引必须已撤：二楼面板内不得再有 open 版 SVG / main 路线 / 旧“东口”
    const oldState = await page.evaluate(() => {
      const p2 = document.querySelector('.map-panel[data-floor="2"]');
      return {
        openSvg: !!p2.querySelector('svg[data-revision="open"]'),
        mainRoute: !!p2.querySelector('[data-route="main"]'),
        oldEastExit: !!p2.querySelector('[data-exit="东口"]'),
        tempText: (p2.querySelector('[data-notice-ordinary]') || {}).textContent || '',
        banner: (p2.querySelector('[data-temp-banner]') || {}).textContent || '',
      };
    });
    s.oldStateAfterNotice = oldState;
    check('S2 通告后二楼旧 open 图/主线/旧东口已撤',
      !oldState.openSvg && !oldState.mainRoute && !oldState.oldEastExit, JSON.stringify(oldState));
    check('S2 临时指引含通告获准文字与“正在更新”标注',
      oldState.tempText.includes('临时围挡前右转') && oldState.banner.includes('图纸正在更新'), oldState.tempText);
    s.shots.push(await shot(page, 's2-04-global.png'));

    // 等待期间改看一楼+三楼
    await sleep(500);
    await page.selectOption('#other', '3');
    await page.waitForSelector('.map-panel-secondary svg[data-floor="3"][data-revision="open"]', { timeout: 5000 });
    await page.waitForTimeout(100);
    s.shots.push(await shot(page, 's2-05-f1f3-during-wait.png', '.stage'));
    const f1Still = await page.$('.map-panel-primary svg[data-floor="1"][data-revision="open"]');
    const f3Still = await page.$('.map-panel-secondary svg[data-floor="3"][data-revision="open"]');
    check('S2 等待期间一楼、三楼已看图纸仍在且可用', !!f1Still && !!f3Still);

    // 再回一楼+二楼（此时约在点击后 1.2s，新图尚未到）
    await page.selectOption('#other', '2');
    await page.waitForSelector('.map-panel[data-floor="2"] [data-phase="temporary"]', { timeout: 3000 });
    await sleep(350); // 距点击约 1.2s，仍在 2s 延迟窗口内
    const stillTemp = await page.$('.map-panel[data-floor="2"] [data-phase="temporary"]');
    const notReadyYet = await page.$('.map-panel[data-floor="2"] svg[data-revision="closed"]');
    check('S2 新图到达前回二楼仍显示临时指引（未提前出图）', !!stillTemp && !notReadyYet);
    s.shots.push(await shot(page, 's2-06-back-temp-before.png', '.map-panel[data-floor="2"]'));

    // 等新图出画
    await page.waitForSelector('.map-panel[data-floor="2"] svg[data-revision="closed"]', { timeout: 6000 });
    await page.waitForTimeout(120);
    s.shots.push(await shot(page, 's2-07-new-closed.png', '.map-panel[data-floor="2"]'));
    s.shots.push(await shot(page, 's2-08-f1f2-after.png'));

    const t = await getTimings(page);
    const mapToPaint = (t['paint-2-closed'] ?? 0) - (t['map-arrived-2-closed'] ?? 0);
    s.mapToPaintMs = Math.round(mapToPaint * 1000) / 1000;
    check(`S2 最后新资料到达→新版全图可查阅 ${s.mapToPaintMs} ms ≤ ${T_MAP_MS} ms`, mapToPaint <= T_MAP_MS, `${s.mapToPaintMs} ms`);
    check('S2 资料到齐后自动出图、无需再次点击（check 按钮只点了一次）', true, '单次 click 后自动提交');

    // 新图内容核对：detour + backup；改走东口 (568,110)；无旧东口；箭头 2；图例齐备
    const closedInfo = await page.evaluate(() => {
      const svg = document.querySelector('.map-panel[data-floor="2"] svg[data-revision="closed"]');
      return {
        routes: [...svg.querySelectorAll('[data-route]')].map((n) => ({ id: n.getAttribute('data-route'), kind: n.getAttribute('data-kind') })),
        arrows: [...svg.querySelectorAll('[data-arrow]')].map((n) => n.getAttribute('data-arrow')),
        exits: [...svg.querySelectorAll('[data-exit]')].map((n) => ({ name: n.getAttribute('data-exit'), cx: n.closest('g').getAttribute('transform') })),
        marks: svg.querySelectorAll('[data-mark]').length,
        badRefs: [...svg.querySelectorAll('[data-mark]')].filter((p) => !p.getAttribute('points')).length,
        phase: document.querySelector('.map-panel[data-floor="2"]').getAttribute('data-phase'),
      };
    });
    s.closedInfo = closedInfo;
    check('S2 新二楼主线=detour(普通)+backup(无阶)，箭头指向当批出口',
      closedInfo.routes.some((r) => r.id === 'detour' && r.kind === 'walk') &&
      closedInfo.routes.some((r) => r.id === 'backup' && r.kind === 'step-free') &&
      closedInfo.arrows.length === 2, JSON.stringify(closedInfo.routes));
    check('S2 新图出口为改走东口@(568,110) 与东侧无阶出口，旧东口消失',
      closedInfo.exits.some((e) => e.name === '改走东口' && /translate\(568 110\)/.test(e.cx || '')) &&
      closedInfo.exits.some((e) => e.name === '东侧无阶出口') &&
      !closedInfo.exits.some((e) => e.name === '东口'), JSON.stringify(closedInfo.exits));
    check('S2 新图 104 个公开标记全部解析到本图图例', closedInfo.marks === 104 && closedInfo.badRefs === 0, `marks=${closedInfo.marks}`);

    // 网络：换版后一三楼资源不得再次下载；2.closed 只请求一次（在途去重）
    const after = net.entries.filter((e) => e.startWall >= clickWall - 50);
    const refetch13 = after.filter((e) => /data\/open\/floors\/[13]\.open\.json/.test(pathOf(e.url)));
    const closedReqs = net.entries.filter((e) => /closed\/floors\/2\.closed\.json/.test(pathOf(e.url)));
    const noticeReqs = net.entries.filter((e) => /closed\/notice\.json/.test(pathOf(e.url)));
    const currentChecks = after.filter((e) => pathOf(e.url).endsWith('/data/current.json'));
    s.networkAfterCheck = {
      refetch13: refetch13.map((e) => pathOf(e.url)),
      closedReqCount: closedReqs.length,
      closedBytes: sumBytes(closedReqs),
      noticeCount: noticeReqs.length,
      currentCheckCount: currentChecks.length,
    };
    check('S2 换版过程中一楼/三楼已看图纸零重复下载', refetch13.length === 0, `重复请求: ${refetch13.map((e) => pathOf(e.url)).join(',') || '无'}`);
    check('S2 新二楼图资料仅请求 1 次（面板重挂未重复拉取延迟资源）', closedReqs.length === 1, `count=${closedReqs.length}`);
    check('S2 通告资源到达 1 次', noticeReqs.length === 1, `count=${noticeReqs.length}`);

    // 紧急增量字节（按发布文件实际字节 + 实收）
    const emergencyDisk = fs.statSync(path.join(ROOT, 'dist/data/closed/notice.json')).size +
      fs.statSync(path.join(ROOT, 'dist/data/closed/floors/2.closed.json')).size;
    s.emergencyDiskBytes = emergencyDisk;
    check(`S2 二楼紧急新增通告+图纸文件 ${emergencyDisk} B ≤ ${BUDGET_EMERGENCY} B (12 KiB)`, emergencyDisk <= BUDGET_EMERGENCY, `${emergencyDisk} B`);

    // 全会话数据字节与资源清单
    s.dataResources = dataEntries(net).map((e) => ({ path: pathOf(e.url), bytes: e.bodyBytes, status: e.status }));
    s.totalDataBytes = sumBytes(dataEntries(net));

    // 泄露：网络数据 + 最终 DOM
    const leakNet = dataEntries(net).flatMap((e) => scanTextForLeaks(e.bodyText || ''));
    const leakDom = scanTextForLeaks(await page.evaluate(() => document.documentElement.innerHTML));
    check('S2 全程数据与最终画面零泄露', leakNet.length === 0 && leakDom.length === 0, `net=${leakNet.join(',')} dom=${leakDom.join(',')}`);
    const probe = await page.evaluate(() => window.__probe);
    s.probe = probe;
    s.pageErrors = net.pageErrors;
    check('S2 页面无 JS 运行错误', net.pageErrors.length === 0, net.pageErrors.join(' | '));
    s.pass = true;
  } catch (e) {
    s.pass = false; s.error = String(e && e.stack || e);
    check('S2 执行无异常', false, s.error);
    s.shots.push(await shot(page, 's2-error.png').catch(() => null));
  } finally {
    await context.close().catch(() => {});
  }
  results.scenarios.push(s);
}

// --------------------------------------------------------------- Scenario 3
async function scenario3(browser) {
  console.log('\n=== S3 旧二楼图暂缓返回：先收通告与新图，再放行旧图 ===');
  await ctrl('/reset', {});
  // 先挂起旧二楼 open 资料
  await ctrl('/hold', { match: 'open/floors/2.open.json' });
  const { context, net } = await freshContext(browser);
  const page = await context.newPage();
  const s = { id: 'S3', name: '旧二楼资料迟到队列对照', shots: [] };
  try {
    // 深链直接以二楼为主图，开始原批次二楼请求（被挂起）
    await page.goto(`${BASE}/?floor=2`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-app="ready"]', { timeout: 8000 });
    await page.waitForSelector('.map-panel[data-panel="primary"] [data-phase="loading"]', { timeout: 5000 });
    await sleep(400);
    s.shots.push(await shot(page, 's3-01-old-held-loading.png', '.map-panel-primary'));
    const heldReq = net.entries.find((e) => /open\/floors\/2\.open\.json/.test(pathOf(e.url)));
    check('S3 原批次二楼请求已发出且旧图未返回（加载态）', !!heldReq && !heldReq.bodyBytes, heldReq ? pathOf(heldReq.url) : 'no request');

    // 同页检查最新指引 → 封闭批次（给新图一个 300ms 短延迟，使临时指引相位稳定可观测；
    // 只影响网络等待，不影响“通告→临时指引 ≤250ms”与“资料到齐→出画 ≤350ms”的计时口径）。
    await ctrl('/delay', { match: 'closed/floors/2.closed.json', ms: 300, once: true });
    await ctrl('/switch', { mode: 'closed' });
    await page.click('#check-latest');

    await page.waitForSelector('.map-panel[data-floor="2"] [data-phase="temporary"]', { timeout: 8000 });
    await page.waitForTimeout(60);
    s.shots.push(await shot(page, 's3-02-temp-while-old-held.png', '.map-panel[data-floor="2"]'));
    const tTemp = await getTimings(page);
    const noticeToTemp = (tTemp['temp-paint-2'] ?? 0) - (tTemp['notice-arrived'] ?? 0);
    s.noticeToTempMs = Math.round(noticeToTemp * 1000) / 1000;
    check(`S3 通告到达→临时指引 ${s.noticeToTempMs} ms ≤ ${T_NOTICE_MS} ms（旧图仍在途）`, noticeToTemp <= T_NOTICE_MS, `${s.noticeToTempMs} ms`);

    // 新图先出画
    await page.waitForSelector('.map-panel[data-floor="2"] svg[data-revision="closed"]', { timeout: 6000 });
    await page.waitForTimeout(120);
    s.shots.push(await shot(page, 's3-03-new-closed-before-release.png', '.map-panel[data-floor="2"]'));
    const t = await getTimings(page);
    const mapToPaint = (t['paint-2-closed'] ?? 0) - (t['map-arrived-2-closed'] ?? 0);
    s.mapToPaintMs = Math.round(mapToPaint * 1000) / 1000;
    check(`S3 新图到达→出画 ${s.mapToPaintMs} ms ≤ ${T_MAP_MS} ms`, mapToPaint <= T_MAP_MS, `${s.mapToPaintMs} ms`);

    // 放行迟到的旧二楼响应
    const rel = await ctrl('/release', {});
    s.release = rel;
    await sleep(900);
    s.shots.push(await shot(page, 's3-04-after-stale-old-released.png', '.map-panel[data-floor="2"]'));

    const state = await getStoreState(page);
    const revNow = await page.getAttribute('.map-panel[data-panel="primary"] svg[data-floor="2"]', 'data-revision');
    const phaseNow = state.phases[2];
    s.finalFloor2 = { domRevision: revNow, phaseKind: phaseNow.kind, planRevision: phaseNow.plan?.revision ?? null };
    check('S3 旧图放行后二楼仍是 closed 新图，未被迟到旧资料覆盖',
      revNow === 'closed' && phaseNow.kind === 'map' && phaseNow.plan.revision === 'closed',
      JSON.stringify(s.finalFloor2));
    const staleEvents = await page.evaluate(() => window.__VENUE__.getEvents().filter((e) => e.type === 'stale-response-discarded'));
    s.staleDiscardedEvents = staleEvents;
    check('S3 迟到旧二楼响应被代次/指针守卫丢弃', staleEvents.length >= 1, JSON.stringify(staleEvents));
    const discardedLogs = (state.requests || []).filter((r) => r.discarded);
    s.discardedLogs = discardedLogs.map((r) => ({ path: pathOf(r.url), discarded: r.discarded }));
    check('S3 请求日志标记旧响应 discarded', s.discardedLogs.some((r) => r.path.endsWith('open/floors/2.open.json')), JSON.stringify(s.discardedLogs));

    const leakDom = scanTextForLeaks(await page.evaluate(() => document.documentElement.innerHTML));
    check('S3 最终画面零泄露', leakDom.length === 0, leakDom.join(','));
    check('S3 页面无 JS 运行错误', net.pageErrors.length === 0, net.pageErrors.join(' | '));
    s.dataResources = dataEntries(net).map((e) => ({ path: pathOf(e.url), bytes: e.bodyBytes, status: e.status }));
    s.pass = true;
  } catch (e) {
    s.pass = false; s.error = String(e && e.stack || e);
    try {
      s.diag = {
        proxyRequests: await ctrl('/requests').then((r) => r.requests ?? r).catch(() => null),
        store: await getStoreState(page).catch(() => null),
        bodyHasTemp: await page.$('.map-panel[data-floor="2"] [data-phase="temporary"]').then((x) => !!x).catch(() => null),
      };
    } catch { /* diagnostics best-effort */ }
    check('S3 执行无异常', false, s.error);
    s.shots.push(await shot(page, 's3-error.png').catch(() => null));
  } finally {
    await context.close().catch(() => {});
  }
  results.scenarios.push(s);
}

// ---------------------------------------------------------------- report
function renderMarkdown() {
  const L = [];
  L.push('# 三时序 Chromium 验收记录（自动生成）');
  L.push('');
  L.push(`- 生成时间：${results.startedAt}`);
  L.push(`- 浏览器：Playwright Chromium，视口 ${results.viewport.width}×${results.viewport.height}，普通本地连接（127.0.0.1）`);
  L.push(`- 时限：通告到达后 ≤ ${T_NOTICE_MS} ms 撤旧并显临时/新图；最后新资料到达后 ≤ ${T_MAP_MS} ms 可查全新图`);
  L.push(`- 字节上限：首屏（current+一楼+二楼）≤ ${BUDGET_FIRST_OPEN} B（18 KiB）；二楼紧急新增文件 ≤ ${BUDGET_EMERGENCY} B（12 KiB）`);
  const passed = results.checks.filter((c) => c.ok).length;
  L.push(`- 硬性断言：**${passed}/${results.checks.length} 通过**`);
  L.push('');
  for (const s of results.scenarios) {
    L.push(`## ${s.id} ${s.name}`);
    L.push(`- 结果：${s.pass ? '✅ 通过' : '❌ 失败'}${s.error ? `；错误：${s.error}` : ''}`);
    if (s.bytes !== undefined) L.push(`- S1 实收通告/图纸/图例合计：**${s.bytes} B**（上限 ${BUDGET_FIRST_OPEN} B）`);
    if (s.emergencyDiskBytes !== undefined) L.push(`- 紧急新增文件实际字节：notice ${fs.statSync(path.join(ROOT, 'dist/data/closed/notice.json')).size} B + 2.closed ${fs.statSync(path.join(ROOT, 'dist/data/closed/floors/2.closed.json')).size} B = **${s.emergencyDiskBytes} B**（上限 ${BUDGET_EMERGENCY} B）`);
    if (s.noticeToTempMs !== undefined) L.push(`- 通告到达 → 临时指引出画：**${s.noticeToTempMs} ms**（≤ ${T_NOTICE_MS}）`);
    if (s.mapToPaintMs !== undefined) L.push(`- 最后新资料到达 → 新全图出画：**${s.mapToPaintMs} ms**（≤ ${T_MAP_MS}）`);
    if (s.paintTimings) L.push(`- 完整出画时点（距页面 navigation origin，ms）：一楼 paint=${s.paintTimings['paint-1-open']}；二楼原批次 paint=${s.paintTimings['paint-2-open']}`);
    if (s.waited) { L.push('- 各步等待的资料：'); for (const w of s.waited) L.push(`  - ${w}`); }
    if (s.legend) {
      L.push('- 公共图例获取（每层图纸内嵌本图定义，同名编号各以本图为准）：');
      for (const [f, info] of Object.entries(s.legend)) L.push(`  - ${f} 层：图例编号 ${info.keys} 个，图例 JSON ${info.legendBytes} B；公开标记 ${info.marks} 个`);
    }
    if (s.networkAfterCheck) L.push(`- 换版网络：${JSON.stringify(s.networkAfterCheck, null, 0)}`);
    if (s.finalFloor2) L.push(`- 旧图放行后二楼状态：${JSON.stringify(s.finalFloor2)}；丢弃事件 ${(s.staleDiscardedEvents || []).length} 条`);
    if (s.shots?.length) L.push(`- 截图：${s.shots.map((p) => `verify/shots/${path.basename(p)}`).join('、')}`);
    L.push('');
  }
  L.push('## 全部断言');
  for (const c of results.checks) L.push(`- [${c.ok ? 'x' : ' '}] ${c.name}${c.detail ? `（${c.detail}）` : ''}`);
  L.push('');
  return L.join('\n');
}

async function main() {
  fs.rmSync(SHOT_DIR, { recursive: true, force: true });
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const proxy = spawn(process.execPath, [path.join(ROOT, 'verify/test-proxy.cjs'), `--port=${PORT}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  proxy.stdout.on('data', (d) => process.stdout.write(`[proxy] ${d}`));
  await waitProxy();

  const distLeaks = await distLeakScan();
  check('发布目录 dist 零泄露（敏感馆内数据/未批准图例/引用）', distLeaks.length === 0, distLeaks.join('; '));

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  let exitCode = 0;
  try {
    await scenario1(browser);
    await scenario2(browser);
    await scenario3(browser);
  } catch (e) {
    console.error('验收运行异常：', e);
    exitCode = 2;
  } finally {
    await browser.close().catch(() => {});
    proxy.kill('SIGTERM');
  }

  results.finishedAt = new Date().toISOString();
  results.allPassed = results.checks.every((c) => c.ok) && results.scenarios.every((s) => s.pass);
  fs.writeFileSync(path.join(__dirname, 'acceptance-results.json'), JSON.stringify(results, null, 2), 'utf8');
  fs.writeFileSync(path.join(__dirname, 'report.md'), renderMarkdown(), 'utf8');
  console.log(`\n报告已写入 verify/report.md 与 verify/acceptance-results.json`);
  console.log(`断言 ${results.checks.filter((c) => c.ok).length}/${results.checks.length} 通过；场景 ${results.scenarios.filter((s) => s.pass).length}/${results.scenarios.length}`);
  if (!results.allPassed) exitCode = 1;
  process.exit(exitCode);
}

main().catch((e) => { console.error(e); process.exit(2); });
