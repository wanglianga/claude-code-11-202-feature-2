import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { askController, useAskStore } from '../app/askStore';
import type { AskMode, AskRoute } from '../app/askRouting';
import { findRoute } from '../app/askRouting';
import { recordEvent } from '../app/instrument';
import { FLOOR_LABELS } from '../app/views';

const WIDTH_MIN = 70;
const WIDTH_MAX = 110;

interface Answer {
  seq: number;
  floor: number;
  roomKey: string;
  roomName: string;
  mode: AskMode;
  width: number | null;
  rampDeployed: boolean;
  createdAt: number;
  route: AskRoute | null;
}

const MODE_LABEL: Record<AskMode, string> = {
  walk: '普通模式（按当前开放通道）',
  'step-free': '无阶模式（全程无台阶）',
};

function fullKey(floor: number, short: string): string {
  return `${floor}-${short}`;
}

function parseWidth(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < WIDTH_MIN || value > WIDTH_MAX) return null;
  return value;
}

export function AskEntry() {
  const store = useAskStore();
  const [floor, setFloor] = useState<number>(2);
  const [roomShort, setRoomShort] = useState<string>('1');
  const [mode, setMode] = useState<AskMode>('step-free');
  const [widthRaw, setWidthRaw] = useState<string>('80');
  const [widthError, setWidthError] = useState<string>('');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [liveMessage, setLiveMessage] = useState<string>('');
  const answerRef = useRef<HTMLElement | null>(null);
  const submitStart = useRef<number | null>(null);
  const answerSeq = useRef(0);

  // 首次进入：载入二楼问路网络与前台坡板公布状态。
  useEffect(() => {
    void askController.bootstrap(2);
  }, []);

  const floorPlan = store.floors[floor];
  const rooms = useMemo(
    () => [...(floorPlan?.r ?? [])].sort((a, b) => Number(a[0]) - Number(b[0])),
    [floorPlan],
  );
  const ramp = store.ramp;

  const switchFloor = useCallback((next: number) => {
    setFloor(next);
    void askController.ensureFloor(next);
    const plan = askController.getFloor(next);
    setRoomShort(plan ? String(plan.r[0]?.[0] ?? '1') : '1');
  }, []);

  // 当前输入与坡板状态是否仍与已生成回答一致；不一致即把旧回答标记为失效。
  // 活动坡板只在二楼审批网络中存在（needsRamp 边），一楼/三楼回答不受坡板状态影响。
  const widthNow = mode === 'step-free' ? parseWidth(widthRaw) : null;
  const stale = useMemo(() => {
    if (!answer) return false;
    const rampChanged = answer.floor === 2 && answer.rampDeployed !== ramp.rampDeployed;
    return (
      answer.floor !== floor ||
      answer.roomKey !== fullKey(floor, roomShort) ||
      answer.mode !== mode ||
      answer.width !== widthNow ||
      rampChanged
    );
  }, [answer, floor, roomShort, mode, widthNow, ramp.rampDeployed]);

  // 坡板状态变化后，若读者正在核对二楼旧回答，立即给出可读的失效提示。
  const prevRampDeployed = useRef(ramp.rampDeployed);
  useEffect(() => {
    if (prevRampDeployed.current !== ramp.rampDeployed) {
      prevRampDeployed.current = ramp.rampDeployed;
      if (answer && answer.floor === 2) {
        setLiveMessage(
          ramp.rampDeployed
            ? '前台已公布活动坡板放好，此前的问路指引已失效，请重新询问。'
            : '前台已公布活动坡板收起，此前的问路指引已失效，请重新询问。',
        );
      }
    }
  }, [ramp.rampDeployed, answer]);

  // 记录旧回答从“当前”变为“失效”的时点，供验收核对 180ms 失效提示时限。
  const prevStale = useRef(false);
  useEffect(() => {
    if (stale && !prevStale.current) recordEvent('ask-stale-shown');
    prevStale.current = stale;
  }, [stale]);

  // 回答提交后同步把键盘焦点移到答案区（在浏览器绘制前完成，避免读屏先念到旧内容），
  // 方便读屏与键盘用户直接核对/重问。
  useLayoutEffect(() => {
    if (answer && answerRef.current) {
      answerRef.current.focus();
      if (submitStart.current !== null) {
        recordEvent('ask-answer-rendered', {
          seq: answer.seq,
          elapsedMs: Math.round(performance.now() - submitStart.current),
        });
        submitStart.current = null;
      }
    }
  }, [answer]);

  const submit = useCallback(async () => {
    // 每次询问先取得前台已经公布的最新坡板状态与本层资料（在途请求自动去重）。
    submitStart.current = performance.now();
    const [, plan] = await Promise.all([askController.refreshRamp(), askController.ensureFloor(floor)]);
    const currentRamp = askController.getSnapshot().ramp;
    let width: number | null = null;
    if (mode === 'step-free') {
      width = parseWidth(widthRaw);
      if (width === null) {
        submitStart.current = null;
        setWidthError(`请输入 ${WIDTH_MIN} 至 ${WIDTH_MAX} 厘米之间的整数净宽。`);
        setLiveMessage('宽度无效，未生成指引。');
        recordEvent('ask-invalid-width', { raw: widthRaw });
        return;
      }
    }
    setWidthError('');
    if (!plan) {
      submitStart.current = null;
      setLiveMessage('本层问路资料暂未到达，请稍后再试。');
      return;
    }
    const room = plan.r.find(([short]) => short === roomShort);
    if (!room) {
      submitStart.current = null;
      setLiveMessage('请选择本层获准公开的展位作为起点。');
      return;
    }
    const [, roomName, startNode] = room;
    const route = findRoute(plan, startNode, mode, width, currentRamp.rampDeployed);
    answerSeq.current += 1;
    const next: Answer = {
      seq: answerSeq.current,
      floor,
      roomKey: fullKey(floor, roomShort),
      roomName,
      mode,
      width,
      rampDeployed: currentRamp.rampDeployed,
      createdAt: Date.now(),
      route,
    };
    setAnswer(next);
    setLiveMessage(
      route
        ? `已生成 ${FLOOR_LABELS[floor]} ${next.roomKey} 的${mode === 'step-free' ? '无阶' : '普通'}指引，共 ${route.edges.length} 步，出口 ${route.exitName}。`
        : '当前找不到合适路线，请联系前台。',
    );
    recordEvent('ask-submitted', {
      seq: next.seq, floor, roomKey: next.roomKey, mode, width,
      rampDeployed: currentRamp.rampDeployed, found: !!route,
    });
  }, [floor, roomShort, mode, widthRaw]);

  const onSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void submit();
  };

  const rampText = ramp.rampDeployed ? '已放好' : '已收起';
  const rampSourceText = ramp.source === 'server' ? '前台公布' : '本机会话（静态托管默认）';

  return (
    <section className="ask-entry" aria-labelledby="ask-title" data-ask-entry>
      <h2 id="ask-title">文字问路（键盘与读屏可用）</h2>
      <p className="ask-hint">
        起点只列当前楼层获准公开的展位，通道均为本楼已批准的有向公开通道；
        无阶模式只走全程无台阶、净宽达到所选宽度的通道，净宽相等可以通行。
      </p>

      <p id="ask-ramp-status" className="ask-ramp-status" role="status" aria-live="polite"
         data-ramp-status={ramp.rampDeployed ? 'deployed' : 'retracted'}>
        当前二楼活动坡板：<b data-ramp-deployed={String(ramp.rampDeployed)}>{rampText}</b>
        <span className="ask-ramp-source">（来源：{rampSourceText}）</span>
      </p>

      <form className="ask-form" onSubmit={onSubmit} noValidate>
        <div className="ask-row">
          <label htmlFor="ask-floor" className="ask-label">楼层</label>
          <select id="ask-floor" value={floor} onChange={(e) => switchFloor(Number(e.target.value))}>
            {[1, 2, 3].map((n) => <option key={n} value={n}>{FLOOR_LABELS[n]}</option>)}
          </select>
        </div>

        <div className="ask-row">
          <label htmlFor="ask-room" className="ask-label">起点（本层公开展位）</label>
          <select id="ask-room" value={roomShort} onChange={(e) => setRoomShort(e.target.value)}>
            {rooms.length === 0 && <option value={roomShort}>本层地点加载中…</option>}
            {rooms.map((room) => {
              const [short, name, node] = room;
              return (
                <option key={short} value={short} data-room-node={String(node)}>
                  {fullKey(floor, short)} · {name}
                </option>
              );
            })}
          </select>
        </div>

        <fieldset className="ask-mode-set">
          <legend>问路模式</legend>
          <label className="ask-radio">
            <input
              type="radio" name="ask-mode" id="ask-mode-walk" value="walk"
              checked={mode === 'walk'} onChange={() => setMode('walk')}
            />
            普通模式（按当前开放通道计算）
          </label>
          <label className="ask-radio">
            <input
              type="radio" name="ask-mode" id="ask-mode-step-free" value="step-free"
              checked={mode === 'step-free'} onChange={() => setMode('step-free')}
            />
            无阶模式（全程无台阶，按轮椅净宽筛选）
          </label>
        </fieldset>

        <div className="ask-row ask-width-row">
          <label htmlFor="ask-width" className="ask-label">轮椅通行净宽（厘米）</label>
          <input
            id="ask-width" type="number" inputMode="numeric"
            min={WIDTH_MIN} max={WIDTH_MAX} step={1}
            value={widthRaw}
            disabled={mode !== 'step-free'}
            aria-disabled={mode !== 'step-free'}
            aria-describedby="ask-width-hint ask-width-error"
            aria-invalid={widthError ? 'true' : 'false'}
            onChange={(e) => { setWidthRaw(e.target.value); setWidthError(''); }}
          />
          <span id="ask-width-hint" className="ask-hint-text">
            整数 {WIDTH_MIN}–{WIDTH_MAX} 厘米；仅无阶模式使用，普通模式下不填写也不参与计算。
          </span>
          {widthError && <span id="ask-width-error" className="ask-error" role="alert">{widthError}</span>}
        </div>

        <button id="ask-submit" type="submit" className="btn btn-primary" data-ask-submit>
          提交询问
        </button>
      </form>

      <span id="ask-live" className="ask-live" role="status" aria-live="polite" data-ask-live>
        {liveMessage}
      </span>

      <article
        ref={answerRef}
        id="ask-answer"
        className={`ask-answer ${answer ? '' : 'ask-answer-empty'}`}
        tabIndex={-1}
        aria-label={answer ? '问路回答区' : '尚无问路回答'}
        data-has-answer={answer ? 'true' : 'false'}
        data-answer-seq={answer ? String(answer.seq) : ''}
        data-stale={answer ? String(stale) : 'false'}
        data-result={answer ? (answer.route ? 'ok' : 'none') : ''}
      >
        {!answer && (
          <p className="ask-placeholder">完成选择后选择「提交询问」，回答将在此处按行给出方向提示与出口。</p>
        )}
        {answer && (
          <div className="ask-answer-body">
            {stale && (
              <div id="ask-stale" className="ask-stale" role="alert" data-ask-stale>
                <b>此回答已失效：</b>您的选择或现场通行状态已经改变，以下是改变前的旧指引，不能作为当前路线。
                请用同一组输入选择下方按钮重新询问。
              </div>
            )}
            <h3 id="ask-answer-title" data-answer-title>
              {answer.route
                ? `问路结果（${FLOOR_LABELS[answer.floor]} · ${answer.roomKey} ${answer.roomName}）`
                : '当前找不到合适路线'}
            </h3>
            <p className="ask-signature" data-answer-signature>
              本回答基于：{MODE_LABEL[answer.mode]}
              {answer.width !== null ? ` · 净宽要求 ${answer.width} 厘米` : ''}
              · 坡板{answer.rampDeployed ? '已放好' : '已收起'}
              · {new Date(answer.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}
            </p>
            {answer.route ? (
              <>
                <ol className="ask-steps" aria-label="按行走顺序的方向提示">
                  {answer.route.edges.map((edge, index) => (
                    <li key={`${answer.seq}-${edge.id}`} data-step={index + 1} data-edge-id={edge.id}>
                      <span className="ask-step-no">第 {index + 1} 步（通道 {edge.id}）：</span>
                      <span className="ask-step-text">{edge.instruction}</span>
                    </li>
                  ))}
                </ol>
                <p className="ask-exit" id="ask-exit" data-answer-exit={answer.route.exitName}>
                  出口：<b>{answer.route.exitName}</b>（全程 {answer.route.meters} 米）
                </p>
              </>
            ) : (
              <p className="ask-no-route" data-no-route>
                当前找不到满足条件的路线，请联系前台工作人员协助。
              </p>
            )}
            <button
              id="ask-reask" type="button" className="btn btn-check" data-ask-reask
              onClick={() => void submit()}
            >
              用当前选择与通行状态重新询问
            </button>
          </div>
        )}
      </article>
    </section>
  );
}
