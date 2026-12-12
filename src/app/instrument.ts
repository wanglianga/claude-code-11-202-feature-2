import type { TimingEvent } from '../types';

// 轻量事件环：供页面内自检与 Playwright 验收读取真实里程碑时间。
const events: TimingEvent[] = [];
const MAX_EVENTS = 300;

export function now(): number {
  return performance.now();
}

export function recordEvent(type: string, extra: Record<string, unknown> = {}): TimingEvent {
  const ev: TimingEvent = { t: Math.round(performance.now() * 1000) / 1000, type, ...extra };
  events.push(ev);
  if (events.length > MAX_EVENTS) events.shift();
  return ev;
}

export function getEvents(): TimingEvent[] {
  return events.slice();
}
