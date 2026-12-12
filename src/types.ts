// 公众发布数据契约（与 scripts/release_lib.py 生成的 JSON 对应）。

export type Point = [number, number];
export type View = [number, number, number, number];

export interface Route {
  id: string;
  kind: string; // walk=普通通道；step-free=无阶通道；其余为内部类别（不会进入公开件）
  points: Point[];
  arrow?: boolean;
}

export interface ExitMark {
  name: string;
  x: number;
  y: number;
  color: string;
  legend?: string;
}

/** 公开地点使用紧凑元组 [key, name, x, y]，降低首屏数据字节。 */
export type RoomTuple = [key: string, name: string, x: number, y: number];
export type MarkTuple = [x: number, y: number, legendKey: string];

export type LegendEntry = Point[] | { kind: 'circle'; r: number; fill: string };

export interface Plan {
  schema: 'venue-map/1';
  floor: number;
  revision: string;
  size: [number, number];
  routes: Route[];
  exits: ExitMark[];
  rooms: RoomTuple[];
  marks: MarkTuple[];
  /** 本图内自包含的图例命名空间：同名编号只在当前图纸内解释。 */
  legend: Record<string, LegendEntry>;
  guide: Record<string, string[]>;
}

export interface FloorRef {
  rev: string;
  /** 相对 data/ 目录的资源路径，如 open/floors/1.open.json。 */
  map: string;
}

export interface Pointer {
  schema: 'venue-release/2';
  seq: number;
  batch: 'open' | 'closed' | string;
  issuedAt: string;
  notice: string | null;
  floors: Record<string, FloorRef>;
}

export interface Notice {
  schema: 'venue-notice/1';
  floor: number;
  batch: string;
  title: string;
  ordinary: string;
  stepFree: string;
}

export type CheckState = 'idle' | 'checking' | 'latest' | 'updated' | 'error';

export type FloorPhase =
  | { kind: 'idle' }
  | { kind: 'loading'; url: string; rev: string; startedAt: number }
  | { kind: 'map'; plan: Plan; url: string; arrivedAt: number }
  | { kind: 'temporary'; notice: Notice; since: number };

export interface RequestLog {
  url: string;
  label: string;
  startedAt: number;
  finishedAt?: number;
  bytes?: number;
  ok?: boolean;
  discarded?: string;
}

export interface VenueState {
  booted: boolean;
  bootError: string | null;
  pointer: Pointer | null;
  notice: Notice | null;
  checkState: CheckState;
  checkMessage: string;
  lastCheckAt: number | null;
  phases: Record<number, FloorPhase>;
  requests: RequestLog[];
  /** 关键里程碑的 performance.now() 时间戳，供验收核对时限。 */
  timings: Record<string, number>;
}

declare global {
  interface Window {
    __VENUE__?: {
      getState: () => VenueState;
      getEvents: () => TimingEvent[];
      getTimings: () => Record<string, number>;
      controller: ReleaseControllerLike;
    };
    __ASK__?: {
      getState: () => import('./app/askStore').AskStoreState;
      getEvents: () => TimingEvent[];
      getTimings: () => Record<string, number>;
      totalReceivedBytes: () => number;
      controller: unknown;
    };
  }
}

export interface TimingEvent {
  t: number;
  type: string;
  [key: string]: unknown;
}

// 避免与 releaseStore 形成类型循环，这里只声明控制器被外部使用的面。
export interface ReleaseControllerLike {
  checkLatest: () => Promise<void>;
  ensureFloor: (floor: number) => void;
  setActive: (floor: number, active: boolean) => void;
  getCachedPlanForFloor: (floor: number) => Plan | null;
  markPainted: (floor: number, rev: string) => void;
  markTempPainted: (floor: number) => void;
}
