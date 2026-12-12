#!/usr/bin/env node
/**
 * 验收用静态站点 + 时序控制代理（仅 Node 标准库，无需依赖）。
 *
 * 模拟题目要求的“同一静态站点地址先原批次、再公布封闭批次”，并可注入：
 *   - delay  ：匹配 URL 子串的响应延迟 N ms（模拟新二楼资料迟到约 2 秒）
 *   - hold   ：挂起匹配响应，直到 /__ctrl/release（模拟旧二楼资料迟到）
 *   - switch ：切换 /data/current.json 的虚拟来源批次（open/closed）
 *
 * 同时记录每个数据响应的实际字节与耗时，供 verify/run-acceptance.cjs 核对字节上限。
 *
 * 用法：node verify/test-proxy.cjs [--port=8099] [--root=dist]
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const port = Number((args.find((a) => a.startsWith('--port=')) || '--port=8099').split('=')[1]);
const rootArg = (args.find((a) => a.startsWith('--root=')) || '--root=dist').split('=')[1];
const ROOT = path.resolve(process.cwd(), rootArg);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const state = {
  mode: 'open',
  delays: [], // {id, match, ms, once, used}
  holds: [], // {id, match, resolve}
  requests: [],
  seq: 0,
  // 202-2：二楼活动坡板公布状态，初始放好（与问路单初始状态一致）。
  ramp: { deployed: true, updatedAt: null, events: [] },
};

function logEntry(e) {
  state.requests.push(e);
  if (state.requests.length > 500) state.requests.shift();
  return e;
}

function json(res, obj, status = 200) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });
}

function rulesFor(pathname) {
  const delays = state.delays.filter((d) => pathname.includes(d.match) && !(d.once && d.used));
  const holds = state.holds.filter((h) => pathname.includes(h.match));
  return { delays, holds };
}

async function maybeApplyRules(pathname, entry) {
  const { delays, holds } = rulesFor(pathname);
  for (const d of delays) {
    d.used = true;
    entry.delayedMs = d.ms;
    await new Promise((r) => setTimeout(r, d.ms));
  }
  for (const h of holds) {
    entry.held = true;
    entry.holdId = h.id;
    entry.holdStartedAt = process.hrtime.bigint();
    await new Promise((resolve) => { h.resolve = resolve; });
    entry.heldMs = Number(process.hrtime.bigint() - entry.holdStartedAt) / 1e6;
  }
}

function serveFile(req, res, urlPath, entry) {
  let rel = decodeURIComponent(urlPath.split('?')[0]).replace(/^\/+/, '');
  if (rel === '') rel = 'index.html';
  const target = path.join(ROOT, rel);
  if (!target.startsWith(ROOT)) {
    res.writeHead(403); return res.end('forbidden');
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found: ' + rel);
      entry.status = 404; entry.durMs = Number(process.hrtime.bigint() - entry.startHr) / 1e6;
      return;
    }
    fs.readFile(target, (e, buf) => {
      if (e) { res.writeHead(500); return res.end('read error'); }
      const ext = path.extname(target).toLowerCase();
      const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': buf.length };
      if (rel.startsWith('data/')) headers['Cache-Control'] = 'no-store';
      res.writeHead(200, headers);
      res.end(buf);
      entry.status = 200;
      entry.bytes = buf.length;
      entry.durMs = Number(process.hrtime.bigint() - entry.startHr) / 1e6;
    });
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = u.pathname;
  const entry = logEntry({
    id: ++state.seq, method: req.method, path: pathname, url: req.url,
    startWall: Date.now(), startHr: process.hrtime.bigint(),
  });

  // ---- 控制面 ----
  if (pathname === '/__ctrl/state' && req.method === 'GET') {
    return json(res, { mode: state.mode, delays: state.delays.map(({ resolve, ...d }) => d), holds: state.holds.map((h) => ({ id: h.id, match: h.match })), requestCount: state.requests.length });
  }
  if (pathname === '/__ctrl/requests' && req.method === 'GET') {
    return json(res, state.requests.map(({ startHr, holdStartedAt, ...e }) => e));
  }
  if (pathname === '/__ctrl/reset' && req.method === 'POST') {
    state.delays = []; state.holds = []; state.requests = []; state.mode = 'open';
    state.ramp = { deployed: true, updatedAt: null, events: [] };
    return json(res, { ok: true });
  }
  if (pathname === '/__ctrl/ramp' && req.method === 'POST') {
    const body = await readBody(req);
    if (typeof body.rampDeployed !== 'boolean') return json(res, { error: 'rampDeployed 必须为布尔值' }, 400);
    const at = new Date().toISOString();
    state.ramp.deployed = body.rampDeployed;
    state.ramp.updatedAt = at;
    state.ramp.events.push({ at, rampDeployed: body.rampDeployed });
    return json(res, { ok: true, ramp: state.ramp });
  }
  // 观众端只读坡板状态（与 server.py 的 GET /api/ramp 同形，no-store；保持精简以省字节）。
  if (pathname === '/api/ramp' && req.method === 'GET') {
    entry.status = 200;
    return json(res, {
      rampDeployed: state.ramp.deployed,
      updatedAt: state.ramp.updatedAt,
      source: 'duty',
    });
  }
  if (pathname === '/__ctrl/switch' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.mode === 'open' || body.mode === 'closed') state.mode = body.mode;
    return json(res, { ok: true, mode: state.mode });
  }
  if (pathname === '/__ctrl/delay' && req.method === 'POST') {
    const body = await readBody(req);
    state.delays.push({ id: `d${state.seq}-${state.delays.length}`, match: String(body.match || ''), ms: Number(body.ms || 0), once: body.once !== false, used: false });
    return json(res, { ok: true, delays: state.delays.map(({ resolve, ...d }) => d) });
  }
  if (pathname === '/__ctrl/hold' && req.method === 'POST') {
    const body = await readBody(req);
    const h = { id: `h${state.seq}-${state.holds.length}`, match: String(body.match || ''), resolve: null };
    state.holds.push(h);
    return json(res, { ok: true, hold: { id: h.id, match: h.match } });
  }
  if (pathname === '/__ctrl/release' && req.method === 'POST') {
    const body = await readBody(req);
    const target = body.match ? state.holds.filter((h) => h.match.includes(body.match) || body.match.includes(h.match)) : state.holds;
    for (const h of target) { if (h.resolve) h.resolve(); }
    state.holds = state.holds.filter((h) => !target.includes(h));
    return json(res, { ok: true, released: target.length, remainingHolds: state.holds.length });
  }

  // ---- 虚拟当前指针：同一地址按模式提供 open/closed 的 pointer.json ----
  if (pathname === '/data/current.json') {
    const pointerPath = path.join(ROOT, 'data', state.mode, 'pointer.json');
    await maybeApplyRules(pathname, entry);
    fs.readFile(pointerPath, (err, buf) => {
      if (err) { res.writeHead(500); return res.end('pointer missing'); }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
      res.end(buf);
      entry.status = 200; entry.bytes = buf.length;
      entry.durMs = Number(process.hrtime.bigint() - entry.startHr) / 1e6;
      entry.servedAs = `${state.mode}/pointer.json`;
    });
    return;
  }

  // ---- 其余静态资源（先应用延迟/挂起规则） ----
  try {
    await maybeApplyRules(pathname, entry);
  } catch (e) {
    return json(res, { error: String(e) }, 500);
  }
  serveFile(req, res, pathname, entry);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`PROXY_READY http://127.0.0.1:${port} root=${ROOT} mode=${state.mode}`);
});

function shutdown() { server.close(() => process.exit(0)); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
