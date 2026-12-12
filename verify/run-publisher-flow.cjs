#!/usr/bin/env node
/**
 * 值班发布端 + server.py 发布 API + 问路单/观察窗 端到端验收。
 * 自行启动 python3 server.py（8090），跑完关闭。输出 verify/publisher-results.json。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const SHOT_DIR = path.join(__dirname, 'shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const PORT = 8090;
const BASE = `http://127.0.0.1:${PORT}`;
const PY = fs.existsSync('/opt/python-3.12/bin/python3') ? '/opt/python-3.12/bin/python3' : 'python3';

function loadPlaywright() {
  try { return require('playwright'); } catch { /* */ }
  try { return require('/opt/node-22/lib/node_modules/playwright'); } catch { /* */ }
  return createRequire('/opt/node-22/lib/node_modules/')('playwright');
}
const { chromium } = loadPlaywright();
const results = { checks: [], sheets: [] };
function check(name, ok, detail = '') {
  results.checks.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`${BASE}/api/state`); return; } catch { await sleep(250); }
  }
  throw new Error('server.py did not start');
}

async function api(path0, opts) {
  const res = await fetch(`${BASE}${path0}`, opts);
  let body = null;
  try { body = await res.json(); } catch { /* */ }
  return { status: res.status, body };
}

