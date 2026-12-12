import { useEffect, useState } from 'react';
import type { FloorPhase } from '../types';
import { controller, useVenueState } from '../app/releaseStore';
import { WINDOW_NAMES, WINDOW_VIEWS, FLOOR_LABELS } from '../app/views';
import { MapFigure, PaintTick } from './MapFigure';
import { TemporaryGuide } from './TemporaryGuide';

interface MapPanelProps {
  floor: number;
  role: 'primary' | 'secondary';
}

function LegendBar() {
  return (
    <div className="legend-bar" aria-label="图例">
      <span><i className="lg-line lg-walk" />普通通道</span>
      <span><i className="lg-line lg-step" />无阶通道</span>
      <span><i className="lg-dot" />出口位置</span>
      <span><i className="lg-mark" />审定公共标记/线稿</span>
    </div>
  );
}

export function MapPanel({ floor, role }: MapPanelProps) {
  const state = useVenueState();
  const phase: FloorPhase = state.phases[floor] ?? { kind: 'idle' };
  const [windowIndex, setWindowIndex] = useState<number | null>(null);

  // 面板挂载即注册为“正在查看的楼层”，卸载时注销；控制器据此决定是否需要加载/保活。
  useEffect(() => {
    controller.setActive(floor, true);
    return () => controller.setActive(floor, false);
  }, [floor]);

  useEffect(() => {
    setWindowIndex(null);
  }, [floor]);

  const effectiveRev = phase.kind === 'map' ? phase.plan.revision : phase.kind === 'temporary' ? 'temporary' : null;
  const view = windowIndex === null ? undefined : WINDOW_VIEWS[windowIndex];

  return (
    <section
      className={`map-panel map-panel-${role}`}
      data-panel={role}
      data-floor={floor}
      data-phase={phase.kind}
      data-effective-rev={effectiveRev ?? ''}
      aria-label={`${FLOOR_LABELS[floor] ?? floor}层图面`}
    >
      <header className="panel-head">
        <h2>
          {FLOOR_LABELS[floor] ?? `${floor} 层`}
          <span className="panel-floor-code">F{floor}</span>
        </h2>
        <div className="panel-badges">
          {phase.kind === 'map' && (
            <span className="badge badge-ok" data-revision-badge={phase.plan.revision}>
              当前生效图 · 版次 {phase.plan.revision}
            </span>
          )}
          {phase.kind === 'temporary' && (
            <span className="badge badge-warn" data-revision-badge="temporary">
              封闭通告临时指引 · 改图更新中
            </span>
          )}
          {(phase.kind === 'loading' || phase.kind === 'idle') && (
            <span className="badge badge-muted">图面加载中…</span>
          )}
        </div>
      </header>

      <div className="panel-body">
        {phase.kind === 'map' && (
          <>
            <div className="figure-wrap" data-figure-for={floor}>
              <MapFigure plan={phase.plan} view={view} />
              <PaintTick floor={floor} revision={phase.plan.revision} />
            </div>
            <LegendBar />
            <div className="window-bar" role="group" aria-label={`${floor}层入口触屏观察窗`}>
              <span className="window-label">观察窗</span>
              <button
                type="button"
                className={windowIndex === null ? 'win-btn is-active' : 'win-btn'}
                data-window="full"
                aria-pressed={windowIndex === null}
                onClick={() => setWindowIndex(null)}
              >
                全图
              </button>
              {WINDOW_VIEWS.map((_, i) => (
                <button
                  key={i}
                  type="button"
                  className={windowIndex === i ? 'win-btn is-active' : 'win-btn'}
                  data-window={i}
                  title={WINDOW_NAMES[i]}
                  aria-label={WINDOW_NAMES[i]}
                  aria-pressed={windowIndex === i}
                  onClick={() => setWindowIndex(i)}
                >
                  {i}
                </button>
              ))}
              {windowIndex !== null && <span className="window-name">{WINDOW_NAMES[windowIndex]}</span>}
            </div>
          </>
        )}

        {phase.kind === 'temporary' && <TemporaryGuide notice={phase.notice} />}

        {(phase.kind === 'loading' || phase.kind === 'idle') && (
          <div className="map-loading" data-phase="loading">
            <span className="spinner" aria-hidden="true" />
            <p>正在取得 {FLOOR_LABELS[floor] ?? floor} 层经审定图面…</p>
            {phase.kind === 'loading' && <small data-loading-url={phase.url}>{phase.rev}</small>}
          </div>
        )}
      </div>
    </section>
  );
}
