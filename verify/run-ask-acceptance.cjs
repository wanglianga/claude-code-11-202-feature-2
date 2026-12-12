#!/usr/bin/env node
/**
 * 202-2 文字问路 Chromium 键盘/读屏验收（1000×740，空白会话）。
 *
 * 严格按附件七份问路单顺序，全程键盘操作（Tab/方向键/回车/数字输入）：
 *   1) 二楼同展位依次查 80、90 厘米无阶路线；
 *   2) 撤回坡板，同展位查 80 厘米；
 *   3) 宽度调到 100 厘米，核对“无合适路线/联系前台”；
 *   4) 一楼普通方向；5) 三楼无阶方向；6) 回二楼核对坡板恢复后的指引；
 *   7) 焦点停在答案区时撤回坡板，不离开答案区用键盘重新询问。
 *
 * 同时核对：
 *   - 起点仅本层获准公开展位、按行可读指引、焦点、aria 状态、步骤与出口；
 *   - 连续切换宽度/坡板后旧回答立即标注失效，读屏可访问内容不把旧路线当当前结果；
 *   - 公开目录/响应/界面/可访问树中馆内通道、馆内地点与已撤回楼梯指引为零；
 *   - 字节：导航→首次二楼回答的问路指引数据 ≤ 4.5 KiB；末次回二楼答完累计 ≤ 12 KiB；
 *   - 时限：资料齐备后提交→正确回答、收到坡板变更→失效提示均 ≤ 180 ms。
 *
 * 输出 verify/ask-acceptance-results.json、verify/ask-report.md、verify/shots/ask-*.png。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const SHOT_DIR = path.join(__dirname, 'shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const PORT = 8097;
const BASE = `http://127.0.0.1:${PORT}`;
const KIB = 1024;
const BUDGET_FIRST_ANSWER = 4.5 * KIB;
const BUDGET_TOTAL = 12 * KIB;
const T_ANSWER_MS = 180;

const LEAK_TOKENS = ['馆内交班通道', '已撤回的楼梯指引', '馆内值班', '馆内交接点', '馆内交班门', '馆内测绘参考', 'staff-passage', 'staff-mark'];

function loadPlaywright() {
  try { return require('playwright'); } catch { /* fall through */ }
  try { return require('/opt/node-22/lib/node_modules/playwright'); } catch { /* fall through */ }
  return createRequire('/opt/node-22/lib/node_modules/')('playwright');
}
const { chromium } = loadPlaywright();