async function main() {
  const server = spawn(PY, ['server.py', '--host', '127.0.0.1', '--port', String(PORT), '--root', 'dist'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
  });
  await waitServer();

  // ---- API 边界 ----
  const noAuth = await api('/api/handover');
  check('交接台账未登录返回 401（内部信息不向匿名访客开放）', noAuth.status === 401, `status=${noAuth.status}`);
  const badLogin = await api('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'duty', password: 'wrong' }) });
  check('错误口令登录被拒', badLogin.status === 401 && badLogin.body.ok === false, `status=${badLogin.status}`);
  const login = await api('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'duty', password: 'Duty@2026' }) });
  check('测试账号 duty / Duty@2026 登录成功并取得令牌', login.status === 200 && !!login.body.token, JSON.stringify(login.body).slice(0, 80));
  const token = login.body.token;
  // 幂等：先把服务器指针重置为原批次，避免上一次运行留在 closed。
  const resetOpen = await api('/api/publish', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ batch: 'open' }) });
  check('测试前重置发布指针为 open', resetOpen.status === 200 && resetOpen.body.current?.batch === 'open');
  const handover = await api('/api/handover', { headers: { Authorization: `Bearer ${token}` } });
  check('登录后可读取完整交接台账（含 4 张图纸审定记录）', handover.status === 200 && Array.isArray(handover.body.drawings) && handover.body.drawings.length === 4, `drawings=${handover.body?.drawings?.length}`);
  const closedDrawing = handover.body.drawings.find((d) => d.floor === 2 && d.revision === 'closed');
  check('台账记录封闭二楼新主线 detour 与被剔除的旧 main/staff 元素',
    closedDrawing.routesIncluded.some((r) => r.id === 'detour') &&
    closedDrawing.rejected.some((r) => r.id === 'main' && r.reason === 'route-not-approved') &&
    closedDrawing.rejected.some((r) => r.label === '馆内测绘参考' && r.reason === 'referenced-legend-not-approved'),
    JSON.stringify(closedDrawing.rejected.map((r) => `${r.label || r.id}:${r.reason}`)));

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1000, height: 740 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  try {
    // ---- 发布端登录与仪表盘 ----
    await page.goto(`${BASE}/publisher.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-test-account]', { timeout: 8000 });
    await page.fill('input[type="password"]', 'Duty@2026');
    await page.click('.login-form .btn-primary');
    await page.waitForSelector('[data-app="publisher-ready"]', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('[data-pub-batch]')?.getAttribute('data-pub-batch') === 'open', null, { timeout: 10000 });
    const seqText = (await page.textContent('[data-pub-seq]'))?.trim();
    const batchText = (await page.textContent('[data-pub-batch]'))?.trim();
    check('发布端登录后显示当前原批次 open / seq=1', seqText === '1', `seq=${seqText} batch=${batchText}`);
    await page.screenshot({ path: path.join(SHOT_DIR, 'pub-01-open-dashboard.png'), fullPage: true });

    // 审定台账 UI（切到 2-closed 标签）
    await page.click('[data-audit-tab="2-closed"]');
    await page.waitForSelector('[data-audit-route="detour"]', { timeout: 10000 });
    const auditLeakShown = await page.$('[data-audit-reject-marker="馆内测绘参考"]');
    check('发布端台账展示封闭图 detour 纳入与未批准标记剔除原因', !!auditLeakShown);
    await page.screenshot({ path: path.join(SHOT_DIR, 'pub-02-audit-closed.png'), fullPage: true });

    // ---- 值班员确认封闭并签发 ----
    await page.click('#publish-closed');
    await page.waitForSelector('[data-pub-message].ok', { timeout: 8000 });
    const msg = await page.textContent('[data-pub-message]');
    check('点击“确认二楼封闭·签发封闭批次”后显示成功', msg.includes('已签发') && msg.includes('closed'), msg.slice(0, 120));
    await page.waitForFunction(() => document.querySelector('[data-pub-batch]')?.getAttribute('data-pub-batch') === 'closed', null, { timeout: 10000 });
    const stateAfter = await api('/api/state');
    check('服务器 current.json 已切换为 closed seq=2', stateAfter.body.current.batch === 'closed' && stateAfter.body.current.seq === 2);
    await page.screenshot({ path: path.join(SHOT_DIR, 'pub-03-closed-published.png'), fullPage: true });

    // ---- 公众屏在服务器已切批后全新打开（深链直接以二楼为主图）----
    const viewer = await context.newPage();
    const vErrors = [];
    viewer.on('pageerror', (e) => vErrors.push(String(e)));
    await viewer.goto(`${BASE}/?floor=2`, { waitUntil: 'domcontentloaded' });
    await viewer.waitForSelector('[data-app="ready"]', { timeout: 8000 });
    // 服务端无延迟，临时指引可能很短；最终必须到 closed 新图
    await viewer.waitForSelector('.map-panel[data-floor="2"] svg[data-revision="closed"]', { timeout: 8000 });
    const closedOk = await viewer.evaluate(() => {
      const svg = document.querySelector('.map-panel[data-floor="2"] svg[data-revision="closed"]');
      return {
        detour: !!svg.querySelector('[data-route="detour"]'),
        newExit: !!svg.querySelector('[data-exit="改走东口"]'),
        oldExit: !!svg.querySelector('[data-exit="东口"]'),
        leaks: ['馆内值班', '馆内交接点', '馆内交班门', '馆内测绘参考', 'staff-mark', 'aa1b69'].filter((t) => document.documentElement.innerHTML.includes(t)),
      };
    });
    check('Docker/server 路径下公众页加载封闭批次并出全新二楼图', closedOk.detour && closedOk.newExit && !closedOk.oldExit && closedOk.leaks.length === 0, JSON.stringify(closedOk));
    await viewer.screenshot({ path: path.join(SHOT_DIR, 'pub-04-viewer-closed.png'), fullPage: true });

    // 观察窗交互：点窗口 1 后 viewBox 变为裁切坐标
    await viewer.click('.map-panel-primary .win-btn[data-window="1"]');
    await viewer.waitForTimeout(120);
    const vb = await viewer.getAttribute('.map-panel-primary svg', 'data-view');
    check('观察窗 0-6 可切换裁切视图（窗1=70,45,290,140）', vb === '70,45,290,140', `view=${vb}`);
    await viewer.click('.map-panel-primary .win-btn[data-window="full"]');

    // ---- 202-2 坡板发布 API 边界 ----
    const rampAnonGet = await api('/api/ramp');
    check('坡板状态 GET /api/ramp 免登录可读（观众端只读）',
      rampAnonGet.status === 200 && rampAnonGet.body.rampDeployed === true, JSON.stringify(rampAnonGet.body));
    const rampAnonPost = await api('/api/ramp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rampDeployed: false }) });
    check('未登录 POST /api/ramp 返回 401', rampAnonPost.status === 401, `status=${rampAnonPost.status}`);
    const rampRetract = await api('/api/ramp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ rampDeployed: false }) });
    check('值班令牌可公布坡板收起', rampRetract.status === 200 && rampRetract.body.rampDeployed === false);
    const rampBad = await api('/api/ramp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ rampDeployed: 'yes' }) });
    check('坡板 API 拒绝非布尔参数', rampBad.status === 400, `status=${rampBad.status}`);
    const rampDeploy = await api('/api/ramp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ rampDeployed: true }) });
    check('值班令牌可公布坡板放好（验收前复位）', rampDeploy.status === 200 && rampDeploy.body.rampDeployed === true);

    // ---- 202-2 文字问路：七份问路单（与 wayfinding-networks.json scenarios 同序）----
    const wf = await context.newPage();
    await wf.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await wf.waitForSelector('[data-app="ready"]');
    await wf.waitForSelector('[data-ask-entry]', { timeout: 8000 });
    const expected = [
      { floor: 2, room: '2-1', mode: 'step-free', width: '80', ramp: true, exit: '西侧无阶出口', steps: ['从展厅侧进入短通道', '沿坡道前往西侧无阶出口'] },
      { floor: 2, room: '2-1', mode: 'step-free', width: '90', ramp: true, exit: '东侧无阶出口', steps: ['到临时围挡前右转', '沿公共通道到东侧无阶出口'] },
      { floor: 2, room: '2-1', mode: 'step-free', width: '80', ramp: false, exit: '东侧无阶出口', steps: ['到临时围挡前右转', '沿公共通道到东侧无阶出口'] },
      { floor: 2, room: '2-1', mode: 'step-free', width: '100', ramp: false, exit: null, steps: [] },
      { floor: 1, room: '1-1', mode: 'walk', width: null, ramp: false, exit: '东口', steps: ['从普通通道前往东口'] },
      { floor: 3, room: '3-71', mode: 'step-free', width: '95', ramp: false, exit: '东侧无阶出口', steps: ['沿下方通道向东', '沿公共通道到东侧无阶出口'] },
      { floor: 2, room: '2-1', mode: 'step-free', width: '80', ramp: true, exit: '西侧无阶出口', steps: ['从展厅侧进入短通道', '沿坡道前往西侧无阶出口'] },
    ];
    for (let i = 0; i < expected.length; i += 1) {
      const e = expected[i];
      await api('/api/ramp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ rampDeployed: e.ramp }) });
      await wf.selectOption('#ask-floor', String(e.floor));
      await wf.waitForFunction((f) => window.__ASK__?.getState().floors[f] !== undefined, e.floor);
      await wf.selectOption('#ask-room', e.room.split('-')[1]);
      await wf.check(e.mode === 'walk' ? '#ask-mode-walk' : '#ask-mode-step-free');
      if (e.width !== null) await wf.fill('#ask-width', e.width);
      await wf.click('#ask-submit');
      await wf.waitForFunction((idx) => {
        const art = document.querySelector('#ask-answer');
        return art && art.getAttribute('data-has-answer') === 'true' &&
          Number(art.getAttribute('data-answer-seq')) === idx + 1;
      }, i, { timeout: 8000 });
      await wf.waitForTimeout(40);
      const info = await wf.evaluate(() => {
        const art = document.querySelector('#ask-answer');
        return {
          result: art.getAttribute('data-result'),
          title: art.querySelector('[data-answer-title]')?.textContent ?? '',
          exit: art.querySelector('[data-answer-exit]')?.getAttribute('data-answer-exit') ?? null,
          steps: [...art.querySelectorAll('[data-step-text], .ask-step-text')].map((n) => n.textContent),
          noRoute: art.querySelector('[data-no-route]')?.textContent ?? null,
        };
      });
      results.sheets.push({ case: i + 1, expected: e, info });
      if (e.exit === null) {
        check(`问路单 ${i + 1} 无合适路线并提示联系前台`, info.result === 'none' && info.noRoute.includes('联系前台'), JSON.stringify(info));
      } else {
        const okSteps = e.steps.every((s) => info.steps.some((got) => got.includes(s)));
        check(`问路单 ${i + 1} ${e.floor}楼 ${e.room} 出口=${e.exit} 且步骤正确`,
          info.result === 'ok' && info.exit === e.exit && okSteps, JSON.stringify(info));
      }
    }
    await wf.screenshot({ path: path.join(SHOT_DIR, 'pub-05-ask-entry.png'), fullPage: true });
    check('所有页面无未捕获 JS 错误', errors.length === 0 && vErrors.length === 0, [...errors, ...vErrors].join(' | '));
    results.pass = results.checks.every((c) => c.ok);
  } catch (e) {
    results.pass = false;
    results.error = String(e && e.stack || e);
    check('发布端流程执行无异常', false, results.error);
    await page.screenshot({ path: path.join(SHOT_DIR, 'pub-error.png'), fullPage: true }).catch(() => {});
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }

  fs.writeFileSync(path.join(__dirname, 'publisher-results.json'), JSON.stringify(results, null, 2), 'utf8');
  console.log(`\n发布端验收断言 ${results.checks.filter((c) => c.ok).length}/${results.checks.length} 通过`);
  process.exit(results.pass ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(2); });
