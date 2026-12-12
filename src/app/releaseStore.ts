import { useSyncExternalStore } from 'react';
import type {
  FloorPhase,
  Notice,
  Plan,
  Pointer,
  RequestLog,
  VenueState,
} from '../types';
import { getEvents, now, recordEvent } from './instrument';

// 数据基址：Vite base='./' 时 BASE_URL 为 './'，相对当前文档解析，
// 因此站点放在根路径、子路径或两个批次目录切换后都能取到 data/。
const DATA_BASE = `${import.meta.env.BASE_URL}data/`;
const CURRENT_URL = `${DATA_BASE}current.json`;

const EMPTY_STATE: VenueState = {
  booted: false,
  bootError: null,
  pointer: null,
  notice: null,
  checkState: 'idle',
  checkMessage: '尚未检查最新指引',
  lastCheckAt: null,
  phases: { 1: { kind: 'idle' }, 2: { kind: 'idle' }, 3: { kind: 'idle' } },
  requests: [],
  timings: {},
};

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 运行时审定校验：新版全图的主线、出口引用图例、标记引用图例必须齐备且版次一致。 */
export function validatePlan(p: unknown, floor: number, rev: string): asserts p is Plan {
  if (!p || typeof p !== 'object') throw new Error('图纸数据为空');
  const plan = p as Partial<Plan>;
  if (plan.floor !== floor) throw new Error(`楼层不匹配：期望 ${floor}，实际 ${plan.floor}`);
  if (plan.revision !== rev) throw new Error(`版次不匹配：期望 ${rev}，实际 ${plan.revision}`);
  if (!Array.isArray(plan.routes) || plan.routes.length === 0) throw new Error('缺少公开路线');
  if (!plan.routes.some((r) => r.kind === 'walk')) throw new Error('缺少普通通道');
  if (!plan.routes.some((r) => r.kind === 'step-free')) throw new Error('缺少无阶通道');
  if (!plan.legend || typeof plan.legend !== 'object') throw new Error('缺少本图图例定义');
  for (const r of plan.routes) {
    if (!Array.isArray(r.points) || r.points.length < 2) throw new Error(`路线 ${r.id} 几何不完整`);
  }
  for (const e of plan.exits ?? []) {
    const key = e.legend ?? 'out';
    if (!plan.legend[key]) throw new Error(`出口 ${e.name} 引用的图例 ${key} 未获定义`);
  }
  for (const [, , key] of plan.marks ?? []) {
    if (!plan.legend[key]) throw new Error(`公开标记引用的图例 ${key} 未获定义`);
  }
}

