// 202-2 文字问路运行时：公开问路网络缓存 + 前台坡板公布状态。
//
// 坡板状态来源：
// - server.py / Docker：GET /api/ramp 只读当前公布，POST /api/ramp 由值班端签发；
// - 验收测试代理：同路径虚拟响应；
// - 纯静态托管：接口缺失时降级为本机会话状态（默认坡板放好），并明确标注来源。
import { useSyncExternalStore } from 'react';
import type { RampState, WfFloor } from './askRouting';
import { getEvents, now, recordEvent } from './instrument';

const DATA_BASE = `${import.meta.env.BASE_URL}data/wayfinding/`;
const RAMP_URL = `${import.meta.env.BASE_URL}api/ramp`;
const POLL_MS = 1500;

export interface AskByteLog {
  url: string;
  label: string;
  bytes: number;
  at: number;
  ok: boolean;
}

export interface AskStoreState {
  booted: boolean;
  ramp: RampState;
  floors: Record<number, WfFloor | undefined>;
  requests: AskByteLog[];
  timings: Record<string, number>;
  rampSeq: number;
}

const LOCAL_RAMP_KEY = 'venue-ask-ramp-local';

function readLocalRamp(): boolean {
  try {
    const raw = localStorage.getItem(LOCAL_RAMP_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

class AskController {
  private state: AskStoreState = {
    booted: false,
    ramp: { rampDeployed: readLocalRamp(), source: 'local', updatedAt: null },
    floors: { 1: undefined, 2: undefined, 3: undefined },
    requests: [],
    timings: {},
    rampSeq: 0,
  };
  private listeners = new Set<() => void>();
  private floorInflight = new Map<number, Promise<WfFloor | null>>();
  private rampInflight: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastRampBody = '';

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): AskStoreState => this.state;

  private setState(patch: Partial<AskStoreState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private markTiming(key: string): void {
    if (this.state.timings[key] !== undefined) return;
    this.setState({ timings: { ...this.state.timings, [key]: now() } });
  }

  getTimings(): Record<string, number> {
    return { ...this.state.timings };
  }

  getEvents() {
    return getEvents();
  }

  getFloor(floor: number): WfFloor | undefined {
    return this.state.floors[floor];
  }

  /** 问路数据按楼层只取一次；后续询问全部命中内存缓存，不产生重复下载。 */
  ensureFloor(floor: number): Promise<WfFloor | null> {
    const cached = this.state.floors[floor];
    if (cached) return Promise.resolve(cached);
    const existing = this.floorInflight.get(floor);
    if (existing) return existing;
    const url = `${DATA_BASE}${floor}.json`;
    const job = (async () => {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        const plan = JSON.parse(text) as WfFloor;
        if (plan.schema !== 'venue-wf/1' || plan.f !== floor) throw new Error('问路数据版次不匹配');
        this.setState({ floors: { ...this.state.floors, [floor]: plan } });
        this.pushByteLog({ url, label: `wayfinding-${floor}`, bytes: byteLength(text), at: now(), ok: true });
        this.markTiming(`wf-arrived-${floor}`);
        recordEvent('wf-floor-arrived', { floor, bytes: byteLength(text) });
        return plan;
      } catch (err) {
        recordEvent('wf-floor-error', { floor, message: String(err) });
        this.pushByteLog({ url, label: `wayfinding-${floor}`, bytes: 0, at: now(), ok: false });
        return null;
      } finally {
        this.floorInflight.delete(floor);
      }
    })();
    this.floorInflight.set(floor, job);
    return job;
  }

  private pushByteLog(log: AskByteLog): void {
    this.setState({ requests: [...this.state.requests, log] });
  }

  /** 拉取前台已公布的坡板状态；接口缺失时保留/降级为本机会话状态。 */
  refreshRamp = async (): Promise<void> => {
    if (this.rampInflight) return this.rampInflight;
    const job = (async () => {
      try {
        const res = await fetch(RAMP_URL, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        const data = JSON.parse(text) as { rampDeployed?: boolean; updatedAt?: string | null };
        const deployed = data.rampDeployed !== false;
        this.pushByteLog({ url: RAMP_URL, label: 'ramp-status', bytes: byteLength(text), at: now(), ok: true });
        const body = JSON.stringify({ deployed, at: data.updatedAt ?? null });
        const changed = body !== this.lastRampBody;
        this.lastRampBody = body;
        const prev = this.state.ramp;
        const next: RampState = { rampDeployed: deployed, source: 'server', updatedAt: data.updatedAt ?? null };
        this.setState({ ramp: next, rampSeq: this.state.rampSeq + 1 });
        if (changed) {
          this.markTiming(`ramp-received-${this.state.rampSeq}`);
          recordEvent('ramp-received', { deployed, seq: this.state.rampSeq, source: 'server' });
          if (prev.source === 'server' && prev.rampDeployed !== deployed) {
            recordEvent('ramp-changed', { deployed });
          }
        }
      } catch {
        // 纯静态托管：没有坡板 API，使用本机会话状态（默认放好）。
        if (this.state.ramp.source !== 'local') return;
        this.setState({ ramp: { ...this.state.ramp, source: 'local' } });
      }
    })();
    this.rampInflight = job;
    try {
      await job;
    } finally {
      this.rampInflight = null;
    }
  };

  /** 静态托管下降级使用：本机切换坡板状态，明确标注为本地来源。 */
  setLocalRamp(deployed: boolean): void {
    try {
      localStorage.setItem(LOCAL_RAMP_KEY, deployed ? '1' : '0');
    } catch { /* 隐私模式等场景忽略持久化失败 */ }
    const prev = this.state.ramp;
    const stamp = new Date().toISOString();
    this.setState({
      ramp: { rampDeployed: deployed, source: 'local', updatedAt: stamp },
      rampSeq: this.state.rampSeq + 1,
    });
    recordEvent('ramp-received', { deployed, seq: this.state.rampSeq, source: 'local' });
    if (prev.rampDeployed !== deployed) recordEvent('ramp-changed', { deployed, source: 'local' });
  }

  async bootstrap(floor: number): Promise<void> {
    await Promise.all([this.refreshRamp(), this.ensureFloor(floor)]);
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => void this.refreshRamp(), POLL_MS);
      document.addEventListener('visibilitychange', this.onVisibility);
      // 纯静态托管下，值班端（另一标签）改写同域 localStorage 时跨标签同步坡板状态。
      window.addEventListener('storage', this.onStorage);
    }
    this.setState({ booted: true });
    this.markTiming('ask-booted');
    recordEvent('ask-booted');
  }

  private onVisibility = (): void => {
    if (document.visibilityState === 'visible') void this.refreshRamp();
  };

  private onStorage = (event: StorageEvent): void => {
    if (event.key !== LOCAL_RAMP_KEY || this.state.ramp.source !== 'local') return;
    const deployed = event.newValue === null ? true : event.newValue === '1';
    if (deployed !== this.state.ramp.rampDeployed) this.setLocalRamp(deployed);
  };

  /** 验收统计：本会话问路相关实收字节（含重复取得，照实累计）。 */
  totalReceivedBytes(): number {
    return this.state.requests.reduce((sum, item) => sum + (item.ok ? item.bytes : 0), 0);
  }
}

export const askController = new AskController();

export function useAskStore(): AskStoreState {
  return useSyncExternalStore(askController.subscribe, askController.getSnapshot, askController.getSnapshot);
}

if (typeof window !== 'undefined') {
  window.__ASK__ = {
    getState: () => askController.getSnapshot(),
    getEvents,
    getTimings: () => askController.getTimings(),
    totalReceivedBytes: () => askController.totalReceivedBytes(),
    controller: askController,
  };
}
