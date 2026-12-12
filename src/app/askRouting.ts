// 202-2 文字问路：公开问路网络的数据契约与纯函数路由。
// 数据由 scripts/release_lib.py 的 build_wayfinding 从审批来样生成，
// 公开件中只含 public=true 的有向通道（馆内通道与已撤回楼梯不落盘）。

export type AskMode = 'walk' | 'step-free';

/** 紧凑元组：[展位短编号, 名称, 入口节点]，短编号如 "1"（完整键为楼层-短编号）。 */
export type WfRoomTuple = [shortKey: string, name: string, node: number];
/** 紧凑边元组：[通道编号, from, to, 米数, 净宽cm, 无阶0/1, 需坡板0/1, 公开方向提示]。 */
export type WfEdgeTuple = [id: number, from: number, to: number, meters: number, width: number, stepFree: 0 | 1, needsRamp: 0 | 1, instruction: string];

export interface WfFloor {
  schema: 'venue-wf/1';
  f: number;
  r: WfRoomTuple[];
  x: Record<string, string>;
  e: WfEdgeTuple[];
}

export interface AskEdge {
  id: number;
  from: number;
  to: number;
  meters: number;
  width: number;
  stepFree: boolean;
  needsRamp: boolean;
  instruction: string;
}

export interface AskRoute {
  edges: AskEdge[];
  exitNode: number;
  exitName: string;
  meters: number;
}

export interface RampState {
  rampDeployed: boolean;
  source: 'server' | 'local';
  updatedAt: string | null;
}

export function toAskEdges(floor: WfFloor): AskEdge[] {
  return floor.e.map(([id, from, to, meters, width, stepFree, needsRamp, instruction]) => ({
    id, from, to, meters, width,
    stepFree: stepFree === 1,
    needsRamp: needsRamp === 1,
    instruction,
  }));
}

/** 按当前模式、轮椅净宽与坡板状态筛选可通行的公开有向通道。 */
export function usableEdges(
  edges: AskEdge[],
  mode: AskMode,
  width: number | null,
  rampDeployed: boolean,
): AskEdge[] {
  return edges.filter((edge) => {
    if (edge.needsRamp && !rampDeployed) return false;
    if (mode === 'step-free') {
      if (!edge.stepFree) return false;
      // 净宽相等可以通行。
      if (width !== null && edge.width < width) return false;
    }
    return true;
  });
}

function compareEdgeSeq(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/**
 * 在获准公开的有向图上求“总路程最短”的离场路线。
 * 同长时先比出口编号（较小者优先），再比通道编号序列（字典序较小者优先）。
 * 图规模为个位数节点与十条级通道，直接枚举简单路径即可完整兑现排序规则，
 * 不依赖任何隐含的遍历顺序。
 */
export function findRoute(
  floor: WfFloor,
  startNode: number,
  mode: AskMode,
  width: number | null,
  rampDeployed: boolean,
): AskRoute | null {
  const all = toAskEdges(floor);
  const allowed = usableEdges(all, mode, width, rampDeployed);
  const exitNames = floor.x;
  const adjacency = new Map<number, AskEdge[]>();
  for (const edge of allowed) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge);
    adjacency.set(edge.from, list);
  }
  for (const list of adjacency.values()) list.sort((a, b) => a.id - b.id);

  type Best = { meters: number; exitNode: number; seq: number[]; edges: AskEdge[] };
  const holder: { best: Best | null } = { best: null };
  const visited = new Set<number>([startNode]);

  const dfs = (node: number, meters: number, seq: number[], path: AskEdge[]): void => {
    if (exitNames[String(node)] && path.length > 0) {
      const candidate: Best = { meters, exitNode: node, seq: seq.slice(), edges: path.slice() };
      const current = holder.best;
      if (
        current === null ||
        candidate.meters < current.meters ||
        (candidate.meters === current.meters && candidate.exitNode < current.exitNode) ||
        (candidate.meters === current.meters && candidate.exitNode === current.exitNode &&
          compareEdgeSeq(candidate.seq, current.seq) < 0)
      ) {
        holder.best = candidate;
      }
      // 出口节点仍可能继续向外连边；本题出口即终点，到达后不再延伸。
      return;
    }
    for (const edge of adjacency.get(node) ?? []) {
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      seq.push(edge.id);
      path.push(edge);
      dfs(edge.to, meters + edge.meters, seq, path);
      path.pop();
      seq.pop();
      visited.delete(edge.to);
    }
  };

  dfs(startNode, 0, [], []);
  const best = holder.best;
  if (!best) return null;
  return {
    edges: best.edges,
    exitNode: best.exitNode,
    exitName: exitNames[String(best.exitNode)],
    meters: best.meters,
  };
}