class ReleaseController {
  private state: VenueState = EMPTY_STATE;
  private listeners = new Set<() => void>();
  private planCache = new Map<string, Plan>();
  private noticeCache = new Map<string, Notice>();
  private loadTokens: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
  /** 同一资源 URL 的在途请求去重：面板卸载/重挂不会重复发起延迟资料请求。 */
  private inflight = new Map<string, Promise<void>>();
  private activeFloors = new Set<number>();
  private checkInFlight = false;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): VenueState => this.state;

  private setState(patch: Partial<VenueState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private patchPhase(floor: number, phase: FloorPhase): void {
    this.setState({ phases: { ...this.state.phases, [floor]: phase } });
  }

  private markTiming(key: string, value: number): void {
    if (this.state.timings[key] !== undefined) return;
    this.setState({ timings: { ...this.state.timings, [key]: value } });
  }

  getTimings(): Record<string, number> {
    return { ...this.state.timings };
  }

  getEvents() {
    return getEvents();
  }

  getCachedPlanForFloor(floor: number): Plan | null {
    const phase = this.state.phases[floor];
    if (phase.kind === 'map') return phase.plan;
    const matches = [...this.planCache.values()].filter((p) => p.floor === floor);
    const ref = this.state.pointer?.floors[String(floor)];
    return matches.find((p) => p.revision === ref?.rev) ?? matches[matches.length - 1] ?? null;
  }

  setActive(floor: number, active: boolean): void {
    if (active) this.activeFloors.add(floor);
    else this.activeFloors.delete(floor);
    if (active) this.ensureFloor(floor);
  }

  markPainted(floor: number, rev: string): void {
    this.markTiming(`paint-${floor}-${rev}`, now());
    recordEvent('map-painted', { floor, rev });
  }

  markTempPainted(floor: number): void {
    this.markTiming(`temp-paint-${floor}`, now());
    recordEvent('temp-painted', { floor });
  }

  // ---- 数据读取 -----------------------------------------------------------

  private async fetchJson(url: string, label: string): Promise<{ data: unknown; bytes: number; log: RequestLog }> {
    const log: RequestLog = { url, label, startedAt: now() };
    this.setState({ requests: [...this.state.requests, log] });
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
    const text = await res.text();
    log.finishedAt = now();
    log.bytes = byteLength(text);
    log.ok = true;
    const idx = this.state.requests.indexOf(log);
    if (idx >= 0) {
      const requests = this.state.requests.slice();
      requests[idx] = { ...log };
      this.setState({ requests });
    }
    return { data: JSON.parse(text), bytes: log.bytes, log };
  }

  private urlFor(refPath: string): string {
    return `${DATA_BASE}${refPath}`;
  }

  async bootstrap(): Promise<void> {
    recordEvent('bootstrap-start');
    try {
      const { data } = await this.fetchJson(CURRENT_URL, 'current-pointer');
      const pointer = data as Pointer;
      this.setState({ booted: true, bootError: null, pointer, checkMessage: '已是当前发布批次' });
      recordEvent('bootstrap-pointer', { seq: pointer.seq, batch: pointer.batch });
      // 启动时若指针带通告（例如服务端已切到封闭批次），同样走通告→临时→新图流程。
      await this.applyPointer(pointer, { initial: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : '发布指引暂不可用';
      this.setState({ booted: false, bootError: message });
      recordEvent('bootstrap-error', { message });
    }
  }

  /** 页面上的「检查最新指引」：只拉指针与通告/图纸，不刷新整页。 */
  async checkLatest(): Promise<void> {
    if (this.checkInFlight) return;
    this.checkInFlight = true;
    this.setState({ checkState: 'checking', checkMessage: '正在检查最新指引…' });
    recordEvent('check-click');
    try {
      const { data } = await this.fetchJson(CURRENT_URL, 'check-pointer');
      const pointer = data as Pointer;
      const prev = this.state.pointer;
      const isNew = !prev || prev.seq !== pointer.seq || prev.batch !== pointer.batch;
      this.setState({
        pointer,
        checkState: isNew ? 'updated' : 'latest',
        lastCheckAt: now(),
        checkMessage: isNew
          ? `已收到新发布：${pointer.batch === 'closed' ? '二楼封闭批次（含临时指引）' : `批次 ${pointer.batch}`}`
          : '已是最新指引',
      });
      recordEvent('pointer-checked', { seq: pointer.seq, batch: pointer.batch, isNew });
      await this.applyPointer(pointer, { trigger: 'check', isNew });
    } catch (err) {
      const message = err instanceof Error ? err.message : '检查失败';
      this.setState({ checkState: 'error', checkMessage: `检查失败：${message}，请重试` });
      recordEvent('check-error', { message });
    } finally {
      this.checkInFlight = false;
    }
  }

  /**
   * 应用一个发布指针：
   * 1) 若指针带封闭通告，先取通告并在 250ms 级别的同一轮提交中撤旧图、显临时指引；
   * 2) 同时立即开始加载通告楼层的新全图（网络延迟由测试代理/网络造成）；
   * 3) 其余当前打开楼层按稳定 URL 走内存缓存，绝不因换版重复下载。
   */
  private async applyPointer(pointer: Pointer, opts: { initial?: boolean; trigger?: string; isNew?: boolean } = {}): Promise<void> {
    const noticePath = pointer.notice;
    const noticeFloor = noticePath ? 2 : null;

    if (noticePath && noticeFloor !== null) {
      const noticeUrl = this.urlFor(noticePath);
      let notice: Notice | null = this.noticeCache.get(noticeUrl) ?? null;
      if (!notice) {
        try {
          const { data } = await this.fetchJson(noticeUrl, 'closure-notice');
          notice = data as Notice;
          this.noticeCache.set(noticeUrl, notice);
        } catch (err) {
          recordEvent('notice-error', { message: String(err) });
          // 通告取不到时不能假装封闭；保留现状并报错。
          this.setState({ checkMessage: '封闭通告获取失败，请重试' });
          return;
        }
      }
      this.setState({ notice });
      this.markTiming('notice-arrived', now());
      recordEvent('notice-arrived', { floor: notice.floor, title: notice.title });

      // 关键切换：立即把通告楼层切到“临时指引”相位——旧 SVG 在同一轮渲染中卸载。
      this.patchPhase(notice.floor, { kind: 'temporary', notice, since: now() });
      recordEvent('temporary-applied', { floor: notice.floor });

      // 新二楼全图立即开取（与临时指引并行；资料延迟由网络/代理注入）。
      const ref = pointer.floors[String(notice.floor)];
      if (ref) void this.ensureFloor(notice.floor, ref, { background: true });
    } else {
      this.setState({ notice: null });
    }

    // 其余（或无通告时全部）当前挂载楼层按指针引用确保图面；缓存命中不产生请求。
    for (const floor of this.activeFloors) {
      if (noticeFloor !== null && floor === noticeFloor) continue;
      const ref = pointer.floors[String(floor)];
      if (ref) this.ensureFloor(floor, ref);
    }
    // 启动时主图可能已由面板挂载注册；若 activeFloors 尚未含楼层，面板 effect 会再调 ensureFloor。
    void opts;
  }

  /**
   * 确保某楼层图面可用。带请求代次令牌：迟到的旧批次响应（如被代理暂缓的旧二楼资料）
   * 即使晚到也会被丢弃，绝不覆盖临时指引或已恢复的新图。
   */
  ensureFloor(floor: number, refOverride?: Pointer['floors'][string], opts: { background?: boolean } = {}): Promise<void> | void {
    const pointer = this.state.pointer;
    const ref = refOverride ?? pointer?.floors[String(floor)];
    if (!ref) return;
    const url = this.urlFor(ref.map);

    const cached = this.planCache.get(url);
    if (cached) {
      const phase = this.state.phases[floor];
      if (phase.kind === 'map' && phase.url === url) return;
      this.patchPhase(floor, { kind: 'map', plan: cached, url, arrivedAt: now() });
      this.markTiming(`map-arrived-${floor}-${cached.revision}`, now());
      recordEvent('plan-cache-hit', { floor, rev: cached.revision, url });
      return;
    }

    // 同一 URL 已有在途请求（如面板在 2 秒延迟期间卸载重挂）：复用，不另发、不改代次。
    const existing = this.inflight.get(url);
    if (existing) return existing;

    const token = ++this.loadTokens[floor];
    const currentPhase = this.state.phases[floor];
    // 后台加载（封闭新图）时保留临时指引相位；普通首开才显示加载骨架。
    if (!opts.background || currentPhase.kind !== 'temporary') {
      if (!(currentPhase.kind === 'map' && currentPhase.url === url)) {
        this.patchPhase(floor, { kind: 'loading', url, rev: ref.rev, startedAt: now() });
      }
    }

    const job = (async () => {
      try {
        const { data } = await this.fetchJson(url, `floor-${floor}-${ref.rev}`);
        // 代次/指针双重校验：过期响应一律丢弃。
        if (this.loadTokens[floor] !== token) {
          this.discardLog(url, 'stale-token');
          recordEvent('stale-response-discarded', { floor, url, reason: 'stale-token' });
          return;
        }
        if (this.state.pointer?.floors[String(floor)]?.map !== ref.map) {
          this.discardLog(url, 'pointer-superseded');
          recordEvent('stale-response-discarded', { floor, url, reason: 'pointer-superseded' });
          return;
        }
        validatePlan(data, floor, ref.rev);
        const plan = data as Plan;
        this.planCache.set(url, plan);
        this.markTiming(`map-arrived-${floor}-${plan.revision}`, now());
        recordEvent('map-arrived', { floor, rev: plan.revision });
        this.patchPhase(floor, { kind: 'map', plan, url, arrivedAt: now() });
        recordEvent('map-committed', { floor, rev: plan.revision });
      } catch (err) {
        if (this.loadTokens[floor] !== token) return;
        const message = err instanceof Error ? err.message : '图纸加载失败';
        recordEvent('plan-error', { floor, url, message });
        const phase = this.state.phases[floor];
        // 封闭新图失败时保留经审定的临时指引，不停在错误空白页。
        if (phase.kind === 'temporary') return;
        this.patchPhase(floor, { kind: 'idle' });
        this.setState({ checkMessage: `第 ${floor} 层图面暂不可用：${message}` });
      } finally {
        this.inflight.delete(url);
      }
    })();
    this.inflight.set(url, job);
    return job;
  }

  private discardLog(url: string, reason: string): void {
    const log = this.state.requests.find((r) => r.url === url && !r.discarded);
    if (log) {
      const requests = this.state.requests.slice();
      const idx = requests.indexOf(log);
      requests[idx] = { ...log, discarded: reason };
      this.setState({ requests });
    }
  }
}

export const controller = new ReleaseController();

export function useVenueState(): VenueState {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

/** 暴露给验收脚本的最小调试面（不参与业务逻辑）。 */
if (typeof window !== 'undefined') {
  window.__VENUE__ = {
    getState: () => controller.getSnapshot(),
    getEvents,
    getTimings: () => controller.getTimings(),
    controller,
  };
}
