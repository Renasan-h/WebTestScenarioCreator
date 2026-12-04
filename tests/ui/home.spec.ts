import { expect, test } from "@playwright/test";

test("starts on TOP with scenario browser and compact navigation", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("main", { name: "TOP画面" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "シナリオ一覧" })).toBeVisible();
  await expect(page.getByRole("button", { name: "▣ ディレクトリを選択" })).toBeVisible();
  await expect(page.getByRole("button", { name: "＋ 新規" })).toBeVisible();
  await expect(page.getByRole("button", { name: "↗ 開く" })).toBeVisible();
  await expect(page.getByRole("button", { name: "ダークモードに切り替え" })).toBeVisible();
  await expect(page.getByRole("button", { name: "▶ 実行" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "保存" })).toHaveCount(0);
});

test("creates an editor scenario and navigates between three screens", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "＋ 新規" }).click();
  await expect(page.getByRole("main", { name: "TOP画面" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保存" })).toBeVisible();
  await expect(page.locator('[data-node-kind="start"]')).toBeVisible();
  await page.getByRole("button", { name: "🐞 デバッグ" }).click();
  await expect(page.getByRole("main", { name: "デバッグ画面" })).toBeVisible();
  await expect(page.getByRole("button", { name: "⏭ 次のステップ" })).toBeDisabled();
  await page.getByRole("button", { name: "⌂ TOPへ" }).click();
  await expect(page.getByRole("main", { name: "TOP画面" })).toBeVisible();
});

test("scenario directory selection persists as a preference", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("scenario-directory", "C:\\scenario-files");
    (window as typeof window & { __TAURI_INTERNALS__?: { invoke: (command: string) => Promise<unknown> } }).__TAURI_INTERNALS__ = {
      invoke: async (command: string) => {
        if (command === "list_scenario_files") return [
          { path: "C:\\scenario-files\\checkout.pflow", name: "注文フロー", category: "購入" },
          { path: "C:\\scenario-files\\login.pflow", name: "ログイン確認", category: "認証" },
        ];
        if (command === "read_scenario_file") return JSON.stringify({
          schemaVersion: "1.0",
          metadata: { id: "sample", name: "注文フロー", createdAt: "", updatedAt: "" },
          settings: { browser: "edge", headless: false, timeoutMs: 10000, viewport: { width: 1280, height: 720 } },
          variables: {},
          nodes: [
            { id: "start", type: "start", label: "開始", position: { x: 120, y: 100 }, config: {} },
            { id: "end", type: "end", label: "終了", position: { x: 120, y: 300 }, config: {} },
          ],
          edges: [{ id: "connection", source: "start", target: "end" }],
        });
        throw new Error("Unsupported command: " + command);
      },
    };
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "注文フロー" })).toBeVisible();
  await expect(page.getByRole("button", { name: "ログイン確認" })).toBeVisible();
  await page.getByRole("button", { name: "注文フロー" }).click();
  await expect(page.getByRole("heading", { name: "注文フロー" })).toBeVisible();
  await expect(page.getByRole("button", { name: "▶ 実行" })).toBeEnabled();
  await expect(page.getByText("C:\\scenario-files", { exact: true })).toBeVisible();
});