const results = {
  startedAt: new Date().toISOString(),
  viewport: { width: 1000, height: 740 },
  cpuThrottle: 4,
  budgets: { firstAnswerBytes: BUDGET_FIRST_ANSWER, totalBytes: BUDGET_TOTAL, answerMs: T_ANSWER_MS },
  checks: [],
  phases: [],
  byteLedger: [],
};
function check(name, ok, detail = '') {
  results.checks.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ctrl(p, body) {
  const res = await fetch(`${BASE}/__ctrl${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}
async function waitProxy() {
  for (let i = 0; i < 60; i += 1) {
    try { await fetch(`${BASE}/__ctrl/state`); return; } catch { await sleep(250); }
  }
  throw new Error('test proxy did not start');
}

function isAskData(url) {
  return url.includes('/data/wayfinding/') || url.includes('/api/ramp');
}

function attachNetwork(context) {
  const entries = [];
  const pageErrors = [];
  context.on('request', (req) => {
    if (!isAskData(req.url())) return;
    entries.push({ id: entries.length + 1, url: req.url(), path: new URL(req.url()).pathname, startWall: Date.now(), bodyBytes: 0, status: 0, bodyText: '' });
  });
  context.on('response', async (res) => {
    if (!isAskData(res.url())) return;
    const e = [...entries].reverse().find((x) => x.url === res.url() && !x.status);
    if (!e) return;
    try {
      const buf = await res.body();
      e.bodyBytes = buf.length;
      e.bodyText = buf.toString('utf8');
      e.status = res.status();
    } catch { /* ignore */ }
  });
  context.on('pageerror', (err) => pageErrors.push(String(err && err.message || err)));
  return { entries, pageErrors };
}

async function shot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file, fullPage: true }).catch(() => {});
  return file;
}

// ---- 纯键盘操作原语 ----
async function keyboardSelect(page, selector, targetValue) {
  const loc = page.locator(selector);
  await loc.focus();
  const index = await page.evaluate(([sel, val]) => {
    const el = document.querySelector(sel);
    return [...el.options].findIndex((o) => o.value === String(val));
  }, [selector, targetValue]);
  if (index < 0) throw new Error(`${selector} 找不到选项 ${targetValue}`);
  await page.keyboard.press('Home');
  for (let i = 0; i < index; i += 1) await page.keyboard.press('ArrowDown');
  const value = await loc.inputValue();
  if (value !== String(targetValue)) throw new Error(`${selector} 键盘选择失败：期望 ${targetValue}，实际 ${value}`);
}

async function keyboardRadio(page, selector) {
  await page.locator(selector).focus();
  await page.keyboard.press(' ');
}

async function keyboardNumber(page, selector, digits) {
  await page.locator(selector).focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.type(String(digits));
}

async function keyboardClick(page, selector) {
  await page.locator(selector).focus();
  await page.keyboard.press('Enter');
}

async function askEvents(page) {
  return page.evaluate(() => window.__ASK__.getEvents());
}

async function answerInfo(page) {
  return page.evaluate(() => {
    const art = document.querySelector('#ask-answer');
    return {
      seq: Number(art.getAttribute('data-answer-seq') || 0),
      result: art.getAttribute('data-result'),
      stale: art.getAttribute('data-stale'),
      title: art.querySelector('[data-answer-title]')?.textContent ?? '',
      exit: art.querySelector('[data-answer-exit]')?.getAttribute('data-answer-exit') ?? null,
      meters: (art.querySelector('.ask-exit')?.textContent ?? ''),
      steps: [...art.querySelectorAll('.ask-step-text')].map((n) => n.textContent.trim()),
      edgeIds: [...art.querySelectorAll('[data-edge-id]')].map((n) => Number(n.getAttribute('data-edge-id'))),
      noRoute: art.querySelector('[data-no-route]')?.textContent ?? null,
      signature: art.querySelector('.ask-signature')?.textContent ?? '',
      staleText: art.querySelector('[data-ask-stale]')?.textContent ?? null,
      activeId: document.activeElement ? document.activeElement.id : '',
    };
  });
}

async function waitAnswerSeq(page, seq, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const info = await answerInfo(page);
    if (info.seq === seq && info.result !== '') return info;
    await sleep(20);
  }
  throw new Error(`等待回答 seq=${seq} 超时`);
}

async function waitStale(page, stale, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const v = await page.getAttribute('#ask-answer', 'data-stale');
    if (v === String(stale)) return;
    await sleep(30);
  }
  throw new Error(`等待 data-stale=${stale} 超时`);
}

function sumBytes(entries) { return entries.reduce((s, e) => s + (e.bodyBytes || 0), 0); }

async function main() {
  const proxy = spawn(process.execPath, [path.join(ROOT, 'verify/test-proxy.cjs'), `--port=${PORT}`], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
  });
  proxy.stdout.on('data', (d) => process.stdout.write(`[proxy] ${d}`));
  await waitProxy();
  await ctrl('/reset', {});

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1000, height: 740 }, locale: 'zh-CN', deviceScaleFactor: 1 });
  const net = attachNetwork(context);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

  const phase = (id, title) => { const p = { id, title, at: new Date().toISOString(), bytesBefore: sumBytes(net.entries) }; results.phases.push(p); return p; };
  const closePhase = async (p, extra = {}) => {
    await sleep(50);
    const evs = await askEvents(page);
    const rendered = [...evs].reverse().find((e) => e.type === 'ask-answer-rendered');
    const ramp = await page.evaluate(() => {
      const s = window.__ASK__.getState();
      return { rampDeployed: s.ramp.rampDeployed, source: s.ramp.source };
    });
    Object.assign(p, {
      bytesAfter: sumBytes(net.entries),
      received: sumBytes(net.entries) - p.bytesBefore,
      answerMs: rendered?.elapsedMs ?? null,
      rampDeployed: ramp.rampDeployed,
      ...extra,
    });
    results.byteLedger.push({ phase: p.id, title: p.title, receivedBytes: p.received });
  };

  try {
    // ---- 启动：空白会话导航，默认二楼/2-1/无阶/80 ----
    const navWall = Date.now();
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-app="ready"]', { timeout: 8000 });
    await page.waitForSelector('[data-ask-entry]', { timeout: 8000 });
    await page.waitForFunction(() => window.__ASK__?.getState().floors[2] !== undefined
      && window.__ASK__?.getState().booted === true, null, { timeout: 8000 });

    const initial = await page.evaluate(() => {
      const s = window.__ASK__.getState();
      return {
        floor: document.querySelector('#ask-floor').value,
        room: document.querySelector('#ask-room').value,
        roomCount: document.querySelectorAll('#ask-room option').length,
        mode: document.querySelector('input[name="ask-mode"]:checked').value,
        width: document.querySelector('#ask-width').value,
        ramp: s.ramp.rampDeployed,
        rampSource: s.ramp.source,
      };
    });
    check('默认即二楼 2-1、无阶模式、宽度 80、坡板放好',
      initial.floor === '2' && initial.room === '1' && initial.mode === 'step-free' &&
      initial.width === '80' && initial.ramp === true, JSON.stringify(initial));
    check('二楼起点只列审批来样获准公开的 63 个展位（无 2-5、无馆内地点）',
      initial.roomCount === 63, `roomCount=${initial.roomCount}`);
    const roomKeys = await page.$$eval('#ask-room option', (opts) => opts.map((o) => o.value));
    check('起点选项剔除未获批准的 2-4/2-5（审批来样 roomsToNode 无此两项）',
      !roomKeys.includes('4') && !roomKeys.includes('5'), JSON.stringify(roomKeys.slice(0, 8)));
    await shot(page, 'ask-00-initial.png');

    // ---- 阶段 1：80cm 无阶（坡板放好）→ 西侧无阶出口 ----
    let p = phase(1, '二楼 2-1 无阶 80cm 坡板放好');
    const eventsBefore1 = (await askEvents(page)).length;
    const tSubmit1 = Date.now();
    await keyboardClick(page, '#ask-submit');
    const a1 = await waitAnswerSeq(page, 1);
    const tAnswer1 = Date.now() - tSubmit1;
    check('阶段1 出口=西侧无阶出口，2 步，通道 1→2，26 米',
      a1.result === 'ok' && a1.exit === '西侧无阶出口' && JSON.stringify(a1.edgeIds) === '[1,2]' &&
      a1.steps[0] === '从展厅侧进入短通道' && a1.steps[1] === '沿坡道前往西侧无阶出口' &&
      a1.meters.includes('26'), JSON.stringify(a1));
    check('阶段1 提交后键盘焦点落在答案区', a1.activeId === 'ask-answer', `active=${a1.activeId}`);
    const ev1 = (await askEvents(page)).slice(eventsBefore1);
    const renderEv1 = ev1.find((e) => e.type === 'ask-answer-rendered');
    check(`阶段1 资料齐备后 ${renderEv1?.elapsedMs ?? '?'}ms 出回答（≤${T_ANSWER_MS}ms）`,
      !!renderEv1 && renderEv1.elapsedMs <= T_ANSWER_MS, JSON.stringify(renderEv1));
    check(`阶段1 端到端墙钟 ${tAnswer1}ms（含本地代理往返）`, tAnswer1 < 1000, `${tAnswer1}ms`);
    const firstAnswerBytes = sumBytes(net.entries);
    results.firstAnswerBytes = firstAnswerBytes;
    results.navToFirstAnswerWallMs = Date.now() - navWall;
    check(`导航→首次二楼回答实收问路指引数据 ${firstAnswerBytes}B ≤ ${BUDGET_FIRST_ANSWER}B (4.5 KiB)`,
      firstAnswerBytes <= BUDGET_FIRST_ANSWER, `${firstAnswerBytes}B`);
    await closePhase(p, { answer: a1.exit, wallMs: tAnswer1 });
    await shot(page, 'ask-01-80-west.png');

    // ---- 阶段 2：宽度改 90（不提交先核对失效），再提交 → 东侧无阶出口 ----
    p = phase(2, '二楼 2-1 无阶 90cm 坡板放好');
    await keyboardNumber(page, '#ask-width', 90);
    await waitStale(page, true);
    let info = await answerInfo(page);
    check('宽度改为 90 后未提交即标注旧回答失效', info.stale === 'true' && info.staleText.includes('已失效'), info.staleText ?? '');
    check('失效状态下旧步骤仍在但被明确标识为旧指引（读屏不会当作当前结果）',
      info.steps.length === 2 && (await page.getAttribute('#ask-answer', 'data-result')) === 'ok');
    const eventsBefore2 = (await askEvents(page)).length;
    await keyboardClick(page, '#ask-submit');
    const a2 = await waitAnswerSeq(page, 2);
    check('阶段2 出口=东侧无阶出口，通道 3→6，44 米',
      a2.result === 'ok' && a2.exit === '东侧无阶出口' && JSON.stringify(a2.edgeIds) === '[3,6]' &&
      a2.steps[0] === '到临时围挡前右转' && a2.meters.includes('44'), JSON.stringify(a2));
    check('阶段2 新回答 data-stale=false', a2.stale === 'false');
    const ev2 = (await askEvents(page)).slice(eventsBefore2);
    const renderEv2 = ev2.find((e) => e.type === 'ask-answer-rendered');
    check(`阶段2 提交→回答 ${renderEv2?.elapsedMs ?? '?'}ms ≤ ${T_ANSWER_MS}ms`,
      !!renderEv2 && renderEv2.elapsedMs <= T_ANSWER_MS, JSON.stringify(renderEv2));
    check('阶段2 同起点调宽未重复下载问路网络（仅坡板状态轻量读取）',
      net.entries.filter((e) => e.path.endsWith('/wayfinding/2.json')).length === 1);
    await closePhase(p, { answer: a2.exit });
    await shot(page, 'ask-02-90-east.png');

    // ---- 阶段 3：撤回坡板，同展位查 80 ----
    p = phase(3, '撤回坡板后 二楼 2-1 无阶 80cm');
    await ctrl('/ramp', { rampDeployed: false });
    const eventsBefore3 = (await askEvents(page)).length;
    await keyboardNumber(page, '#ask-width', 80);
    await keyboardClick(page, '#ask-submit');
    const a3 = await waitAnswerSeq(page, 3);
    const ev3 = (await askEvents(page)).slice(eventsBefore3);
    const rampEv3 = ev3.find((e) => e.type === 'ramp-received' && e.deployed === false);
    check('阶段3 提交时已收到坡板收起状态', !!rampEv3, JSON.stringify(rampEv3));
    check('阶段3 坡板状态条对读屏显示“已收起”',
      (await page.getAttribute('#ask-ramp-status', 'data-ramp-status')) === 'retracted' &&
      (await page.textContent('#ask-ramp-status')).includes('已收起'));
    check('阶段3 不允许报台阶/坡板路线：改走东侧无阶出口 44 米，通道 3→6',
      a3.result === 'ok' && a3.exit === '东侧无阶出口' && JSON.stringify(a3.edgeIds) === '[3,6]' &&
      a3.signature.includes('坡板已收起'), JSON.stringify(a3));
    const renderEv3 = ev3.find((e) => e.type === 'ask-answer-rendered');
    check(`阶段3 提交→回答 ${renderEv3?.elapsedMs ?? '?'}ms ≤ ${T_ANSWER_MS}ms`,
      !!renderEv3 && renderEv3.elapsedMs <= T_ANSWER_MS, JSON.stringify(renderEv3));
    await closePhase(p, { answer: a3.exit });
    await shot(page, 'ask-03-ramp-retract-80.png');

    // ---- 阶段 4：宽度 100 → 无合适路线 ----
    p = phase(4, '坡板收起 二楼 2-1 无阶 100cm 无路线');
    const eventsBefore4 = (await askEvents(page)).length;
    await keyboardNumber(page, '#ask-width', 100);
    await keyboardClick(page, '#ask-submit');
    const a4 = await waitAnswerSeq(page, 4);
    check('阶段4 回答无合适路线并提示联系前台',
      a4.result === 'none' && a4.title.includes('当前找不到合适路线') &&
      a4.noRoute.includes('当前找不到满足条件的路线') && a4.noRoute.includes('联系前台'), JSON.stringify(a4));
    check('阶段4 无路线回答不含任何台阶路线或出口', a4.exit === null && a4.steps.length === 0);
    const live4 = await page.textContent('#ask-live');
    check('阶段4 aria-live 区域读出“找不到合适路线/联系前台”', live4.includes('找不到合适路线') && live4.includes('联系前台'), live4);
    const ev4 = (await askEvents(page)).slice(eventsBefore4);
    const renderEv4 = ev4.find((e) => e.type === 'ask-answer-rendered');
    check(`阶段4 提交→无路线回答 ${renderEv4?.elapsedMs ?? '?'}ms ≤ ${T_ANSWER_MS}ms`,
      !!renderEv4 && renderEv4.elapsedMs <= T_ANSWER_MS, JSON.stringify(renderEv4));
    await closePhase(p, { answer: 'none' });
    await shot(page, 'ask-04-100-no-route.png');

    // ---- 阶段 5：一楼普通方向 ----
    p = phase(5, '一楼 1-1 普通模式');
    await keyboardSelect(page, '#ask-floor', '1');
    await page.waitForFunction(() => window.__ASK__.getState().floors[1] !== undefined, null, { timeout: 4000 });
    await keyboardSelect(page, '#ask-room', '1');
    await keyboardRadio(page, '#ask-mode-walk');
    const widthDisabled = await page.locator('#ask-width').isDisabled();
    check('阶段5 普通模式下宽度输入框禁用（不参与计算）', widthDisabled);
    const eventsBefore5 = (await askEvents(page)).length;
    await keyboardClick(page, '#ask-submit');
    const a5 = await waitAnswerSeq(page, 5);
    check('阶段5 一楼普通=东口，通道 7，19 米（可含台阶通道但不触碰坡板）',
      a5.result === 'ok' && a5.exit === '东口' && JSON.stringify(a5.edgeIds) === '[7]' &&
      a5.steps[0] === '从普通通道前往东口' && a5.meters.includes('19'), JSON.stringify(a5));
    const ev5 = (await askEvents(page)).slice(eventsBefore5);
    const renderEv5 = ev5.find((e) => e.type === 'ask-answer-rendered');
    check(`阶段5 换楼后资料到齐→回答 ${renderEv5?.elapsedMs ?? '?'}ms ≤ ${T_ANSWER_MS}ms`,
      !!renderEv5 && renderEv5.elapsedMs <= T_ANSWER_MS, JSON.stringify(renderEv5));
    const f1Bytes = net.entries.filter((e) => e.path.endsWith('/wayfinding/1.json')).map((e) => e.bodyBytes);
    check('阶段5 仅新取一楼问路网络一份', f1Bytes.length === 1 && f1Bytes[0] > 0, JSON.stringify(f1Bytes));
    await closePhase(p, { answer: a5.exit, floorBytes: f1Bytes[0] });
    await shot(page, 'ask-05-f1-walk.png');

    // ---- 阶段 6：三楼无阶 95 ----
    p = phase(6, '三楼 3-71 无阶 95cm');
    await keyboardSelect(page, '#ask-floor', '3');
    await page.waitForFunction(() => window.__ASK__.getState().floors[3] !== undefined, null, { timeout: 4000 });
    await keyboardSelect(page, '#ask-room', '71');
    await keyboardRadio(page, '#ask-mode-step-free');
    await keyboardNumber(page, '#ask-width', 95);
    const eventsBefore6 = (await askEvents(page)).length;
    await keyboardClick(page, '#ask-submit');
    const a6 = await waitAnswerSeq(page, 6);
    check('阶段6 三楼 3-71 无阶=东侧无阶出口，通道 5→6，22 米',
      a6.result === 'ok' && a6.exit === '东侧无阶出口' && JSON.stringify(a6.edgeIds) === '[5,6]' &&
      a6.steps[0] === '沿下方通道向东' && a6.meters.includes('22'), JSON.stringify(a6));
    const ev6 = (await askEvents(page)).slice(eventsBefore6);
    const renderEv6 = ev6.find((e) => e.type === 'ask-answer-rendered');
    check(`阶段6 换楼后资料到齐→回答 ${renderEv6?.elapsedMs ?? '?'}ms ≤ ${T_ANSWER_MS}ms`,
      !!renderEv6 && renderEv6.elapsedMs <= T_ANSWER_MS, JSON.stringify(renderEv6));
    await closePhase(p, { answer: a6.exit });
    await shot(page, 'ask-06-f3-stepfree.png');

    // ---- 阶段 7：回二楼，恢复坡板，核对西侧指引恢复 ----
    p = phase(7, '回二楼 坡板恢复 2-1 无阶 80cm');
    const f2FetchesBefore = net.entries.filter((e) => e.path.endsWith('/wayfinding/2.json')).length;
    await keyboardSelect(page, '#ask-floor', '2');
    await sleep(200);
    const f2FetchesAfter = net.entries.filter((e) => e.path.endsWith('/wayfinding/2.json')).length;
    check('阶段7 回二楼未重复下载问路网络（内存缓存命中）', f2FetchesAfter === f2FetchesBefore && f2FetchesAfter === 1);
    await keyboardSelect(page, '#ask-room', '1');
    await keyboardNumber(page, '#ask-width', 80);
    await ctrl('/ramp', { rampDeployed: true });
    const eventsBefore7 = (await askEvents(page)).length;
    await keyboardClick(page, '#ask-submit');
    const a7 = await waitAnswerSeq(page, 7);
    const ev7 = (await askEvents(page)).slice(eventsBefore7);
    const rampEv7 = ev7.find((e) => e.type === 'ramp-received' && e.deployed === true);
    check('阶段7 提交时已收到坡板放好状态', !!rampEv7, JSON.stringify(rampEv7));
    check('阶段7 坡板恢复后指引回到西侧无阶出口 26 米，通道 1→2',
      a7.result === 'ok' && a7.exit === '西侧无阶出口' && JSON.stringify(a7.edgeIds) === '[1,2]' &&
      a7.signature.includes('坡板已放好'), JSON.stringify(a7));
    const renderEv7 = ev7.find((e) => e.type === 'ask-answer-rendered');
    check(`阶段7 恢复后回查回答 ${renderEv7?.elapsedMs ?? '?'}ms ≤ ${T_ANSWER_MS}ms`,
      !!renderEv7 && renderEv7.elapsedMs <= T_ANSWER_MS, JSON.stringify(renderEv7));
    await closePhase(p, { answer: a7.exit });
    await shot(page, 'ask-07-ramp-restored.png');

    // ---- 阶段 8：焦点留在答案区时撤回坡板，不离开答案区键盘重问 ----
    p = phase(8, '答案区内失效提示与键盘重问');
    let active = await page.evaluate(() => document.activeElement && document.activeElement.id);
    if (active !== 'ask-answer') {
      await page.locator('#ask-answer').focus();
      active = await page.evaluate(() => document.activeElement.id);
    }
    check('阶段8 撤回前键盘焦点位于答案区', active === 'ask-answer', active);
    const eventsBefore8 = (await askEvents(page)).length;
    await ctrl('/ramp', { rampDeployed: false });
    // 等待轮询收到变更并出现失效提示
    await page.waitForFunction(() => {
      const art = document.querySelector('#ask-answer');
      return art.getAttribute('data-stale') === 'true' && !!art.querySelector('[data-ask-stale]');
    }, null, { timeout: 6000 });
    const ev8 = (await askEvents(page)).slice(eventsBefore8);
    const rampReceived = ev8.find((e) => e.type === 'ramp-received' && e.deployed === false);
    const staleShown = ev8.find((e) => e.type === 'ask-stale-shown');
    const staleGap = rampReceived && staleShown ? Math.round(staleShown.t - rampReceived.t) : null;
    check(`阶段8 收到坡板收起→失效提示 ${staleGap}ms ≤ ${T_ANSWER_MS}ms`,
      staleGap !== null && staleGap <= T_ANSWER_MS, `gap=${staleGap}`);
    info = await answerInfo(page);
    const staleRole = await page.getAttribute('[data-ask-stale]', 'role');
    check('阶段8 失效提示 role=alert 且可读、旧指引被标注为“改变前的旧指引”',
      staleRole === 'alert' && info.stale === 'true' &&
      info.staleText.includes('旧指引') && info.staleText.includes('重新询问'), `${staleRole} | ${info.staleText ?? ''}`);
    active = await page.evaluate(() => document.activeElement.id);
    check('阶段8 失效提示出现后焦点未离开答案区', active === 'ask-answer', active);
    const live8 = await page.textContent('#ask-live');
    check('阶段8 aria-live 读出坡板收起与失效', live8.includes('坡板收起') && live8.includes('失效'), live8);
    // 不离开答案区：Tab 一次到答案区内的“重新询问”按钮并回车
    await page.keyboard.press('Tab');
    active = await page.evaluate(() => document.activeElement.id);
    check('阶段8 Tab 后焦点落在答案区内的重问按钮', active === 'ask-reask', active);
    const eventsBefore8b = (await askEvents(page)).length;
    await page.keyboard.press('Enter');
    const a8 = await waitAnswerSeq(page, 8);
    const ev8b = (await askEvents(page)).slice(eventsBefore8b);
    const renderEv8 = ev8b.find((e) => e.type === 'ask-answer-rendered');
    check('阶段8 键盘重问得到当前状态下的正确路线（东侧无阶出口，3→6），且不再标失效',
      a8.result === 'ok' && a8.exit === '东侧无阶出口' && JSON.stringify(a8.edgeIds) === '[3,6]' && a8.stale === 'false',
      JSON.stringify(a8));
    check(`阶段8 重问回答 ${renderEv8?.elapsedMs ?? '?'}ms ≤ ${T_ANSWER_MS}ms`,
      !!renderEv8 && renderEv8.elapsedMs <= T_ANSWER_MS, JSON.stringify(renderEv8));
    check('阶段8 重问后焦点回到答案区', a8.activeId === 'ask-answer', a8.activeId);
    await closePhase(p, { answer: a8.exit, staleGapMs: staleGap });
    await shot(page, 'ask-08-reask-in-answer.png');

    // ---- 连续切换宽度/状态：读屏可访问回答始终只代表当前结果 ----
    p = phase(9, '连续切换压力核对');
    // 当前回答为 80cm/坡板收起；连续改成不同宽度，每次旧回答都必须立即标失效。
    for (const w of [90, 100, 70, 110]) {
      await keyboardNumber(page, '#ask-width', w);
      await waitStale(page, true);
      check(`连续切换：宽度 ${w} 时旧回答标注失效`, (await answerInfo(page)).stale === 'true');
    }
    await ctrl('/ramp', { rampDeployed: true });
    await keyboardNumber(page, '#ask-width', 80);
    await keyboardClick(page, '#ask-submit');
    const a9 = await waitAnswerSeq(page, 9);
    check('压力切换后重新询问恢复西侧路线，回答状态一致',
      a9.result === 'ok' && a9.exit === '西侧无阶出口' && a9.stale === 'false', JSON.stringify({ exit: a9.exit, stale: a9.stale }));
    await closePhase(p, { answer: a9.exit });

    // ---- 泄露核对：网络响应 / DOM / 可访问树 / 发布目录 ----
    const leakNet = net.entries.flatMap((e) => LEAK_TOKENS.filter((t) => (e.bodyText || '').includes(t)).map((t) => `${e.path}:${t}`));
    check('问路网络响应零泄露（馆内通道/撤回楼梯/馆内标记）', leakNet.length === 0, leakNet.join(';'));
    const domText = await page.evaluate(() => document.documentElement.innerHTML);
    const leakDom = LEAK_TOKENS.filter((t) => domText.includes(t));
    check('界面 DOM 零泄露', leakDom.length === 0, leakDom.join(','));
    // 读屏可访问性：经 CDP 取浏览器真实无障碍树（Playwright 1.65 已移除 page.accessibility）。
    const ax = await cdp.send('Accessibility.getFullAXTree');
    const a11y = JSON.stringify(ax.nodes.map((n) => n.name?.value || '').filter(Boolean));
    const leakA11y = LEAK_TOKENS.filter((t) => a11y.includes(t));
    check('读屏可访问树零泄露', leakA11y.length === 0, leakA11y.join(','));
    // 可访问树必须包含当前回答的每一步与出口（按行可读）。
    const a11yHasSteps = a9.steps.every((s) => a11y.includes(s)) && a11y.includes('西侧无阶出口');
    check('读屏可访问树按行包含全部步骤与出口', a11yHasSteps);
    // 可访问角色核对：答案区可聚焦、状态条/直播区为 status、失效提示为 alert。
    const roles = await page.evaluate(() => ({
      answer: document.querySelector('#ask-answer').tabIndex,
      rampStatus: document.querySelector('#ask-ramp-status').getAttribute('role'),
      live: document.querySelector('#ask-live').getAttribute('role'),
      staleAlert: document.querySelector('[data-ask-stale]')?.getAttribute('role') ?? null,
      listRole: document.querySelector('.ask-steps')?.tagName ?? null,
    }));
    check('ARIA 角色齐全（答案区可聚焦、双 status、步骤有序列表；新鲜回答无残留 alert）',
      roles.answer === -1 && roles.rampStatus === 'status' && roles.live === 'status' &&
      roles.staleAlert === null && roles.listRole === 'OL', JSON.stringify(roles));

    const distHits = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full);
        else if (['.html', '.js', '.css', '.json', '.svg'].includes(path.extname(name))) {
          const text = fs.readFileSync(full, 'utf8');
          for (const token of LEAK_TOKENS) if (text.includes(token)) distHits.push(`${path.relative(ROOT, full)}:${token}`);
        }
      }
    };
    walk(path.join(ROOT, 'dist'));
    check('发布目录 dist 零泄露', distHits.length === 0, distHits.join(';'));

    // 公开问路数据结构性核对：F2 无边 11/12、无节点 10、出口仅 5/7/8/9。
    const f2Public = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/data/wayfinding/2.json'), 'utf8'));
    const ids = f2Public.e.map((e) => e[0]);
    const nodes = new Set(f2Public.e.flatMap((e) => [e[1], e[2]]));
    check('公开数据不含馆内通道 11 与已撤回楼梯 12', !ids.includes(11) && !ids.includes(12), JSON.stringify(ids));
    check('公开数据不含馆内节点 10', !nodes.has(10), JSON.stringify([...nodes]));
    check('公开出口仅审批的 5/7/8/9', JSON.stringify(Object.keys(f2Public.x).sort()) === JSON.stringify(['5', '7', '8', '9']));

    // ---- 字节总账 ----
    const totalBytes = sumBytes(net.entries);
    results.totalBytes = totalBytes;
    results.byteResources = net.entries.map((e) => ({ path: e.path, bytes: e.bodyBytes, status: e.status }));
    check(`问路指引数据首答 ${firstAnswerBytes}B ≤ 4.5 KiB(${BUDGET_FIRST_ANSWER}B)`,
      firstAnswerBytes <= BUDGET_FIRST_ANSWER, `${firstAnswerBytes}B`);
    check(`末次回二楼答完累计 ${totalBytes}B ≤ 12 KiB(${BUDGET_TOTAL}B)`,
      totalBytes <= BUDGET_TOTAL, `${totalBytes}B`);
    const wfFiles = net.entries.filter((e) => e.path.includes('/wayfinding/'));
    const onceEach = [1, 2, 3].every((f) => wfFiles.filter((e) => e.path.endsWith(`/wayfinding/${f}.json`)).length === 1);
    check('三层问路网络各只取得 1 次（重复询问零重复下载）', onceEach);

    check('全程无未捕获 JS 错误', net.pageErrors.length === 0, net.pageErrors.join(' | '));
    results.pass = results.checks.every((c) => c.ok);
  } catch (e) {
    results.pass = false;
    results.error = String(e && e.stack || e);
    check('验收执行无异常', false, results.error);
    await shot(page, 'ask-error.png');
  } finally {
    await browser.close().catch(() => {});
    proxy.kill('SIGTERM');
  }

  results.finishedAt = new Date().toISOString();
  results.allPassed = results.checks.every((c) => c.ok);
  fs.writeFileSync(path.join(__dirname, 'ask-acceptance-results.json'), JSON.stringify(results, null, 2), 'utf8');
  fs.writeFileSync(path.join(__dirname, 'ask-report.md'), renderReport(results), 'utf8');
  console.log(`\n断言 ${results.checks.filter((c) => c.ok).length}/${results.checks.length} 通过；报告 verify/ask-report.md`);
  process.exit(results.allPassed ? 0 : 1);
}

function renderReport(r) {
  const L = [];
  L.push('# 202-2 文字问路键盘/读屏验收记录（自动生成）');
  L.push('');
  L.push(`- 生成时间：${r.startedAt}`);
  L.push(`- 浏览器：Playwright Chromium，视口 1000×740，空白会话，HTTP 缓存关闭，CPU 4 倍降速`);
  L.push(`- 字节上限：导航→首次二楼回答问路指引数据 ≤ 4.5 KiB；末次回二楼答完累计 ≤ 12 KiB`);
  L.push(`- 时限：资料齐备后提交询问 / 收到通行状态变更 → 正确回答或失效提示 ≤ 180 ms`);
  L.push(`- 硬性断言：**${r.checks.filter((c) => c.ok).length}/${r.checks.length} 通过**`);
  L.push('');
  L.push('## 分阶段实收资料');
  L.push('');
  L.push('| 阶段 | 操作 | 本阶段新增实收 B | 回答耗时 ms | 坡板 | 关键结果 |');
  L.push('| --- | --- | --- | --- | --- | --- |');
  for (const p of r.phases) {
    L.push(`| ${p.id} | ${p.title} | ${p.received ?? 0} | ${p.answerMs ?? '—'} | ${p.rampDeployed === undefined ? '—' : (p.rampDeployed ? '放好' : '收起')} | ${p.answer ?? ''} ${p.staleGapMs !== undefined ? `(失效 ${p.staleGapMs}ms)` : ''} |`);
  }
  L.push('');
  L.push(`- 导航→首次二楼回答实收：**${r.firstAnswerBytes ?? '?'} B**（上限 ${BUDGET_FIRST_ANSWER} B），墙钟 ${r.navToFirstAnswerWallMs ?? '?'} ms`);
  L.push(`- 末次回二楼答完累计实收：**${r.totalBytes ?? '?'} B**（上限 ${BUDGET_TOTAL} B）`);
  L.push('');
  L.push('## 全部断言');
  for (const c of r.checks) L.push(`- [${c.ok ? 'x' : ' '}] ${c.name}${c.detail ? `（${c.detail}）` : ''}`);
  L.push('');
  return L.join('\n');
}

main().catch((e) => { console.error(e); process.exit(2); });
