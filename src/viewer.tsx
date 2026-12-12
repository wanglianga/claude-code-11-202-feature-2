import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { controller, useVenueState } from './app/releaseStore';
import { MapPanel } from './components/MapPanel';
import { AskEntry } from './components/AskEntry';
import { FLOOR_LABELS } from './app/views';
import './styles.css';

function initialQuery(): { floor: number; side: number | null } {
  const params = new URLSearchParams(window.location.search);
  const f = Number(params.get('floor') ?? params.get('primary') ?? '1');
  const sRaw = params.get('side') ?? params.get('other') ?? params.get('secondary');
  const s = sRaw === null || sRaw === '' ? null : Number(sRaw);
  return { floor: [1, 2, 3].includes(f) ? f : 1, side: s !== null && [1, 2, 3].includes(s) ? s : null };
}

function ViewerApp() {
  const state = useVenueState();
  const initial = useMemo(initialQuery, []);
  const [primaryFloor, setPrimaryFloor] = useState(initial.floor);
  const [secondaryFloor, setSecondaryFloor] = useState<number | null>(initial.side);

  useEffect(() => {
    void controller.bootstrap();
  }, []);

  if (!state.booted) {
    return (
      <main className="boot-screen" data-app="booting">
        <span className="spinner spinner-lg" aria-hidden="true" />
        <h1>场馆公众疏散图</h1>
        <p>{state.bootError ? `发布指引加载失败：${state.bootError}` : '正在取得当前发布批次…'}</p>
        {state.bootError && (
          <button type="button" className="btn btn-primary" onClick={() => void controller.bootstrap()}>重试</button>
        )}
      </main>
    );
  }

  const pointer = state.pointer;
  const closed = pointer?.batch === 'closed';

  return (
    <main className="viewer" data-app="ready" data-batch={pointer?.batch ?? ''} data-seq={pointer?.seq ?? ''}>
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 20V9l8-5 8 5v11h-5v-6H9v6H4Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" /><path d="M9 20v-6h6v6" fill="none" stroke="currentColor" strokeWidth="1.8" /></svg>
          </span>
          <div>
            <h1>场馆公众疏散图</h1>
            <p className="brand-sub">三层路线 · 出口 · 审定公共标记｜可任选两层并排查阅</p>
          </div>
        </div>
        <div className="check-area">
          <button
            id="check-latest"
            type="button"
            className={`btn btn-check ${state.checkState === 'checking' ? 'is-checking' : ''}`}
            data-check-state={state.checkState}
            onClick={() => void controller.checkLatest()}
            disabled={state.checkState === 'checking'}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" className={state.checkState === 'checking' ? 'spin' : ''} aria-hidden="true">
              <path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            检查最新指引
          </button>
          <span id="check-message" className={`check-message check-${state.checkState}`} role="status" aria-live="polite">
            {state.checkMessage}
          </span>
        </div>
      </header>

      {closed && state.notice && (
        <div className="global-notice" data-global-notice="closed" role="alert">
          <strong>封闭通告已生效：</strong>
          {state.notice.title} —— {state.notice.ordinary}
          <span className="global-notice-hint">二楼图面正在按通告更新，详见二楼面板。</span>
        </div>
      )}

      <section className="toolbar" aria-label="楼层选择">
        <label className="floor-select">
          <span>主图楼层</span>
          <select
            id="floor"
            value={primaryFloor}
            onChange={(e) => setPrimaryFloor(Number(e.target.value))}
            aria-label="选择主图楼层"
          >
            {[1, 2, 3].map((n) => <option key={n} value={n}>{n} 层 · {FLOOR_LABELS[n]}</option>)}
          </select>
        </label>
        <label className="floor-select">
          <span>并排楼层</span>
          <select
            id="other"
            value={secondaryFloor ?? ''}
            onChange={(e) => setSecondaryFloor(e.target.value === '' ? null : Number(e.target.value))}
            aria-label="选择与主图并排查看的楼层"
          >
            <option value="">不并排（单图）</option>
            {[1, 2, 3].map((n) => <option key={n} value={n}>{n} 层 · {FLOOR_LABELS[n]}</option>)}
          </select>
        </label>
        <div className="toolbar-hint">
          当前发布指针：批次 <code data-pointer-batch>{pointer?.batch}</code> · 序号 <code data-pointer-seq>{pointer?.seq}</code>
          {pointer?.issuedAt ? <> · 签发 {pointer.issuedAt.replace('T', ' ').slice(0, 16)}</> : null}
        </div>
      </section>

      <section className={`stage ${secondaryFloor !== null ? 'stage-dual' : 'stage-single'}`} aria-label="楼层图面">
        <MapPanel floor={primaryFloor} role="primary" />
        {secondaryFloor !== null && secondaryFloor !== primaryFloor && (
          <MapPanel floor={secondaryFloor} role="secondary" />
        )}
        {secondaryFloor !== null && secondaryFloor === primaryFloor && (
          <div className="same-floor-hint" role="note">
            并排楼层与主图相同（{FLOOR_LABELS[primaryFloor]}）。请在「并排楼层」中选择另外一层，即可同时查阅两层。
          </div>
        )}
      </section>

      <AskEntry />

      <footer className="viewer-footer">
        <p>
          本页为静态发布件：所有路线、出口、地点与图例均来自经审定的公开发布批次；制图交接中的内部工作标注与未获批准的图例不会出现在本页与发布数据中。
          点击「检查最新指引」仅拉取最新发布指针与通告，不刷新整个页面。
        </p>
        <p className="footer-meta" data-app-meta>
          venue-evacuation-publication · 公众看图页 · 数据坐标 640×300 · 观察窗 0–6
        </p>
      </footer>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<ViewerApp />);