test("saving and reopening a branched scenario preserves graph and edited settings", async ({ page }) => {
  const filePath = "C:\\scenario-files\\branch.pflow";
  const fixture = {
    schemaVersion: "1.0",
    metadata: { id: "branch", name: "分岐確認", createdAt: "", updatedAt: "" },
    settings: { browser: "edge", headless: false, timeoutMs: 10000, viewport: { width: 1280, height: 720 } },
    variables: {},
    nodes: [
      { id: "start", type: "start", label: "開始", position: { x: 0, y: 0 }, config: {} },
      { id: "condition", type: "condition", label: "条件分岐", position: { x: 240, y: 0 }, config: { locator: { strategy: "css", value: "body" }, check: "textContains", expected: "Ready" } },
      { id: "end", type: "end", label: "終了", position: { x: 480, y: 0 }, config: {} },
    ],
    edges: [
      { id: "entry", source: "start", target: "condition" },
      { id: "yes", source: "condition", target: "end", sourceHandle: "true" },
      { id: "no", source: "condition", target: "end", sourceHandle: "false" },
    ],
  };
  await page.addInitScript(({ filePath, fixture }) => {
    localStorage.setItem("scenario-directory", "C:\\scenario-files");
    const storageKey = "test-pflow-content";
    if (!localStorage.getItem(storageKey)) localStorage.setItem(storageKey, JSON.stringify(fixture));
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      invoke: async (command: string, args?: { path?: string; content?: string }) => {
        if (command === "list_scenario_files") return [{ path: filePath, name: fixture.metadata.name, category: "" }];
        if (command === "read_scenario_file" && args?.path === filePath) return localStorage.getItem(storageKey);
        if (command === "write_scenario_file" && args?.path === filePath && typeof args.content === "string") {
          localStorage.setItem(storageKey, args.content);
          return;
        }
        throw new Error("Unsupported command: " + command);
      },
    } });
  }, { filePath, fixture });
  await page.goto("/");
  await page.getByRole("complementary", { name: "シナリオ一覧" }).getByRole("button", { name: "分岐確認" }).click();
  await expect(page.getByRole("heading", { name: "分岐確認" })).toBeVisible();
  await page.getByRole("button", { name: "✎ 編集する", exact: true }).click();
  await page.locator('[data-node-kind="condition"]').click();
  await page.getByLabel("比較文字列").fill("Completed");
  await page.getByLabel("スクリーンショットを撮影").check();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("contentinfo")).toContainText("保存しました");
  const saved = JSON.parse(await page.evaluate(() => localStorage.getItem("test-pflow-content")!));
  expect(saved.nodes).toEqual(fixture.nodes.map(node => node.id === "condition"
    ? { ...node, screenshot: true, config: { ...node.config, expected: "Completed" } }
    : node));
  expect(saved.edges).toEqual(fixture.edges);
  await page.reload();
  await page.getByRole("complementary", { name: "シナリオ一覧" }).getByRole("button", { name: "分岐確認" }).click();
  await expect(page.getByRole("heading", { name: "分岐確認" })).toBeVisible();
  await page.getByRole("button", { name: "✎ 編集する", exact: true }).click();
  await expect(page.locator(".canvas .react-flow__edge")).toHaveCount(3);
  await page.locator('[data-node-kind="condition"]').click();
  await expect(page.getByLabel("比較文字列")).toHaveValue("Completed");
  await expect(page.getByLabel("スクリーンショットを撮影")).toBeChecked();
});


