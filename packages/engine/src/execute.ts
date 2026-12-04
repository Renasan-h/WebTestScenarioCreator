import type { Scenario, ScenarioNode } from "../../schema/src/scenario";
import { validateGraph } from "../../schema/src/scenario";

/**
 * ランナーから通知する実行ライフサイクルイベント。
 */
export type ExecutionEvent =
  | { type: "run.started"; runId: string }
  | { type: "node.paused"; runId: string; nodeId: string }
  | { type: "node.started"; runId: string; nodeId: string }
  | { type: "node.completed"; runId: string; nodeId: string; durationMs: number }
  | { type: "node.failed"; runId: string; nodeId: string; message: string }
  | { type: "run.finished"; runId: string; status: "completed" | "failed" | "cancelled" };
/**
 * ノード操作の実行関数。条件ノードでは真偽値を返す。
 */
export type ExecuteAction = (node: ScenarioNode) => Promise<boolean | void>;

/**
 * 開始ノードから接続をたどり、シナリオを順次実行する。
 * @param s - 実行対象シナリオ。
 * @param action - 各ノードの操作を実行する関数。
 * @param emit - 実行イベント通知先。
 * @param runId - 実行識別子。
 * @param beforeNode - ノード実行前のデバッグ制御。
 * @param signal - 停止要求を受け取るシグナル。
 * @throws グラフ検証またはノード実行に失敗した場合。
 */
export async function executeScenario(s: Scenario, action: ExecuteAction, emit: (e: ExecutionEvent) => void, runId = crypto.randomUUID(), beforeNode?: (node: ScenarioNode, notifyPaused: () => void) => Promise<void>, signal?: AbortSignal): Promise<void> {
  const problems = validateGraph(s);
  if (problems.length) throw new Error(problems.join("; "));
  const nodes = new Map(s.nodes.map(n => [n.id, n]));
  // 通常接続と条件分岐を分け、分岐先は判定結果で決定する。
  const next = new Map(s.edges.filter(e => e.sourceHandle !== "true" && e.sourceHandle !== "false").map(e => [e.source, e.target]));
  let id: string | undefined = s.nodes.find(n => n.type === "start")!.id;
  emit({ type: "run.started", runId });
  // 停止要求を検出した時点で終了イベントを通知する。
  const stopped = () => {
    if (!signal?.aborted) return false;
    emit({ type: "run.finished", runId, status: "cancelled" });
    return true;
  };
  while (id) {
    if (stopped()) return;
    const node = nodes.get(id)!;
    if (beforeNode) {
      await beforeNode(node, () => emit({ type: "node.paused", runId, nodeId: node.id }));
    }
    if (stopped()) return;
    const started = Date.now();
    emit({ type: "node.started", runId, nodeId: id });
    try {
      const result = await action(node);
      if (stopped()) return;
      if (node.type === "condition") {
        const branch = result === true ? "true" : "false";
        const edge = s.edges.find(e => e.source === node.id && e.sourceHandle === branch);
        if (!edge) throw new Error("Missing condition branch: " + branch);
        next.set(node.id, edge.target);
      }
      emit({ type: "node.completed", runId, nodeId: id, durationMs: Date.now() - started });
    } catch (error) {
      if (stopped()) return;
      emit({ type: "node.failed", runId, nodeId: id, message: String(error) });
      emit({ type: "run.finished", runId, status: "failed" });
      throw error;
    }
    id = next.get(id);
  }
  emit({ type: "run.finished", runId, status: "completed" });
}
