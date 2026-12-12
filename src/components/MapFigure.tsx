import { useLayoutEffect } from 'react';
import type { Plan, View } from '../types';
import { FULL_VIEW, pointsAttr } from '../app/views';
import { controller } from '../app/releaseStore';

interface MapFigureProps {
  plan: Plan;
  view?: View;
}

/** 真实绘制：普通通道 / 无阶通道 / 出口位置 / 公开标记与本图图例；箭头指向路线末端的当批出口。 */
export function MapFigure({ plan, view = FULL_VIEW }: MapFigureProps) {
  const [vx, vy, vw, vh] = view;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label={`${plan.floor}层疏散示意图（${plan.revision} 版）`}
      className="map-svg"
      viewBox={view.join(' ')}
      preserveAspectRatio="xMidYMid meet"
      data-floor={plan.floor}
      data-revision={plan.revision}
      data-view={view.join(',')}
    >
      <rect x={vx} y={vy} width={vw} height={vh} fill="#fbfcf9" />
      {/* 纸边与坐标框，便于观察窗裁切时辨认范围 */}
      <rect x={vx + 0.5} y={vy + 0.5} width={vw - 1} height={vh - 1} fill="none" stroke="#d7ded6" strokeWidth={1} />

      {/* 公开路线：普通通道（绿）与无阶通道（蓝），实画 */}
      {plan.routes.map((r) => (
        <polyline
          key={r.id}
          data-route={r.id}
          data-kind={r.kind}
          points={pointsAttr(r.points)}
          fill="none"
          stroke={r.kind === 'step-free' ? '#2a69b2' : '#178658'}
          strokeWidth={4.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={0.95}
        />
      ))}

      {/* 箭头：沿最后一段方向，指向当批有效出口 */}
      {plan.routes
        .filter((r) => r.arrow !== false)
        .map((r) => {
          const [a, b] = r.points.slice(-2);
          const angle = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
          const color = r.kind === 'step-free' ? '#2a69b2' : '#178658';
          return (
            <path
              key={`arrow-${r.id}`}
              data-arrow={r.id}
              d="M0 0 -15 -7 -15 7 Z"
              transform={`translate(${b[0]} ${b[1]}) rotate(${angle})`}
              fill={color}
              stroke="#fbfcf9"
              strokeWidth={0.8}
            />
          );
        })}

      {/* 出口 / 出入口位置：圆点 + 名称（名称带白色描边光晕保证可读） */}
      {plan.exits.map((e, i) => (
        <g key={`exit-${i}-${e.name}`} data-exit={e.name} transform={`translate(${e.x} ${e.y})`}>
          <circle r={11} fill="#ffffff" opacity={0.92} />
          <circle r={8} fill={e.color} stroke="#ffffff" strokeWidth={1.6} />
          <text
            x={-12}
            y={-13}
            fontSize={13}
            fontWeight={700}
            fill="#1f2d2a"
            stroke="#fbfcf9"
            strokeWidth={3.2}
            paintOrder="stroke"
          >
            {e.name}
          </text>
        </g>
      ))}

      {/* 公开标记：引用本图内 legend 定义的共用线稿 */}
      {plan.marks.map(([x, y, key], i) => {
        const shape = plan.legend[key];
        if (!Array.isArray(shape)) return null;
        return (
          <polyline
            key={`mark-${i}`}
            data-mark={i}
            data-legend-key={key}
            points={pointsAttr(shape as [number, number][])}
            transform={`translate(${x} ${y})`}
            fill="none"
            stroke="#71817b"
            strokeWidth={1.1}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={0.85}
          />
        );
      })}

      {/* 公开地点：点位 + 悬停名称（不画内部工作标注） */}
      {plan.rooms.map(([key, name, x, y]) => (
        <g key={key} data-room={key}>
          <circle cx={x} cy={y} r={2.4} fill="#41394a" opacity={0.55} />
          <title>{`${key} ${name}`}</title>
        </g>
      ))}
    </svg>
  );
}

/** 图面真实提交到 DOM 后记录出画时点（供 350ms 时限核对）。 */
export function PaintTick({ floor, revision }: { floor: number; revision: string }) {
  useLayoutEffect(() => {
    controller.markPainted(floor, revision);
  }, [floor, revision]);
  return null;
}