test("exports all supported framework and language combinations through the save dialog", async ({ page }) => {
  await page.addInitScript(() => {
    const fixture = {
      schemaVersion: "1.0",
      metadata: { id: "export", name: "出力確認", createdAt: "", updatedAt: "" },
      settings: { browser: "edge", headless: true, timeoutMs: 10000, viewport: { width: 1280, height: 720 } },
      variables: {},
      nodes: [
        { id: "start", type: "start", label: "開始", position: { x: 0, y: 0 }, config: {} },
        { id: "nav", type: "navigate", label: "移動", position: { x: 200, y: 0 }, config: { url: "https://example.com" } },
        { id: "end", type: "end", label: "終了", position: { x: 400, y: 0 }, config: {} },
      ],
      edges: [{ id: "a", source: "start", target: "nav" }, { id: "b", source: "nav", target: "end" }],
    };
    localStorage.setItem("scenario-directory", "C:\\scenario-files");
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      invoke: async (command: string, args?: Record<string, unknown> | Uint8Array, ipc?: { headers?: HeadersInit }) => {
        if (command === "list_scenario_files") return [{ path: "C:\\scenario-files\\export.pflow", name: fixture.metadata.name, category: "" }];
        if (command === "read_scenario_file") return JSON.stringify(fixture);
        if (command === "plugin:dialog|save") {
          localStorage.setItem("export-dialog", JSON.stringify((args as Record<string, unknown> | undefined)?.options));
          if (localStorage.getItem("cancel-export") === "yes") return null;
          return "C:\\scenario-files\\" + ((args as Record<string, unknown> | undefined)?.options as { defaultPath: string }).defaultPath;
        }
        if (command === "plugin:fs|write_text_file") {
          const encodedPath = new Headers(ipc?.headers).get("path");
          if (!encodedPath || !(args instanceof Uint8Array)) {
            throw new Error("Unexpected FS IPC payload: " + JSON.stringify({ args, ipc }));
          }
          localStorage.setItem("export-write", JSON.stringify({
            path: decodeURIComponent(encodedPath),
            content: new TextDecoder().decode(args),
          }));
          return;
        }
        throw new Error("Unsupported command: " + command);
      },
    } });
  });
  await page.goto("/");
  await page.getByRole("complementary", { name: "シナリオ一覧" }).getByRole("button", { name: "出力確認" }).click();
  await page.getByRole("button", { name: "✎ 編集する", exact: true }).click();
  for (const [framework, language, suffix, extension, marker] of [
    ["playwright", "typescript", ".spec.ts", "ts", "@playwright/test"],
    ["playwright", "python", ".py", "py", "playwright.sync_api"],
    ["playwright", "java", ".java", "java", "com.microsoft.playwright"],
    ["selenium", "typescript", ".selenium.ts", "ts", "selenium-webdriver"],
    ["selenium", "python", ".selenium.py", "py", "from selenium import webdriver"],
    ["selenium", "java", ".selenium.java", "java", "org.openqa.selenium"],
    ["selenium", "javascript", ".selenium.mjs", "mjs", "selenium-webdriver"],
  ]) {
    await page.getByLabel("コード出力先").selectOption(framework);
    await page.getByLabel("出力言語").selectOption(language);
    await page.evaluate(() => { localStorage.removeItem("export-dialog"); localStorage.removeItem("export-write"); });
    await page.getByRole("button", { name: "コード出力", exact: true }).click();
    await expect.poll(() => page.evaluate(() => localStorage.getItem("export-write"))).not.toBeNull();
    const dialog = JSON.parse(await page.evaluate(() => localStorage.getItem("export-dialog")!));
    expect(dialog.defaultPath).toBe("出力確認" + suffix);
    expect(dialog.filters).toEqual([{ name: language, extensions: [extension] }]);
    await expect(page.getByRole("contentinfo")).toContainText("コードを出力しました: ");
    const write = JSON.parse(await page.evaluate(() => localStorage.getItem("export-write")!));
    expect(write.path).toBe("C:\\scenario-files\\出力確認" + suffix);
    expect(write.content).toContain(marker);
    expect(write.content).toContain("https://example.com");
  }
  await page.evaluate(() => {
    localStorage.setItem("cancel-export", "yes");
    localStorage.removeItem("export-dialog");
    localStorage.removeItem("export-write");
  });
  const status = page.getByRole("contentinfo");
  const previousStatus = await status.innerText();
  await page.getByRole("button", { name: "コード出力", exact: true }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("export-dialog"))).not.toBeNull();
  // A subsequent successful export proves that cancellation did not block the editor.
  await page.evaluate(() => localStorage.removeItem("cancel-export"));
  await expect(status).toHaveText(previousStatus);
  expect(await page.evaluate(() => localStorage.getItem("export-write"))).toBeNull();
  await page.getByRole("button", { name: "コード出力", exact: true }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("export-write"))).not.toBeNull();

});


test("creates a root category through the modal", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("scenario-directory", "C:/scenario-files");
    const categories = ["認証"];
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === "list_scenario_files") return [];
        if (command === "list_scenario_categories") return categories;
        if (command === "create_scenario_category") {
          localStorage.setItem("category-request", JSON.stringify(args));
          categories.push(String(args?.name));
          return;
        }
        if (command === "plugin:dialog|save") {
          localStorage.setItem("scenario-save-options", JSON.stringify(args?.options));
          return null;
        }
        throw new Error("Unsupported command: " + command);
      },
    } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "＋ カテゴリ追加" }).click();
  await expect(page.getByLabel("作成先分類")).toHaveCount(0);
  await page.getByLabel("カテゴリ名").fill("正常系");
  await page.getByRole("button", { name: "追加", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "カテゴリ追加" })).toHaveCount(0);
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem("category-request")!))).toMatchObject({ category: "", name: "正常系" });
  await expect(page.locator(".scenario-category > summary").filter({ hasText: "正常系" })).toBeVisible();
});


test("scenario context menu confirms deletion and displays filename", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("scenario-directory", "C:/scenario-files");
    let entries = [{ path: "C:/scenario-files/testfilename.pflow", name: "確認用", category: "未分類" }];
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === "list_scenario_files") return entries;
        if (command === "list_scenario_categories") return [];
        if (command === "delete_scenario_file") {
          localStorage.setItem("deleted-path", String(args?.path));
          entries = [];
          return;
        }
        throw new Error(command);
      },
    } });
  });
  await page.goto("/");
  const item = page.getByRole("button", { name: "確認用", exact: true });
  await expect(item.getByText("testfilename.pflow")).toBeVisible();
  await item.click({ button: "right" });
  await expect(page.getByRole("menu")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(page.getByRole("menu")).toHaveCSS("padding", "0px");
  await page.getByRole("menuitem", { name: "ファイルを削除" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "キャンセル" }).click();
  await expect(item).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("deleted-path"))).toBeNull();
  await item.click({ button: "right" });
  await page.getByRole("menuitem", { name: "ファイルを削除" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "削除", exact: true }).click();
  await expect(item).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("deleted-path"))).toBe("C:/scenario-files/testfilename.pflow");
});


