import { useEffect, useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import type { Scenario } from "../../packages/schema/src/scenario";

/**
 * 一覧表示用のシナリオ情報。パス、内部名、分類を保持する。
 */
export type ScenarioEntry = { path: string; name: string; category: string };

/**
 * TOP画面に渡す状態と操作コールバック。
 */
type Props = {
  directory: string;
  onDirectoryChange: (directory: string) => void;
  selectedPath: string | null;
  scenario: Scenario;
  busy: boolean;
  cleanupPending: boolean;
  stopping: boolean;
  message: string;
  logs: string[];
  errors: string[];
  onSelect: (path: string) => void;
  onDeleted: (path: string) => void;
  onOpen: () => void;
  onEdit: () => void;
  onDebug: () => void;
  onRun: () => void;
  onStop: () => void;
};

/**
 * 分類ツリーの一階層。直下のシナリオと子分類を保持する。
 */
type CategoryBranch = { scenarios: ScenarioEntry[]; children: Map<string, CategoryBranch> };
/**
 * シナリオと空分類の一覧から表示用の階層ツリーを構築する。
 * @param entries - シナリオ一覧。
 * @param categories - 実フォルダーの分類一覧。
 * @returns 表示用ツリーのルート。
 */
function categoryTree(entries: ScenarioEntry[], categories: string[]): CategoryBranch {
  const root: CategoryBranch = { scenarios: [], children: new Map() };
  for (const category of categories) {
    let current = root;
    for (const name of category.split('/')) {
      if (!current.children.has(name)) current.children.set(name, { scenarios: [], children: new Map() });
      current = current.children.get(name)!;
    }
  }
  for (const entry of entries) {
    const names = (entry.category || "未分類").split("/").filter(Boolean);
    let current = root;
    for (const name of names.length ? names : ["未分類"]) {
      if (!current.children.has(name)) current.children.set(name, { scenarios: [], children: new Map() });
      current = current.children.get(name)!;
    }
    current.scenarios.push(entry);
  }
  return root;
}
/**
 * 子分類を含めたシナリオ件数を再帰的に集計する。
 */
function countCategory(branch: CategoryBranch): number {
  return branch.scenarios.length + [...branch.children.values()].reduce((count, child) => count + countCategory(child), 0);
}
/**
 * 分類ツリーを再帰描画し、選択・ドラッグ・右クリックを処理する。
 */
function CategoryList({ branch, depth, selectedPath, onSelect, prefix, onMove, onContext, onCategoryContext, disabled }: { branch: CategoryBranch; depth: number; selectedPath: string | null; onSelect: (path: string) => void; prefix: string; onMove: (path: string, category: string) => void; onContext: (path: string, x: number, y: number) => void; onCategoryContext: (category: string, x: number, y: number) => void; disabled: boolean }) {
  return <>{branch.scenarios.map(entry => <button key={entry.path} className={"scenario-list-item" + (selectedPath === entry.path ? " is-selected" : "")} disabled={disabled} draggable={!disabled} onDragStart={e => { e.dataTransfer.setData("application/x-pflow", entry.path); e.dataTransfer.setData("text/plain", entry.path); e.dataTransfer.effectAllowed = "move"; }} onContextMenu={e => { e.preventDefault(); if (!disabled) onContext(entry.path, e.clientX, e.clientY); }} onClick={() => onSelect(entry.path)} title={entry.path} aria-label={entry.name} style={{ display: "flex", minWidth: 0, width: "100%" }}><span>◇</span><span style={{ flex: "1 1 50%", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.name}</span><span title={entry.path.split(/[\\/]/).pop()} style={{ flex: "1 1 50%", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: 0.65, fontSize: "0.85em" }}>{entry.path.split(/[\\/]/).pop()}</span></button>)}
    {[...branch.children.entries()].sort(([a], [b]) => a.localeCompare(b, "ja")).map(([name, child]) => <details key={name} open={depth < 1} className="scenario-category">
      <summary onContextMenu={e => { e.preventDefault(); if (!disabled && !prefix) onCategoryContext(name, e.clientX, e.clientY); }} onDragOver={e => { if (!disabled && (e.dataTransfer.types.includes("application/x-pflow") || e.dataTransfer.types.includes("text/plain"))) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } }} onDrop={e => { e.preventDefault(); e.stopPropagation(); const path = (e.dataTransfer.getData("application/x-pflow") || e.dataTransfer.getData("text/plain")); if (!disabled && path) onMove(path, prefix ? prefix + "/" + name : name === "未分類" ? "" : name); }}>▸ {name} <small>{countCategory(child)}</small></summary>
      <div className="scenario-tree-nested"><CategoryList branch={child} depth={depth + 1} selectedPath={selectedPath} onSelect={onSelect} prefix={prefix ? prefix + "/" + name : name} onMove={onMove} onContext={onContext} onCategoryContext={onCategoryContext} disabled={disabled}/></div>
    </details>)}
  </>;
}

/**
 * シナリオ一覧、カテゴリ管理、実行操作を提供するTOP画面。
 */
export function ScenarioHome({ directory, onDirectoryChange, selectedPath, scenario, busy, cleanupPending, stopping, message, logs, errors, onSelect, onDeleted, onOpen, onEdit, onDebug, onRun, onStop }: Props) {
  const [entries, setEntries] = useState<ScenarioEntry[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [categoryModal, setCategoryModal] = useState(false);
  const [menu, setMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  const [deletePath, setDeletePath] = useState<string | null>(null);
  const [categoryMenu, setCategoryMenu] = useState<{ category: string; x: number; y: number } | null>(null);
  const [categoryAction, setCategoryAction] = useState<{ category: string; rename: boolean } | null>(null);
  const [categoryName, setCategoryName] = useState("");
  const [renameName, setRenameName] = useState("");
  const [changing, setChanging] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!directory) { setEntries([]); setCategories([]); setError(""); return; }
    // フォルダー変更後に古い非同期応答が一覧を上書きしないようにする。
    let cancelled = false;
    setLoading(true);
    void invoke<string[]>("list_scenario_categories", { directory }).then(result => { if (!cancelled) setCategories(Array.isArray(result) ? result : []); }).catch(() => { if (!cancelled) setCategories([]); });
    invoke<ScenarioEntry[]>("list_scenario_files", { directory })
      .then(result => { if (!cancelled) { setEntries(result); setError(""); } })
      .catch(reason => { if (!cancelled) { setEntries([]); setError("シナリオの検索に失敗しました: " + String(reason)); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [directory, reload]);

  // 管理一覧にない個別読込ファイルも選択中は表示する。
  const allEntries = useMemo(() => {
    if (selectedPath && !entries.some(entry => entry.path === selectedPath)) {
      return [{ path: selectedPath, name: scenario.metadata.name, category: "個別に開いたシナリオ" }, ...entries];
    }
    return entries;
  }, [entries, selectedPath, scenario.metadata.name]);

  const tree = useMemo(() => categoryTree(allEntries.filter(entry => entry.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()) || entry.category.toLocaleLowerCase().includes(query.toLocaleLowerCase())), categories), [allEntries, query, categories]);

  /**
   * ファイル操作中の状態を管理し、成功時に一覧更新、失敗時にエラー表示を行う。
   */
  async function mutate(action: () => Promise<void>) {
    if (busy || changing || !directory) return;
    setChanging(true); setError("");
    try { await action(); setReload(v => v + 1); }
    catch (reason) { setError("変更失敗: " + String(reason)); }
    finally { setChanging(false); }
  }
  /**
   * 管理内のシナリオを移動または名前変更する。
   * @param path - 移動元ファイルパス。
   * @param category - 移動先分類。空文字はルート。
   * @param name - 名前変更時の新しい名前。
   */
  function move(path: string, category: string, name?: string) {
    const entry = entries.find(entry => entry.path === path);
    if (!entry) return;
    if (name === undefined && (entry.category === "未分類" ? "" : entry.category) === category) return;
    void mutate(async () => {
      const next = await invoke<string>("relocate_scenario_file", { directory, path, category, name: name ?? null });
      setEntries(current => current.map(entry => entry.path === path ? { ...entry, path: next, category: category || "未分類", name: name ?? entry.name } : entry));
      if (selectedPath === path) onSelect(next);
    });
  }
  /**
   * 管理フォルダー選択ダイアログを開く。
   */
  async function pickDirectory() {
    if (busy) return;
    try {
      const result = await open({ directory: true, multiple: false, title: "シナリオフォルダーを選択" });
      if (typeof result === "string") onDirectoryChange(result);
    } catch (reason) { setError("ディレクトリ選択に失敗しました: " + String(reason)); }
  }

  return <main className="home-layout" aria-label="TOP画面" onClick={() => { setMenu(null); setCategoryMenu(null); }} onKeyDown={e => { if (e.key === "Escape" && !changing) { setMenu(null); setCategoryMenu(null); setCategoryAction(null); setCategoryModal(false); setDeletePath(null); } }}>
    <aside className="home-sidebar" aria-label="シナリオ一覧">
      <div className="home-sidebar-title"><span className="panel-kicker">SCENARIOS</span><strong>シナリオ一覧</strong><span className="home-count">{allEntries.length}</span></div>
      <button className="home-directory-button" disabled={busy || changing} onClick={pickDirectory}>▣ ディレクトリを選択</button>
      <div className="directory-location" title={directory || "未選択"}>{directory || "フォルダーが選択されていません"}</div>
      <div className="home-sidebar-actions">
        <button onClick={() => setReload(value => value + 1)} disabled={!directory || loading || busy} aria-label="シナリオ一覧を更新">↻ 更新</button>
        <button onClick={onOpen} disabled={busy || changing}>↗ ファイルを開く</button>
      </div>
      <input aria-label="シナリオ検索" placeholder="シナリオを検索…" value={query} onChange={event => setQuery(event.target.value)}/>
      <div className="scenario-tree">
        {loading && <p>シナリオを読み込み中…</p>}
        {error && <p className="home-error" role="alert">{error}</p>}
        {!loading && countCategory(tree) === 0 && <p>一覧が空です。ディレクトリを指定するか、ファイルを開いてください。</p>}
        <div onDragOver={e => { if (!busy && !changing && (e.dataTransfer.types.includes("application/x-pflow") || e.dataTransfer.types.includes("text/plain"))) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } }} onDrop={e => { e.preventDefault(); const path = (e.dataTransfer.getData("application/x-pflow") || e.dataTransfer.getData("text/plain")); if (path) move(path, ""); }} className="scenario-root-drop">未分類へ移動</div>
        <CategoryList branch={tree} depth={0} selectedPath={selectedPath} onSelect={onSelect} prefix="" onMove={move} onContext={(path, x, y) => { setCategoryMenu(null); if (entries.some(e => e.path === path)) setMenu({ path, x, y }); }} onCategoryContext={(category, x, y) => { setMenu(null); if (categories.includes(category) && category !== "未分類") setCategoryMenu({ category, x, y }); }} disabled={busy || changing}/>
      </div>
      <button className="home-new-button" disabled={!directory || busy || changing} onClick={() => { setCategoryName(""); setError(""); setCategoryModal(true); }}>＋ カテゴリ追加</button>
    </aside>
    {menu && <div role="menu" style={{ position: "fixed", zIndex: 100, left: Math.min(menu.x, window.innerWidth - 180), top: Math.min(menu.y, window.innerHeight - 60), padding: 0, background: "transparent", border: "none" }}>
      <button role="menuitem" onClick={() => { setError(""); setDeletePath(menu.path); setMenu(null); }}>ファイルを削除</button>
    </div>}
    {categoryMenu && <div role="menu" style={{ position: "fixed", zIndex: 100, left: Math.max(0, Math.min(categoryMenu.x, window.innerWidth - 180)), top: Math.max(0, Math.min(categoryMenu.y, window.innerHeight - 90)), display: "grid", gap: 4, background: "transparent" }}>
      <button role="menuitem" onClick={() => { setError(""); setCategoryName(categoryMenu.category); setCategoryAction({ category: categoryMenu.category, rename: true }); }}>カテゴリ名変更</button>
      <button role="menuitem" onClick={() => { setError(""); setCategoryAction({ category: categoryMenu.category, rename: false }); }}>カテゴリ削除</button>
    </div>}
    {categoryAction && <div className="home-modal-overlay">
      <form role="dialog" aria-modal="true" aria-label={categoryAction.rename ? "カテゴリ名変更" : "カテゴリ削除確認"} className="home-modal" onSubmit={e => { e.preventDefault(); void mutate(async () => {
        await invoke(categoryAction.rename ? "rename_scenario_category" : "delete_scenario_category", { directory, category: categoryAction.category, ...(categoryAction.rename ? { name: categoryName.trim() } : {}) });
        setCategoryAction(null);
      }); }}>
        <div className="home-modal-heading"><div><h3>{categoryAction.rename ? "カテゴリ名変更" : "カテゴリ削除確認"}</h3><p>空のカテゴリのみ操作できます。</p></div></div>
        {categoryAction.rename ? <div className="home-modal-fields"><label>カテゴリ名<input autoFocus aria-label="カテゴリ名" value={categoryName} onChange={e => setCategoryName(e.target.value)} disabled={changing}/></label></div> : <p>{categoryAction.category} を削除しますか？</p>}
        {error && <p className="home-modal-error" role="alert">{error}</p>}
        <div className="home-modal-actions"><button type="button" disabled={changing} onClick={() => setCategoryAction(null)}>キャンセル</button><button type="submit" className={categoryAction.rename ? "run-button" : "home-delete-button"} disabled={changing || (categoryAction.rename && !categoryName.trim())}>{categoryAction.rename ? "変更" : "削除"}</button></div>
      </form>
    </div>}
    {categoryModal && <div className="home-modal-overlay" onClick={e => { if (e.target === e.currentTarget && !changing) setCategoryModal(false); }}>
      <form role="dialog" aria-modal="true" aria-label="カテゴリ追加" className="home-modal" onSubmit={e => { e.preventDefault(); if (categoryName.trim()) void mutate(async () => { await invoke("create_scenario_category", { directory, category: "", name: categoryName.trim() }); setCategoryModal(false); }); }}>
        <div className="home-modal-heading"><span className="home-modal-icon" aria-hidden="true">＋</span><div><h3>カテゴリ追加</h3><p>シナリオを分類するカテゴリを追加します。</p></div><button type="button" className="home-modal-close" aria-label="閉じる" disabled={changing} onClick={() => setCategoryModal(false)}>×</button></div>
        <div className="home-modal-fields">
          <label>カテゴリ名<input autoFocus aria-label="カテゴリ名" placeholder="例：ログイン関連" value={categoryName} onChange={e => setCategoryName(e.target.value)} disabled={changing}/></label>
        </div>
        {error && <p className="home-modal-error" role="alert">{error}</p>}
        <div className="home-modal-actions"><button type="button" disabled={changing} onClick={() => setCategoryModal(false)}>キャンセル</button><button className="run-button" type="submit" disabled={changing || !categoryName.trim()}>{changing ? "追加中…" : "追加"}</button></div>
      </form>
    </div>}
    {deletePath && <div className="home-modal-overlay" onClick={e => { if (e.target === e.currentTarget && !changing) setDeletePath(null); }}>
      <div role="dialog" aria-modal="true" aria-label="ファイル削除確認" className="home-modal">
        <div className="home-modal-heading"><div><h3>ファイルを完全に削除しますか？</h3><p>この操作は元に戻せません。</p></div><button className="home-modal-close" aria-label="閉じる" disabled={changing} onClick={() => setDeletePath(null)}>×</button></div>
        <p>{deletePath}</p>
        {error && <p className="home-modal-error" role="alert">{error}</p>}
        <div className="home-modal-actions"><button autoFocus disabled={changing} onClick={() => setDeletePath(null)}>キャンセル</button><button className="home-delete-button" disabled={changing} onClick={() => void mutate(async () => { await invoke("delete_scenario_file", { directory, path: deletePath }); onDeleted(deletePath); setDeletePath(null); })}>{changing ? "削除中…" : "削除"}</button></div>
      </div>
    </div>}
    <section className="home-content">
      <div className="home-page-heading">
        <div><div className="panel-kicker">WORKSPACE / OVERVIEW</div><h1>シナリオを選択して実行</h1><p>フォルダーからテストを選び、実行・編集・デバッグを切り替えられます。</p></div>
      </div>
      <section className="home-scenario-card" aria-label="選択中のシナリオ">
        <div className="home-card-icon">◇</div>
        <div className="home-card-main">
          <div className="panel-kicker">CURRENT SCENARIO</div>
          <h2>{selectedPath ? scenario.metadata.name : "シナリオを選択してください"}</h2>
          <p>{selectedPath ?? "左側の一覧から選択するか、「新しいシナリオ」を作成してください。"}</p>
          <div className="home-metrics">
            <span><strong>{scenario.nodes.length}</strong> ノード</span>
            <span><strong>{scenario.edges.length}</strong> 接続</span>
            <span><strong>{scenario.settings.browser === "edge" ? "Edge" : "Chromium"}</strong> ブラウザ</span>
          </div>
          {errors.length > 0 && selectedPath && <p className="home-validation">⚠ 接続の確認が必要です（{errors.length}件）</p>}
        </div>
        <div className="home-card-actions">
          <button className="run-button" disabled={!selectedPath || busy || changing || cleanupPending || stopping} onClick={onRun}>▶ 実行</button>
          <input aria-label="変更後のシナリオ名" placeholder="変更後の名前" value={renameName} onChange={e => setRenameName(e.target.value)}/>
          <button disabled={busy || changing || !renameName.trim() || !entries.some(e => e.path === selectedPath)} onClick={() => { const entry = entries.find(e => e.path === selectedPath); if (entry) move(entry.path, entry.category === "未分類" ? "" : entry.category, renameName.trim()); }}>名前変更</button>
          <button disabled={!selectedPath || busy || changing} onClick={onEdit}>✎ 編集する</button>
          <button disabled={!selectedPath || busy || changing} onClick={onDebug}>◇ デバッグ</button>
          {(busy || cleanupPending) && <button className="stop-button" disabled={stopping} onClick={onStop}>{cleanupPending ? "■ 停止再試行" : "■ 停止"}</button>}
        </div>
      </section>
      <div className="home-bottom-grid">
        <section className="home-info-panel"><div className="panel-kicker">QUICK START</div><h3>使い方</h3>
          <p><b>01</b> ディレクトリを選ぶと、サブフォルダー内の .pflow ファイルも一覧表示されます。</p>
          <p><b>02</b> シナリオを選び、「実行」でブラウザテストを開始します。</p>
          <p><b>03</b> 「編集する」ではノード編集、「デバッグ」ではステップ実行ができます。</p>
        </section>
        <section className="home-info-panel home-log-preview"><div className="panel-kicker">ACTIVITY</div><h3>実行状況</h3><p>{message}</p><pre>{logs.slice(-7).join("\n") || "ここに実行ログが表示されます。"}</pre></section>
      </div>
    </section>
  </main>;
}
