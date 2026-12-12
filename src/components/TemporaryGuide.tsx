import { useLayoutEffect } from 'react';
import type { Notice } from '../types';
import { controller } from '../app/releaseStore';
import { FLOOR_LABELS } from '../app/views';

/** 封闭通告到达、完整改图尚未就绪期间展示的、仅含获准公开文字的临时指引。 */
export function TemporaryGuide({ notice }: { notice: Notice }) {
  useLayoutEffect(() => {
    controller.markTempPainted(notice.floor);
  }, [notice.floor]);

  return (
    <div
      className="temp-guide"
      data-phase="temporary"
      data-notice-floor={notice.floor}
      data-notice-batch={notice.batch}
      role="status"
      aria-live="polite"
    >
      <div className="temp-banner" data-temp-banner>
        <span className="pulse-dot" aria-hidden="true" />
        <span>
          {FLOOR_LABELS[notice.floor] ?? `${notice.floor} 层`}图纸正在更新 —— 已撤下原路线与旧东口，
          以下为该批封闭通告中获准公开的临时指引
        </span>
      </div>
      <h3 className="temp-title" data-notice-title>{notice.title}</h3>
      <div className="temp-rows">
        <div className="temp-row temp-row-walk" data-guide-mode="walk">
          <span className="temp-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 12h15m0 0-5-5m5 5-5 5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </span>
          <div>
            <b>普通通道</b>
            <p data-notice-ordinary>{notice.ordinary}</p>
          </div>
        </div>
        <div className="temp-row temp-row-step" data-guide-mode="step-free">
          <span className="temp-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="5" r="2.4" fill="currentColor" /><path d="M12 8v5l-4 6m4-6 4 6M8 13h8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </span>
          <div>
            <b>全程无阶通道</b>
            <p data-notice-step-free>{notice.stepFree}</p>
          </div>
        </div>
      </div>
      <p className="temp-note" data-temp-note>
        新二楼图面的主线、出口与图例全部通过本批通告审定后将自动恢复完整图面，无需刷新页面或再次点击。
      </p>
    </div>
  );
}