test("moves a scenario to an empty category and back to root", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("scenario-directory", "C:/scenario-files");
    let entry = { path: "C:/scenario-files/move.pflow", name: "移動確認", category: "未分類" };
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === "list_scenario_files") return [entry];
        if (command === "list_scenario_categories") return ["認証"];
        if (command === "relocate_scenario_file") {
          if (args?.path !== entry.path) throw new Error("Unexpected source");
          const category = String(args?.category);
          localStorage.setItem("move-request", JSON.stringify(args));
          entry = { ...entry, category: category || "未分類", path: "C:/scenario-files/" + (category ? category + "/" : "") + "move.pflow" };
          return entry.path;
        }
        throw new Error(command);
      },
    } });
  });
  await page.goto("/");
  const item = page.getByRole("button", { name: "移動確認", exact: true });
  const target = page.locator(".scenario-category > summary").filter({ hasText: "認証" });
  await item.dragTo(target);
  await expect(page.locator(".scenario-category").filter({ has: target }).getByRole("button", { name: "移動確認", exact: true })).toBeVisible();
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem("move-request")!))).toMatchObject({ path: "C:/scenario-files/move.pflow", category: "認証", name: null });
  await item.dragTo(page.getByText("未分類へ移動", { exact: true }));
  await expect(item).toHaveAttribute("title", "C:/scenario-files/move.pflow");
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem("move-request")!))).toMatchObject({ path: "C:/scenario-files/認証/move.pflow", category: "" });
});


test("renames and deletes an empty category through context menus", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("scenario-directory", "C:/scenario-files");
    let categories = ["認証", "使用中"];
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === "list_scenario_files") return [{ path: "C:/scenario-files/使用中/test.pflow", name: "保持対象", category: "使用中" }];
        if (command === "list_scenario_categories") return categories;
        if (command === "rename_scenario_category") {
          if (categories.includes(String(args?.name))) throw new Error("同名カテゴリ");
          categories = categories.map(c => c === args?.category ? String(args?.name) : c);
          return;
        }
        if (command === "delete_scenario_category") {
          if (args?.category === "使用中") throw new Error("空のカテゴリのみ操作できます");
          categories = categories.filter(c => c !== args?.category);
          return;
        }
        throw new Error(command);
      },
    } });
  });
  await page.goto("/");
  const category = (name: string) => page.locator(".scenario-category > summary").filter({ hasText: name });
  await category("認証").click({ button: "right" });
  await page.getByRole("menuitem", { name: "カテゴリ名変更" }).click();
  const rename = page.getByRole("dialog", { name: "カテゴリ名変更" });
  await rename.getByLabel("カテゴリ名").fill("使用中");
  await rename.getByRole("button", { name: "変更", exact: true }).click();
  await expect(rename.getByRole("alert")).toContainText("同名カテゴリ");
  await rename.getByLabel("カテゴリ名").fill("検索");
  await rename.getByRole("button", { name: "変更", exact: true }).click();
  await expect(category("検索")).toBeVisible();
  await expect(category("認証")).toHaveCount(0);
  await category("検索").click({ button: "right" });
  await page.getByRole("menuitem", { name: "カテゴリ削除" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "キャンセル" }).click();
  await expect(category("検索")).toBeVisible();
  await category("検索").click({ button: "right" });
  await page.getByRole("menuitem", { name: "カテゴリ削除" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "削除", exact: true }).click();
  await expect(category("検索")).toHaveCount(0);
  await category("使用中").click({ button: "right" });
  await page.getByRole("menuitem", { name: "カテゴリ削除" }).click();
  const deletion = page.getByRole("dialog", { name: "カテゴリ削除確認" });
  await deletion.getByRole("button", { name: "削除", exact: true }).click();
  await expect(deletion.getByRole("alert")).toContainText("空のカテゴリのみ");
  await deletion.getByRole("button", { name: "キャンセル" }).click();
  await expect(page.getByRole("button", { name: "保持対象", exact: true })).toBeVisible();
});
