import type { Point, View } from '../types';

// 图纸坐标为 640×300（与随题 SVG 一致）。
export const FULL_VIEW: View = [0, 0, 640, 300];

/**
 * 入口触屏观察窗 0..6（来自随题 model.ts 的定位依据）：
 * 0 起始窗；1..4 为逐步靠近围挡的邻近窗口；5 远跳至东侧；6 回到 1 的位置。
 */
export const WINDOW_VIEWS: View[] = [
  [0, 0, 280, 150],
  [70, 45, 290, 140],
  [105, 65, 280, 140],
  [140, 81, 280, 140],
  [180, 96, 280, 140],
  [360, 140, 280, 140],
  [70, 45, 290, 140],
];

export const WINDOW_NAMES = [
  '起始窗',
  '观察窗 1 · 围挡附近',
  '观察窗 2 · 邻近通道',
  '观察窗 3 · 转角',
  '观察窗 4 · 东侧接近',
  '观察窗 5 · 远跳东侧',
  '观察窗 6 · 回到窗 1',
];

/** 局部张贴图范围：围挡附近 / 东侧无阶出口（README 给定坐标）。 */
export const POSTER_CROPS: View[] = [
  [70, 45, 290, 140],
  [265, 160, 310, 110],
];

export function fit(x: number, y: number, view: View): boolean {
  return x >= view[0] && y >= view[1] && x < view[0] + view[2] && y < view[1] + view[3];
}

export function pointsAttr(v: Point[]): string {
  return v.map((p) => p.join(',')).join(' ');
}

/** 问路单接入侧：按起点 y 坐标判定从哪一侧接入公共通道。 */
export function accessSide(y: number): string {
  if (y < 120) return '从展厅侧接入公共通道';
  if (y < 215) return '从服务台侧接入公共通道';
  return '从休息区接入公共通道';
}

export const FLOOR_LABELS: Record<number, string> = {
  1: '一楼',
  2: '二楼',
  3: '三楼',
};
