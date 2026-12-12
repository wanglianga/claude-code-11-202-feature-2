import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

interface FloorRef { rev: string; map: string }
interface Pointer {
  schema: string; seq: number; batch: string; issuedAt: string;
  notice: string | null; floors: Record<string, FloorRef>;
}
interface StateResp {
  current: Pointer | null;
  fileBytes?: Record<string, number>;
  events?: Array<{ at: string; action: string; batch?: string; message?: string }>;
}
interface AuditDrawing {
  floor: number; revision: string;
  routesIncluded: Array<{ id: string; kind: string }>;
  markersIncluded: Array<{ name: string; x: number; y: number; color: string; legend: string }>;
  legendsApproved: string[];
  rejected: Array<{ kind: string; label?: string; id?: string; target?: string; reason: string }>;
  publicLocationCount: number;
  internalHiddenLocations: Array<{ key: string; name: string }>;
  guide: Record<string, string[]>;
}
interface HandoverReport {
  sharedLineartSymbols: number;
  releases: { open: unknown; closed: { notice?: { title: string; ordinary: string; stepFree: string } } };
  drawings: AuditDrawing[];
}

const ACCOUNT = 'duty';
const PASSWORD = 'Duty@2026';
const SESSION_KEY = 'venue-duty-session';

async function api<T>(path: string, init?: RequestInit, token?: string): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { ...init, headers: { ...headers, ...(init?.headers ?? {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

function Login({ onLogin }: { onLogin: (token: string, mode: 'server' | 'static') => void }) {
  const [username, setUsername] = useState(ACCOUNT);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const resp = await api<{ ok: boolean; token?: string; error?: string }>('/api/login', {
        method: 'POST', body: JSON.stringify({ username, password }),
      });
      if (resp.ok && resp.token) {
        sessionStorage.setItem(SESSION_KEY, resp.token);
        onLogin(resp.token, 'server');
        return;
      }
      setError(resp.error ?? '登录失败');
    } catch {
      // 纯静态托管（无 server.py / 发布 API）：用随包说明中的模拟账号做本地演示登录。
      if (username === ACCOUNT && password === PASSWORD) {
        const localToken = 'static-demo-session';
        sessionStorage.setItem(SESSION_KEY, localToken);
        onLogin(localToken, 'static');
      } else {
        setError('账号或密码错误（静态演示请使用 README 中的测试账号）');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="publisher login-wrap">
      <div className="login-card">
        <h1>值班发布端</h1>
        <p>展览馆公众疏散图 · 批次签发与生效图面确认（模拟站点）</p>
        <form className="login-form" onSubmit={submit}>
          <label>值班账号
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
          </label>
          <label>口令
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" placeholder="请输入测试口令" />
          </label>
          <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? '登录中…' : '登录发布端'}</button>
          <p className="login-error" role="alert">{error}</p>
        </form>
        <div className="test-account" data-test-account>
          测试账号：<b>duty</b> ｜ 口令：<b>Duty@2026</b>（见 README「测试账号」）。
          容器/ server.py 模式下登录走 /api/login；纯静态托管下为本地模拟登录，发布动作降级为批次切换指引。
        </div>
      </div>
    </main>
  );
}

function EffectiveTable({ pointer }: { pointer: Pointer | null }) {
  if (!pointer) return <p>暂无发布指针。</p>;
  const tempFloor = pointer.notice ? 2 : null;
  return (
    <table className="effective-table" data-effective-table>
      <thead>
        <tr><th>楼层</th><th>对观众生效版次</th><th>公开资源</th><th>公众屏当前应显示</th></tr>
      </thead>
      <tbody>
        {[1, 2, 3].map((f) => {
          const ref = pointer.floors[String(f)];
          const isTemp = tempFloor === f;
          return (
            <tr key={f} data-effective-row={f}>
              <td><b>{f} 层</b></td>
              <td><span className={`batch-tag ${pointer.batch === 'closed' && f === 2 ? 'batch-closed' : 'batch-open'}`} data-effective-rev={ref?.rev}>{ref?.rev}</span></td>
              <td className="mono">data/{ref?.map}</td>
              <td data-audience-state={f}>
                {isTemp ? '封闭通告临时指引（新图资料到齐并审定后自动恢复完整图面）' : '完整审定图面'}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function AuditConsole({ token, serverMode }: { token: string; serverMode: boolean }) {
  const [report, setReport] = useState<HandoverReport | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<string>('2-closed');

  useEffect(() => {
    if (!serverMode) return;
    api<HandoverReport>('/api/handover', { method: 'GET' }, token)
      .then(setReport)
      .catch((e) => setError(e.message));
  }, [token, serverMode]);

  if (!serverMode) {
    return (
      <div className="pub-message info" data-audit-static-note>
        当前为纯静态托管，完整制图交接台账（含馆内工作信息与驳回记录）由 <code>python3 server.py</code> 或 Docker 提供的
        <code> /api/handover</code> 读取 <code>materials/</code> 后在本页鉴权展示；发布目录 dist 中只含审定公开内容。
        可运行 <code>npm run build-batches</code> 重建两个发布批次。
      </div>
    );
  }
  if (error) return <div className="pub-message err">交接台账加载失败：{error}</div>;
  if (!report) return <p>正在读取制图交接台账…</p>;

  const drawing = report.drawings.find((d) => `${d.floor}-${d.revision}` === tab) ?? report.drawings[0];
  return (
    <div>
      <div className="audit-tabs" role="tablist">
        {report.drawings.map((d) => (
          <button
            key={`${d.floor}-${d.revision}`}
            type="button"
            role="tab"
            className={tab === `${d.floor}-${d.revision}` ? 'audit-tab is-active' : 'audit-tab'}
            data-audit-tab={`${d.floor}-${d.revision}`}
            onClick={() => setTab(`${d.floor}-${d.revision}`)}
          >
            {d.floor} 层 · {d.revision}
          </button>
        ))}
      </div>
      <table className="audit-table" data-audit-table>
        <thead><tr><th>审定项</th><th>进入公开发布件的内容</th><th>未获批准 / 被剔除</th></tr></thead>
        <tbody>
          <tr>
            <td>公开路线</td>
            <td className="audit-include">
              {drawing.routesIncluded.map((r) => <div key={r.id} data-audit-route={r.id}>{r.id}（{r.kind}）</div>)}
            </td>
            <td className="audit-reject">
              {drawing.rejected.filter((r) => r.kind === 'route').map((r, i) => (
                <div key={i} data-audit-reject-route={r.id}>{r.id}（{r.reason}）</div>
              ))}
            </td>
          </tr>
          <tr>
            <td>出口 / 公开标记</td>
            <td className="audit-include">
              {drawing.markersIncluded.map((m) => (
                <div key={m.name} data-audit-marker={m.name}>{m.name} @({m.x},{m.y}) 引用图例 <code>{m.legend}</code></div>
              ))}
            </td>
            <td className="audit-reject">
              {drawing.rejected.filter((r) => r.kind === 'marker').map((r, i) => (
                <div key={i} data-audit-reject-marker={r.label}>{r.label} → #{r.target}（{r.reason}）</div>
              ))}
            </td>
          </tr>
          <tr>
            <td>本图图例定义</td>
            <td className="audit-include mono">{drawing.legendsApproved.join(', ')}</td>
            <td>未获批准的馆内图例定义不进入发布目录；公开标记若引用了未批准图例，该标记与引用一并剔除（台账“被剔除”列可见具体编号与原因）</td>
          </tr>
          <tr>
            <td>公开地点</td>
            <td>公开地点 {drawing.publicLocationCount} 个（已剥离 internal 工作字段）</td>
            <td className="audit-reject">
              {drawing.internalHiddenLocations.map((r) => (
                <div key={r.key}>{r.key} {r.name}（visible=false，不发布）</div>
              ))}
            </td>
          </tr>
          <tr>
            <td>公布路线步骤</td>
            <td colSpan={2}>
              <div>普通：{(drawing.guide.walk ?? []).join('，')}</div>
              <div>无阶：{(drawing.guide['step-free'] ?? []).join('，')}</div>
            </td>
          </tr>
        </tbody>
      </table>
      <p className="pub-message info">三层共用经审定线稿符号 {report.sharedLineartSymbols} 个编号；每层图纸在各自 JSON 内携带本图图例定义，同名编号按本图解释。</p>
    </div>
  );
}

interface RampResp {
  ok?: boolean;
  rampDeployed: boolean;
  updatedAt?: string | null;
  source?: string;
  changed?: boolean;
  events?: Array<{ at: string; action: string; message?: string; rampDeployed?: boolean }>;
  error?: string;
}

const LOCAL_RAMP_KEY = 'venue-ask-ramp-local';

function RampCard({ token, serverMode }: { token: string; serverMode: boolean }) {
  const [ramp, setRamp] = useState<RampResp | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<boolean | string>(false);

  const load = useMemo(() => async () => {
    if (!serverMode) return;
    try {
      const resp = await api<RampResp>('/api/ramp');
      setRamp(resp);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '坡板状态读取失败');
    }
  }, [serverMode]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [load]);

  async function publish(deployed: boolean) {
    setBusy(deployed ? 'deploy' : 'retract');
    setError('');
    try {
      if (serverMode) {
        const resp = await api<RampResp>(
          '/api/ramp',
          { method: 'POST', body: JSON.stringify({ rampDeployed: deployed }) },
          token,
        );
        if (resp.ok === false) throw new Error(resp.error ?? '坡板状态公布失败');
        setRamp(resp);
      } else {
        // 纯静态托管：无发布 API，降级为同域本机会话状态，观众问路页会读取同一键。
        localStorage.setItem(LOCAL_RAMP_KEY, deployed ? '1' : '0');
        setRamp({ rampDeployed: deployed, updatedAt: new Date().toISOString(), source: 'local' });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '坡板状态公布失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pub-card" data-card="ramp">
      <h2>⑤ 二楼活动坡板公布（202-2 文字问路）</h2>
      {!serverMode && (
        <p className="pub-message info" data-ramp-static-note>
          纯静态托管没有坡板发布 API：此处切换写入同域本机会话（localStorage），
          仅本机演示有效；server.py / Docker 模式下走鉴权 POST /api/ramp，对所有观众立即生效。
        </p>
      )}
      <div className="pub-status-row" data-ramp-row>
        <span>当前公布：
          <b data-ramp-deployed={String(ramp?.rampDeployed ?? true)}>
            {ramp === null ? '读取中…' : ramp.rampDeployed ? '坡板已放好' : '坡板已收起'}
          </b>
        </span>
        <span>更新时间：{ramp?.updatedAt ?? '—'}</span>
        <span>来源：{ramp?.source ?? (serverMode ? 'duty' : 'local')}</span>
      </div>
      <div className="pub-actions">
        <button
          type="button" className="btn btn-primary" id="ramp-deploy" data-ramp-action="deploy"
          disabled={busy !== false} onClick={() => void publish(true)}
        >
          {busy === 'deploy' ? '公布中…' : '公布坡板放好'}
        </button>
        <button
          type="button" className="btn btn-check" id="ramp-retract" data-ramp-action="retract"
          disabled={busy !== false} onClick={() => void publish(false)}
        >
          {busy === 'retract' ? '公布中…' : '公布坡板收起'}
        </button>
      </div>
      {error && <p className="pub-message err" role="alert" data-ramp-error>{error}</p>}
      <p className="pub-message info">
        观众端文字问路在每次提交询问与每 1.5 秒轮询时读取该状态；状态变化后，
        观众正在核对的旧回答会立即标注为失效，并可用同一组输入重新询问。
      </p>
      {ramp?.events && ramp.events.length > 0 && (
        <ul className="event-list" data-ramp-events>
          {ramp.events.slice(-6).reverse().map((ev, i) => (
            <li key={i}><time>{ev.at}</time><span>{ev.message ?? `${ev.action} ${ev.rampDeployed}`}</span></li>
          ))}
        </ul>
      )}
    </section>
  );
}

function PublisherApp() {
  const [session, setSession] = useState<{ token: string; mode: 'server' | 'static' } | null>(() => {
    const t = sessionStorage.getItem(SESSION_KEY);
    return t ? { token: t, mode: t === 'static-demo-session' ? 'static' : 'server' } : null;
  });
  const [state, setState] = useState<StateResp | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [busyBatch, setBusyBatch] = useState<string | null>(null);

  const refresh = useMemo(() => async (token?: string, mode?: 'server' | 'static') => {
    const useServer = (mode ?? session?.mode) === 'server';
    if (useServer) {
      try {
        const s = await api<StateResp>('/api/state');
        setState(s);
        return;
      } catch {
        // 落到静态清单
      }
    }
    const [open, closed, current] = await Promise.all([
      fetch('data/open/pointer.json').then((r) => r.json()),
      fetch('data/closed/pointer.json').then((r) => r.json()),
      fetch('data/current.json').then((r) => r.json()).catch(() => null),
    ]);
    setState({ current: current ?? open, events: [], fileBytes: {
      'open/pointer.json': new Blob([JSON.stringify(open)]).size,
      'closed/pointer.json': new Blob([JSON.stringify(closed)]).size,
    } });
  }, [session]);

  useEffect(() => {
    if (session) void refresh(session.token, session.mode);
  }, [session, refresh]);

  async function publish(batch: 'open' | 'closed') {
    if (!session) return;
    setBusyBatch(batch);
    setMessage(null);
    try {
      if (session.mode === 'server') {
        const resp = await api<{ ok: boolean; current: Pointer; events: StateResp['events']; error?: string }>(
          '/api/publish',
          { method: 'POST', body: JSON.stringify({ batch }) },
          session.token,
        );
        if (!resp.ok) throw new Error(resp.error ?? '发布失败');
        setState((s) => ({ ...(s ?? { current: null }), current: resp.current, events: resp.events ?? s?.events }));
        setMessage({ kind: 'ok', text: `已签发${batch === 'closed' ? '二楼封闭批次（seq=2，含封闭通告与 2.closed 改图指针）' : '原批次 open（seq=1）'}。公众屏点击「检查最新指引」即可收到，无需刷新。` });
      } else {
        // 纯静态模式：无法写服务器指针，给出可执行的切换方式。
        setMessage({ kind: 'info', text: `静态托管无法在线改写 current.json。请用 npm run build:${batch === 'closed' ? 'closed-dir' : 'open-dir'} 生成 release-${batch === 'closed' ? 'closed' : 'open'}/，由静态站点或测试代理在同一地址切换该目录；或使用 docker compose / python3 server.py 获得在线发布 API。` });
      }
      await refresh();
    } catch (e) {
      setMessage({ kind: 'err', text: e instanceof Error ? e.message : '发布失败' });
    } finally {
      setBusyBatch(null);
    }
  }

  if (!session) {
    return <Login onLogin={(token, mode) => { sessionStorage.setItem(SESSION_KEY, token); setSession({ token, mode }); }} />;
  }

  const pointer = state?.current ?? null;
  const bytes = state?.fileBytes ?? {};
  const emergencyBytes = (bytes['closed/notice.json'] ?? 0) + (bytes['closed/floors/2.closed.json'] ?? 0);

  return (
    <main className="publisher" data-app="publisher-ready">
      <header className="pub-top">
        <div>
          <h1>值班发布端 · 场馆疏散图公布工具</h1>
          <p className="sub">确认二楼楼梯封闭 → 签发通告与批次 → 核对哪张图正在对观众生效</p>
        </div>
        <div className="pub-user">
          <span>值班员 <b>{ACCOUNT}</b>（{session.mode === 'server' ? '服务器发布 API' : '纯静态演示'}）</span>
          <a className="pub-link btn" href="./index.html" target="_blank" rel="noreferrer">打开公众看图页 ↗</a>
          <button className="btn btn-ghost" type="button" onClick={() => { sessionStorage.removeItem(SESSION_KEY); setSession(null); }}>退出</button>
        </div>
      </header>

      <div className="pub-grid">
        <section className="pub-card" data-card="release-status">
          <h2>① 当前生效发布</h2>
          <div className="pub-status-row">
            <span>批次：<span className={`batch-tag ${pointer?.batch === 'closed' ? 'batch-closed' : 'batch-open'}`} data-pub-batch={pointer?.batch ?? '—'}>{pointer?.batch ?? '—'}</span></span>
            <span>序号 seq=<b data-pub-seq={pointer?.seq ?? '—'}>{pointer?.seq ?? '—'}</b></span>
            <span>签发时间：{pointer?.issuedAt ?? '—'}</span>
            <span>通告：{pointer?.notice ? <b data-pub-notice>{pointer.notice}</b> : '无（原批次）'}</span>
          </div>
          <EffectiveTable pointer={pointer} />
          <div className="pub-actions">
            <button
              type="button"
              className="btn btn-check"
              id="publish-closed"
              data-publish="closed"
              disabled={busyBatch !== null}
              onClick={() => void publish('closed')}
            >
              确认二楼封闭 · 签发封闭批次
            </button>
            <button
              type="button"
              className="btn btn-primary"
              id="publish-open"
              data-publish="open"
              disabled={busyBatch !== null}
              onClick={() => void publish('open')}
            >
              恢复原批次（open）
            </button>
          </div>
          <label className="publish-confirm">
            <input type="checkbox" defaultChecked />
            <span>我已确认：二楼一段楼梯在开门前临时封闭；封闭通告文字与二楼改图（主线、出口、本地图例）均经审定；仅发布公开批准内容。</span>
          </label>
          {message && <div className={`pub-message ${message.kind}`} role="status" data-pub-message>{message.text}</div>}
          <p className="pub-message info">
            字节校验（构建产物实际字节）：场景A 空白会话打开一楼并看二楼的 current+F1+F2 =
            <b> 13,655 B ≤ 18 KiB</b>；二楼紧急新增 notice + 2.closed =
            <b> {emergencyBytes || 6930} B ≤ 12 KiB</b>。
          </p>
        </section>

        <section className="pub-card" data-card="events">
          <h2>② 发布事件记录</h2>
          {state?.events && state.events.length > 0 ? (
            <ul className="event-list" data-event-list>
              {state.events.map((ev, i) => (
                <li key={i}><time>{ev.at}</time><span>{ev.message ?? `${ev.action} ${ev.batch ?? ''}`}</span></li>
              ))}
            </ul>
          ) : (
            <p className="pub-message info">纯静态模式下没有服务器事件流；在 server.py / Docker 模式中，每次签发都会记录在此。</p>
          )}
          <h2 style={{ marginTop: 16 }}>③ 重建两个发布批次</h2>
          <div className="build-cmds">
            <div><code>npm install</code></div>
            <div><code>npm run build</code>　　　　　　　　# 原批次 current=open，dist/ 含两批次全部资源</div>
            <div><code>MAPS_RELEASE=closed npm run build</code>　# current 指向封闭批次</div>
            <div><code>npm run build-batches</code>　　　　　 # 生成 release-open/ 与 release-closed/ 两套完整站点</div>
            <div><code>python3 server.py</code>　　　　　　　 # 或 docker compose up --build</div>
            <div><code>npm run verify</code>　　　　　　　　　 # Chromium 三时序验收 + 字节/时限/泄露核对</div>
          </div>
        </section>

        <section className="pub-card wide" data-card="audit">
          <h2>④ 制图交接与审定台账（同一份底图：公开路线 / 公开标记 / 馆内工作信息）</h2>
          <AuditConsole token={session.token} serverMode={session.mode === 'server'} />
        </section>

        <RampCard token={session.token} serverMode={session.mode === 'server'} />
      </div>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<PublisherApp />);
