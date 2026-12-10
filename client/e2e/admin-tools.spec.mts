import http from "node:http";
import { deflateSync } from "node:zlib";

import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type {
  BatchTimelineItemsParams,
  CollectionNodeDto,
  CollectionTreeDto,
  CreateCollectionParams,
  ItemCollectionsDto,
  MergeCollectionParams,
  MoveCollectionParams,
  RenameCollectionParams,
  StartSyncParams,
  SyncRunDto,
  TimelineItemClient,
} from "@timeline/contracts";
import {
  SyncServiceType,
  UNCATEGORIZED_COLLECTION_ID,
} from "@timeline/contracts";

import { readClientConfig } from "../config.mjs";

const clientConfig = readClientConfig();

test.use({ timezoneId: "UTC" });
const COVER_URL =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='360'%3E%3Crect width='640' height='360' fill='tomato'/%3E%3C/svg%3E";
const STEAM_COVER_URL =
  "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/400/library_600x900.jpg";

async function backend(page: Page) {
  page.on("pageerror", (error) =>
    console.error(`Browser error: ${error.message}`),
  );
  const state = {
    syncServices: [
      { id: "feed", label: "博客", enabled: true },
      { id: "empty", label: "博客", enabled: true },
      { id: "paused", label: "已停用来源", enabled: false },
    ],
    loggedIn: true,
    failLogout: false,
    failServices: false,
    serviceLabels: ["feed", "github"],
    expireLogs: false,
    expireSync: false,
    loseAcceptance: false,
    failTimelinePage: null as number | null,
    multiPage: false,
    archiveItems: null as TimelineItemClient[] | null,
    collections: [] as Omit<CollectionNodeDto, "itemCount">[],
    memberships: new Map<string, string[]>(),
    logCount: 1,
    loginGate: null as Promise<void> | null,
    servicesGate: null as Promise<void> | null,
    timelineGate: null as Promise<void> | null,
    logsGate: null as Promise<void> | null,
    run: null as SyncRunDto | null,
    history: [] as SyncRunDto[],
    requests: [] as {
      path: string;
      method: string;
      view: string | null;
      page: string | null;
      search: string | null;
      serviceLabel: string | null;
      id: string | null;
      orderBy: string | null;
      collectionId: string | null;
    }[],
  };
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (
      ![
        "/login",
        "/logout",
        "/timeline-items",
        "/timeline-items/count",
        "/timeline-services",
        "/timeline-collections",
        "/admin/sync",
        "/admin/logs",
      ].includes(path) &&
      !/^\/timeline-items\/[^/]+(?:\/collections)?$/.test(path) &&
      !/^\/timeline-collections\/[^/]+(?:\/(?:parent|name|merge))?$/.test(path)
    )
      return route.continue();
    state.requests.push({
      path,
      method: request.method(),
      view: url.searchParams.get("view"),
      page: url.searchParams.get("page"),
      search: url.searchParams.get("search"),
      serviceLabel: url.searchParams.get("serviceLabel"),
      id: url.searchParams.get("id"),
      orderBy: url.searchParams.get("orderBy"),
      collectionId: url.searchParams.get("collectionId"),
    });
    const headers = {
      "access-control-allow-origin": "http://127.0.0.1:3100",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "cache-control": "private, no-store",
      "access-control-expose-headers": "x-timeline-view",
      ...(request.method() === "GET" &&
      url.searchParams.get("view") === "admin" &&
      !state.loggedIn
        ? { "x-timeline-view": "public" }
        : {}),
    };
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (path === "/timeline-services") {
      await state.servicesGate;
      return state.failServices
        ? route.fulfill({ status: 503, body: "unavailable", headers })
        : route.fulfill({
            json: [
              ...new Set([
                ...state.serviceLabels,
                ...(state.archiveItems ?? [])
                  .filter(
                    (item) =>
                      (state.loggedIn &&
                        url.searchParams.get("view") !== "public") ||
                      !item.is_secret,
                  )
                  .map((item) => item.label || item.sync_service_id),
              ]),
            ],
            headers,
          });
    }
    if (path === "/login") {
      if (request.method() === "POST") {
        state.loggedIn = true;
        return route.fulfill({ json: "您已登录", headers });
      }
      const isLoggedIn = state.loggedIn;
      await state.loginGate;
      return route.fulfill({ json: { isLoggedIn }, headers });
    }
    if (path === "/logout") {
      if (state.failLogout)
        return route.fulfill({ status: 500, body: "failed", headers });
      state.loggedIn = false;
      return route.fulfill({ json: "您已登出", headers });
    }
    if (path === "/admin/sync") {
      if (state.expireSync) {
        state.loggedIn = false;
        return route.fulfill({ status: 401, body: "expired", headers });
      }
      if (request.method() === "POST") {
        const selection: StartSyncParams | null = request.postDataJSON();
        if (!selection) return route.fulfill({ status: 400, headers });
        state.run = {
          id: "test-run",
          trigger: "manual",
          startedAt: new Date().toISOString(),
          finishedAt: null,
          status: "running",
          services: state.syncServices
            .filter(({ id }) => selection.serviceIds.includes(id))
            .map(({ id }) => ({
              id,
              type: SyncServiceType.FEED,
              status: "running",
            })),
        };
        if (state.loseAcceptance) return route.abort("failed");
        return route.fulfill({
          status: 202,
          json: { runId: state.run.id },
          headers,
        });
      }
      const serviceId = url.searchParams.get("serviceId");
      const current = state.run?.status === "running" ? state.run : null;
      const history = [
        ...(state.run?.finishedAt ? [state.run] : []),
        ...state.history,
      ];
      const filterRun = (run: SyncRunDto) => {
        if (!serviceId) return [run];
        const result = run.services.find(({ id }) => id === serviceId);
        return result
          ? [{ ...run, status: result.status, services: [result] }]
          : [];
      };
      return route.fulfill({
        json: {
          available: !current,
          reason: current ? "busy" : null,
          serviceId,
          services: state.syncServices,
          activeRunId: current?.id ?? null,
          completedRunIds: history.map(({ id }) => id),
          current: current ? (filterRun(current)[0] ?? null) : null,
          history: history.flatMap(filterRun),
        },
        headers,
      });
    }
    if (path === "/admin/logs") {
      if (state.expireLogs) {
        state.loggedIn = false;
        return route.fulfill({ status: 401, body: "expired", headers });
      }
      const records = Array.from({ length: state.logCount }, (_, index) => ({
        id: index + 1,
        timestamp: "2026-11-03T01:00:00.000Z",
        level: "error",
        module: "Sync",
        message:
          '<img src=x onerror="window.logInjected=true"> LOG-MARKER\nLOG-STACK-MARKER',
      })).filter(
        (record) =>
          (!url.searchParams.get("level") ||
            record.level === url.searchParams.get("level")) &&
          (!url.searchParams.get("module") ||
            record.module === url.searchParams.get("module")) &&
          (!url.searchParams.get("q") ||
            record.message
              .toLowerCase()
              .includes(url.searchParams.get("q")!.toLowerCase())),
      );
      await state.logsGate;
      return route.fulfill({ json: { records }, headers });
    }
    const isAdmin = state.loggedIn && url.searchParams.get("view") !== "public";
    const item = (id: string, secret: boolean) => ({
      id,
      content_id: id,
      sync_service_id: "feed",
      sync_service_type: SyncServiceType.FEED,
      collectionLabels: [],
      title: id,
      content: `<p>${id} body</p>`,
      is_secret: secret,
      url: "https://example.com/item",
      created_at: secret ? "2026-11-03T01:00:00Z" : "2026-10-03T01:00:00Z",
      updated_at: secret ? "2026-11-03T01:00:00Z" : "2026-10-03T01:00:00Z",
    });
    const publicItems = state.multiPage
      ? Array.from({ length: 25 }, (_, index) =>
          item(index ? `PUBLIC-${index}` : "PUBLIC", false),
        )
      : [item("PUBLIC", false)];
    const privateItems = state.multiPage
      ? Array.from({ length: 20 }, (_, index) =>
          item(index ? `PRIVATE-${index}` : "PRIVATE", true),
        )
      : [item("PRIVATE", true)];
    const knownItems = state.archiveItems ?? [...privateItems, ...publicItems];
    const visibleItems = knownItems.filter(
      (item) => isAdmin || !item.is_secret,
    );
    const ancestors = (id: string) => {
      const path: string[] = [];
      for (
        let node = state.collections.find((node) => node.id === id);
        node;
        node = state.collections.find(({ id }) => id === node?.parentId)
      ) {
        path.push(node.id);
      }
      return path;
    };
    const method = request.method();
    const itemId = path.split("/")[2];
    if (path === "/timeline-collections") {
      if (method === "POST") {
        const input: CreateCollectionParams = request.postDataJSON();
        const node = { ...input, id: crypto.randomUUID() };
        state.collections.push(node);
        return route.fulfill({
          status: 201,
          json: { ...node, itemCount: 0 },
          headers,
        });
      }
      const counts = new Map<string, number>();
      for (const { id } of visibleItems) {
        const scoped = new Set(
          (state.memberships.get(id) ?? []).flatMap(ancestors),
        );
        for (const collectionId of scoped) {
          counts.set(collectionId, (counts.get(collectionId) ?? 0) + 1);
        }
      }
      const nodes = state.collections
        .map((node) => ({ ...node, itemCount: counts.get(node.id) ?? 0 }))
        .filter(({ itemCount }) => isAdmin || itemCount > 0)
        .sort(
          (a, b) =>
            b.itemCount - a.itemCount ||
            a.name.localeCompare(b.name) ||
            a.id.localeCompare(b.id),
        );
      return route.fulfill({
        json: {
          totalCount: visibleItems.length,
          uncategorizedCount: visibleItems.filter(
            ({ id }) => !state.memberships.get(id)?.length,
          ).length,
          nodes,
        } satisfies CollectionTreeDto,
        headers,
      });
    }
    if (path.startsWith("/timeline-collections/")) {
      const node = state.collections.find(({ id }) => id === itemId);
      if (method === "DELETE" || path.endsWith("/merge")) {
        if (!node) {
          return route.fulfill({
            status: 404,
            body: "合集不存在",
            headers,
          });
        }
        const removed = new Set(
          state.collections
            .filter(({ id }) => ancestors(id).includes(node.id))
            .map(({ id }) => id),
        );
        const { targetId }: MergeCollectionParams =
          method === "DELETE" ? { targetId: null } : request.postDataJSON();
        state.collections = state.collections.filter(
          ({ id }) => !removed.has(id),
        );
        for (const [id, ids] of state.memberships) {
          const remaining = ids.filter(
            (collectionId) => !removed.has(collectionId),
          );
          if (
            targetId !== null &&
            remaining.length < ids.length &&
            !remaining.includes(targetId)
          ) {
            remaining.push(targetId);
          }
          state.memberships.set(id, remaining);
        }
        return route.fulfill({ status: 204, headers });
      }
      if (path.endsWith("/name")) {
        const { name }: RenameCollectionParams = request.postDataJSON();
        if (!node) {
          return route.fulfill({
            status: 404,
            body: "合集不存在",
            headers,
          });
        }
        node.name = name;
        return route.fulfill({ status: 204, headers });
      }
      const { parentId }: MoveCollectionParams = request.postDataJSON();
      if (!node || (parentId && ancestors(parentId).includes(node.id))) {
        return route.fulfill({
          status: 400,
          body: "不能将合集移到自身或后代下",
          headers,
        });
      }
      node.parentId = parentId;
      return route.fulfill({ status: 204, headers });
    }
    if (path === "/timeline-items/batch" && method === "POST") {
      const payload: BatchTimelineItemsParams = request.postDataJSON();
      const { action, itemIds } = payload;
      if (action === "delete") {
        state.archiveItems = knownItems.filter(
          ({ id }) => !itemIds.includes(id),
        );
      } else if (action === "make-private") {
        state.archiveItems = knownItems.map((item) =>
          itemIds.includes(item.id) ? { ...item, is_secret: true } : item,
        );
      } else {
        const { collectionIds } = payload;
        for (const id of itemIds) {
          const memberships = state.memberships.get(id) ?? [];
          state.memberships.set(
            id,
            action === "add-collections"
              ? [...new Set([...memberships, ...collectionIds])]
              : memberships.filter((membership) =>
                  ancestors(membership).every(
                    (parent) => !collectionIds.includes(parent),
                  ),
                ),
          );
        }
      }
      return route.fulfill({ status: 204, headers });
    }
    if (path.endsWith("/collections")) {
      if (method === "PATCH") {
        const { collectionIds }: ItemCollectionsDto = request.postDataJSON();
        state.memberships.set(itemId, collectionIds);
        return route.fulfill({ status: 204, headers });
      }
      return route.fulfill({
        json: { collectionIds: state.memberships.get(itemId) ?? [] },
        headers,
      });
    }
    if (itemId && (method === "PATCH" || method === "DELETE")) {
      state.archiveItems =
        method === "DELETE"
          ? knownItems.filter(({ id }) => id !== itemId)
          : knownItems.map((item) =>
              item.id === itemId
                ? { ...item, is_secret: request.postDataJSON().is_secret }
                : item,
            );
      return route.fulfill({ json: {}, headers });
    }

    const { searchParams } = url;
    const idFilter = searchParams.get("id");
    const collectionId = searchParams.get("collectionId");
    const allItems = visibleItems
      .filter((item) => {
        if (state.archiveItems && idFilter) return item.id === idFilter;
        const matchesSearch =
          !state.archiveItems ||
          ((!searchParams.has("serviceLabel") ||
            (item.label || item.sync_service_id) ===
              searchParams.get("serviceLabel")) &&
            (item.title ?? "").includes(searchParams.get("search") ?? ""));
        const matchesCollection =
          !collectionId ||
          (collectionId === UNCATEGORIZED_COLLECTION_ID
            ? !state.memberships.get(item.id)?.length
            : (state.memberships.get(item.id) ?? []).some((id) =>
                ancestors(id).includes(collectionId),
              ));
        return matchesSearch && matchesCollection;
      })
      .map((item) => {
        const direct = state.memberships.get(item.id) ?? [];
        const leaves = direct.filter(
          (id) =>
            !direct.some(
              (other) => other !== id && ancestors(other).includes(id),
            ),
        );
        return {
          ...item,
          collectionLabels: state.collections
            .filter(({ id }) => leaves.includes(id))
            .map(({ id, name }) => ({ id, name })),
        };
      });
    if (state.archiveItems) {
      const field =
        searchParams.get("orderBy") === "updated_at"
          ? "updated_at"
          : "created_at";
      allItems.sort((a, b) => b[field].localeCompare(a[field]));
    }
    if (path.endsWith("/count"))
      return route.fulfill({ json: allItems.length, headers });
    const pageIndex = Number(url.searchParams.get("page") ?? 0);
    if (pageIndex === state.failTimelinePage)
      return route.fulfill({ status: 500, body: "failed", headers });
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const items = allItems.slice(pageIndex * limit, (pageIndex + 1) * limit);
    if (isAdmin) await state.timelineGate;
    return route.fulfill({ json: items, headers });
  });
  return state;
}

async function recordDialogMotion(page: Page) {
  await page.addInitScript(() => {
    document.addEventListener("transitionrun", (event) => {
      const dialog = event.target;
      if (dialog instanceof HTMLDialogElement) {
        const property = `${event.propertyName}${event.pseudoElement}`;
        dialog.dataset.motion = `${dialog.dataset.motion ?? ""} ${property}`;
      }
    });
  });
}

async function showToolbarControls(page: Page) {
  const theme = page.getByRole("button", {
    name: "纸张浅色主题",
    includeHidden: true,
  });
  await expect(theme).toBeAttached();
  const trigger = page.getByRole("button", { name: "时间线菜单" });
  if (
    page.viewportSize()!.width < 640 &&
    (await trigger.getAttribute("aria-expanded")) === "false"
  )
    await trigger.click();
  await expect(theme).toBeVisible();
}

test("achievement cards and Steam portrait covers fit both themes and viewports", async ({
  page,
}, testInfo) => {
  if (testInfo.project.name === "mobile")
    await page.setViewportSize({ width: 360, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const state = await backend(page);
  const longTitle =
    "同名游戏与很长的追加内容标题 Long Game Achievement Title ".repeat(3);
  const definitions = [
    {
      platform: "psn",
      type: SyncServiceType.PSN_GAME_ACHIEVEMENT,
      kind: "platinum",
      label: "PSN",
      title: longTitle,
    },
    {
      platform: "psn",
      type: SyncServiceType.PSN_GAME_ACHIEVEMENT,
      kind: "all_achievements",
      label: "PSN",
      title: longTitle,
    },
    {
      platform: "xbox",
      type: SyncServiceType.XBOX_GAME_ACHIEVEMENT,
      kind: "mythic",
      label: "Xbox",
      title: "Xbox game",
    },
    {
      platform: "steam",
      type: SyncServiceType.STEAM_GAME_ACHIEVEMENT,
      kind: "all_achievements",
      label: "Steam",
      title: "Steam game",
    },
  ] as const;
  state.archiveItems = definitions.map((d, index) => ({
    id: `10000000-0000-4000-8000-00000000000${index}`,
    content_id: `${d.platform}:${d.kind}`,
    sync_service_id: d.label,
    sync_service_type: d.type,
    collectionLabels: [],
    title: d.title,
    label: d.label,
    content: d.kind,
    url:
      d.platform === "steam"
        ? "https://steamcommunity.com/stats/400/achievements/"
        : undefined,
    attachments: [
      {
        filename: "cover",
        url:
          d.platform === "steam"
            ? STEAM_COVER_URL
            : index === 0
              ? "https://example.com/missing-achievement-cover.jpg"
              : COVER_URL,
      },
    ],
    achievement: {
      platform: d.platform,
      gameId: "game",
      kind: d.kind,
      earnedCount: 54,
      totalCount: 54,
    },
    created_at: `2021-01-0${index + 1}T00:00:00Z`,
    updated_at:
      d.platform === "steam"
        ? "2021-02-01T00:00:00Z"
        : `2021-01-0${index + 1}T00:00:00Z`,
    is_secret: false,
  }));
  state.archiveItems.push({
    id: "10000000-0000-4000-8000-000000000004",
    content_id: "400",
    sync_service_id: "Steam reviews",
    sync_service_type: SyncServiceType.STEAM_GAME_REVIEW,
    collectionLabels: [],
    title: "推荐",
    content: "<p>Steam 评测正文</p>",
    attachments: [{ filename: "cover.jpg", url: STEAM_COVER_URL }],
    url: "https://steamcommunity.com/id/fixture/recommended/400/",
    created_at: "2021-01-05T00:00:00Z",
    updated_at: "2021-01-05T00:00:00Z",
  });
  await page.route(STEAM_COVER_URL, (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="steelblue"/></svg>',
    }),
  );
  await page.route("**/missing-achievement-cover.jpg", (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.goto("/");
  await expect(page.getByRole("article")).toHaveCount(5);
  await expect(page.getByText("白金奖杯", { exact: true })).toBeVisible();
  await expect(page.getByText("Mythic", { exact: true })).toBeVisible();
  await expect(page.getByText("全成就", { exact: true })).toHaveCount(2);
  await expect(page.getByText(/达成时 54\/54/)).toHaveCount(4);
  await expect(page.getByRole("img", { name: "暂无游戏封面" })).toBeVisible();
  const link = page.getByRole("link", { name: "Steam game · Steam 成就页面" });
  const steamCard = page.getByRole("article").filter({ has: link });
  const shine = steamCard.locator("span.-translate-x-full");
  const reviewCover = page.locator(
    'a[href="https://steamcommunity.com/app/400"] img',
  );
  for (const cover of [steamCard.locator("img"), reviewCover]) {
    await expect(cover).toHaveAttribute("src", STEAM_COVER_URL);
    await expect(cover).toHaveCSS("object-fit", "contain");
    await expect
      .poll(() => cover.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(600);
    const box = await cover.boundingBox();
    expect(box && box.height / box.width).toBeCloseTo(1.5);
  }
  const reviewText = page.getByText("Steam 评测正文");
  const textBox = await reviewText.boundingBox();
  const coverBox = await reviewCover.boundingBox();
  if (!textBox || !coverBox) throw new Error("Steam review is missing content");
  if (testInfo.project.name === "mobile")
    expect(textBox.y).toBeGreaterThanOrEqual(coverBox.y + coverBox.height);
  else expect(textBox.x).toBeGreaterThanOrEqual(coverBox.x + coverBox.width);
  if (testInfo.project.name === "desktop") {
    await test.step("trophy animation finishes through pointer exit and re-entry", async () => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const trophy = steamCard
        .getByText("全成就", { exact: true })
        .locator("..")
        .locator("span[aria-hidden=true]");
      await steamCard.hover();
      const playback = await trophy.evaluateHandle((element) => {
        const [animation] = element.getAnimations();
        if (!animation) throw new Error("Hover did not start the animation");
        // Slow playback so the pointer moves cannot race the end of the animation.
        animation.updatePlaybackRate(0.1);
        return animation;
      });

      await page.mouse.move(0, 0);
      expect(await playback.evaluate((animation) => animation.playState)).toBe(
        "running",
      );
      await steamCard.hover();
      expect(
        await trophy.evaluate(
          (element, animation) => element.getAnimations()[0] === animation,
          playback,
        ),
      ).toBe(true);

      await page.mouse.move(0, 0);
      await playback.evaluate(async (animation) => {
        animation.updatePlaybackRate(1);
        await animation.finished;
      });
      await steamCard.hover();
      expect(
        await trophy.evaluate(
          (element) => element.getAnimations()[0]?.playState,
        ),
      ).toBe("running");
      await page.mouse.move(0, 0);
      await page.emulateMedia({ reducedMotion: "reduce" });
    });
    await test.step("achievement shine returns smoothly after hover", async () => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await steamCard.hover();
      await expect(shine).toHaveCSS("translate", "100%");

      await page.mouse.move(0, 0);
      const returning = await shine.evaluateHandle((element) => {
        const [animation] = element.getAnimations();
        if (!animation)
          throw new Error("Pointer exit did not start the return transition");
        animation.pause();
        animation.currentTime =
          Number(animation.effect?.getTiming().duration) / 2;
        return animation;
      });
      const halfway = await shine.evaluate((element) =>
        parseFloat(getComputedStyle(element).translate),
      );
      expect(halfway).toBeGreaterThan(-100);
      expect(halfway).toBeLessThan(100);
      await returning.evaluate((animation) => animation.play());
      await expect(shine).toHaveCSS("translate", "-100%");
      await page.emulateMedia({ reducedMotion: "reduce" });
    });
  }
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await link.focus();
  await expect(link).toBeFocused();
  await expect(shine).toHaveCSS("translate", "100%");
  await link.evaluate((element) => element.blur());
  await expect(shine).toHaveCSS("translate", "-100%");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await link.focus();
  await expect(shine).toHaveCSS("translate", "-100%");
  expect(
    await shine.evaluate((element) => element.getAnimations().length),
  ).toBe(0);
  expect(
    await link.evaluate((node) => getComputedStyle(node).outlineStyle),
  ).not.toBe("none");
  for (const theme of ["dark", "paper"]) {
    await showToolbarControls(page);
    if ((await page.locator("html").getAttribute("data-theme")) !== theme)
      await page.getByRole("button", { name: "纸张浅色主题" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const menu = page.getByRole("button", { name: "时间线菜单" });
    if (
      (await menu.isVisible()) &&
      (await menu.getAttribute("aria-expanded")) === "true"
    )
      await menu.click();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`achievements-${theme}.png`),
      fullPage: true,
    });
  }
  await page.goto("/?orderBy=updated_at");
  await expect(steamCard.locator("time")).toHaveAttribute(
    "datetime",
    "2021-01-04T00:00:00Z",
  );
  await page.goto("/?search=" + encodeURIComponent("同名游戏 type:PSN"));
  await expect(page.getByRole("article")).toHaveCount(2);
  state.archiveItems[0]!.is_secret = true;
  state.loggedIn = false;
  await page.goto(
    "/?search=" + encodeURIComponent("id:" + state.archiveItems[0]!.id),
  );
  await expect
    .poll(() =>
      state.requests.some(
        (r) =>
          r.path === "/timeline-items" && r.id === state.archiveItems![0]!.id,
      ),
    )
    .toBe(true);
  await expect(page.getByRole("article")).toHaveCount(0);
  await expect(
    page.getByText("没有找到相关内容", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: longTitle })).toHaveCount(0);
});

const searchFixture = (): TimelineItemClient[] => [
  {
    id: "6f1e6c1a-6a1f-4b0e-8f3f-2a1e3f6c9d10",
    content_id: "travel",
    sync_service_id: "feed",
    sync_service_type: SyncServiceType.FEED,
    collectionLabels: [],
    title: "旅行文章",
    content: "<p>旅行内容</p>",
    created_at: "2025-01-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
    is_secret: false,
  },
  {
    id: "6f1e6c1a-6a1f-4b0e-8f3f-2a1e3f6c9d11",
    content_id: "reading",
    sync_service_id: "github",
    sync_service_type: SyncServiceType.FEED,
    collectionLabels: [],
    title: "读书评论",
    created_at: "2026-02-01T00:00:00Z",
    updated_at: "2025-12-01T00:00:00Z",
    is_secret: false,
  },
  {
    id: "6f1e6c1a-6a1f-4b0e-8f3f-2a1e3f6c9d12",
    content_id: "secret",
    sync_service_id: "feed",
    sync_service_type: SyncServiceType.FEED,
    collectionLabels: [],
    title: "私密旅行",
    created_at: "2024-03-01T00:00:00Z",
    updated_at: "2025-04-01T00:00:00Z",
    is_secret: true,
  },
];

const collectionIds = {
  travel: "ffc00000-0000-4000-8000-000000000001",
  photo: "ffc00000-0000-4000-8000-000000000002",
  street: "ffc00000-0000-4000-8000-000000000003",
  japan: "ffc00000-0000-4000-8000-000000000004",
  kyoto: "ffc00000-0000-4000-8000-000000000005",
  private: "ffc00000-0000-4000-8000-000000000006",
};

async function chooseCollection(page: Page, name: string) {
  await page.getByRole("button", { name: "筛选合集", exact: true }).click();
  await page
    .getByRole("dialog", { name: "筛选合集" })
    .getByRole("button")
    .filter({ has: page.getByText(name, { exact: true }) })
    .click();
}

test("collections can be created and assigned across branches", async ({
  page,
}) => {
  const state = await backend(page);
  state.archiveItems = [searchFixture()[0]];
  state.collections = [
    { id: collectionIds.photo, name: "摄影", parentId: null },
    { id: collectionIds.street, name: "街拍", parentId: collectionIds.photo },
  ];
  await page.goto("/");
  await page.getByRole("button", { name: "管理面板", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("tab", { name: "同步" }).press("End");
  await expect(panel.getByRole("tab", { name: "合集" })).toBeFocused();
  for (const [parent, name] of [
    ["全部", "旅行"],
    ["旅行", "京都"],
  ]) {
    await panel
      .getByRole("button", { name: "在" + parent + "下新建子合集" })
      .click();
    const input = panel.getByRole("textbox", { name: "合集名称" });
    await expect(input).toBeFocused();
    await input.fill(name);
    await input.press("Enter");
    await expect(panel.getByRole("group", { name, exact: true })).toBeVisible();
  }
  await panel.getByRole("button", { name: "关闭管理面板" }).click();

  async function editMembership() {
    await page.getByRole("button", { name: "feed", exact: true }).click();
    await page.getByRole("button", { name: "编辑合集" }).click();
    return page.getByRole("dialog", { name: "编辑合集" });
  }
  const editor = await editMembership();
  await editor.getByRole("checkbox", { name: "京都" }).check();
  await editor.getByRole("checkbox", { name: "街拍" }).check();
  await expect(editor.getByRole("checkbox", { name: "旅行" })).toBeChecked();
  await expect(editor.getByRole("checkbox", { name: "摄影" })).toBeChecked();
  await editor.getByRole("button", { name: "保存" }).click();
  await expect(editor).toBeHidden();
  const labels = page.getByRole("list", { name: "归属合集" });
  await expect(labels.getByText("京都", { exact: true })).toBeVisible();
  await expect(labels.getByText("街拍", { exact: true })).toBeVisible();
  await expect(labels.getByText("旅行", { exact: true })).toHaveCount(0);

  await editMembership();
  await expect(editor.getByRole("checkbox", { name: "京都" })).toBeChecked();
  await editor.getByRole("checkbox", { name: "旅行" }).uncheck();
  await expect(
    editor.getByRole("checkbox", { name: "京都" }),
  ).not.toBeChecked();
  await expect(editor.getByRole("checkbox", { name: "街拍" })).toBeChecked();
  await editor.getByRole("button", { name: "取消", exact: true }).click();
  await editMembership();
  await expect(editor.getByRole("checkbox", { name: "京都" })).toBeChecked();
  await editor.getByRole("checkbox", { name: "旅行" }).uncheck();
  await editor.getByRole("button", { name: "保存" }).click();
  await expect(editor).toBeHidden();
  await expect(labels.getByText("京都", { exact: true })).toHaveCount(0);
  await expect(labels.getByText("街拍", { exact: true })).toBeVisible();
});

test("timeline multiselect confirms bulk actions and updates only checked cards", async ({
  page,
}) => {
  const [travel, reading, third] = searchFixture();
  const state = await backend(page);
  state.archiveItems = [
    reading,
    travel,
    { ...third, title: "保留条目", is_secret: false },
  ];
  state.collections = [
    { id: collectionIds.photo, name: "摄影", parentId: null },
    { id: collectionIds.travel, name: "旅行合集", parentId: null },
  ];
  state.memberships.set(travel.id, [collectionIds.travel]);
  await page.goto("/");

  const toolbar = page.getByRole("group", { name: "批量操作" });
  const readingCard = page.locator(`[id="${reading.id}"]`);
  const travelCard = page.locator(`[id="${travel.id}"]`);
  async function selectPair() {
    await readingCard
      .getByRole("button", { name: "github", exact: true })
      .click();
    await readingCard
      .getByRole("button", { name: "多选", exact: true })
      .click();
    await expect(readingCard.getByRole("checkbox")).toBeChecked();
    await expect(
      page.locator(".timeline-item").getByRole("checkbox"),
    ).toHaveCount(3);
    await travelCard.getByRole("checkbox").check();
    await expect(toolbar.getByRole("status")).toHaveText("已选 2 项");
  }

  await selectPair();
  await toolbar.getByRole("button", { name: "编辑合集" }).click();
  const editor = page.getByRole("dialog", { name: "编辑合集" });
  await editor.getByRole("checkbox", { name: "摄影" }).check();
  await editor.getByRole("button", { name: "保存" }).click();
  await expect(toolbar).toBeHidden();
  await expect(readingCard.getByText("摄影", { exact: true })).toBeVisible();
  await expect(travelCard.getByText("摄影", { exact: true })).toBeVisible();
  await expect(travelCard.getByText("旅行合集", { exact: true })).toBeVisible();

  await selectPair();
  await toolbar.getByRole("button", { name: "编辑合集" }).click();
  await editor.getByRole("radio", { name: "从合集移出" }).check();
  await editor.getByRole("checkbox", { name: "摄影" }).check();
  await editor.getByRole("button", { name: "保存" }).click();
  await expect(readingCard.getByText("摄影", { exact: true })).toHaveCount(0);
  await expect(travelCard.getByText("摄影", { exact: true })).toHaveCount(0);
  await expect(travelCard.getByText("旅行合集", { exact: true })).toBeVisible();

  await selectPair();
  const makePrivate = toolbar.getByRole("button", { name: "设为私密" });
  await makePrivate.click();
  const privateDialog = page.getByRole("dialog", { name: "设为私密" });
  await expect(
    privateDialog.getByText("将选中的 2 个条目设为私密？"),
  ).toBeVisible();
  await privateDialog
    .getByRole("button", { name: "取消", exact: true })
    .click();
  expect(
    state.requests.filter(({ path }) => path === "/timeline-items/batch"),
  ).toHaveLength(2);
  await makePrivate.click();
  await privateDialog
    .getByRole("button", { name: "确认", exact: true })
    .click();
  await expect(readingCard.getByText("私密", { exact: true })).toBeVisible();
  await expect(travelCard.getByText("私密", { exact: true })).toBeVisible();

  await selectPair();
  await toolbar.getByRole("button", { name: "删除" }).click();
  const deleteDialog = page.getByRole("dialog", { name: "删除" });
  await expect(deleteDialog.getByText("删除选中的 2 个条目？")).toBeVisible();
  await deleteDialog.getByRole("button", { name: "确认", exact: true }).click();
  await expect(toolbar).toBeHidden();
  await expect(readingCard).toHaveCount(0);
  await expect(travelCard).toHaveCount(0);
  const remainingCard = page.locator(`[id="${third.id}"]`);
  await expect(
    remainingCard.getByText("保留条目", { exact: true }),
  ).toBeVisible();
  await remainingCard
    .getByRole("button", { name: "feed", exact: true })
    .click();
  await remainingCard
    .getByRole("button", { name: "多选", exact: true })
    .click();
  await expect(toolbar).toBeVisible();
  await page.getByRole("button", { name: "管理员模式" }).click();
  await expect(toolbar).toBeHidden();
  await expect(remainingCard.getByRole("checkbox")).toHaveCount(0);
  await remainingCard
    .getByRole("button", { name: "feed", exact: true })
    .click();
  await expect(
    remainingCard.getByRole("button", { name: "多选", exact: true }),
  ).toHaveCount(0);
});

test("collection options show visible totals in descending sibling order", async ({
  page,
}) => {
  const state = await backend(page);
  const [travel, reading, secret] = searchFixture();
  state.archiveItems = [
    travel,
    reading,
    secret,
    { ...reading, id: crypto.randomUUID(), title: "未归类条目" },
  ];
  state.collections = [
    { id: collectionIds.photo, name: "A 摄影", parentId: null },
    { id: collectionIds.travel, name: "Z 旅行", parentId: null },
    {
      id: collectionIds.street,
      name: "A 大阪",
      parentId: collectionIds.travel,
    },
    { id: collectionIds.kyoto, name: "Z 京都", parentId: collectionIds.travel },
    { id: collectionIds.private, name: "空合集", parentId: null },
  ];
  state.memberships.set(travel.id, [collectionIds.street, collectionIds.kyoto]);
  state.memberships.set(reading.id, [collectionIds.photo]);
  state.memberships.set(secret.id, [collectionIds.kyoto]);

  await page.goto("/?search=" + encodeURIComponent("旅行"));
  const filter = page.getByRole("button", { name: "筛选合集", exact: true });
  const picker = page.getByRole("dialog", { name: "筛选合集" });
  const options = picker.locator("button[aria-pressed]");
  await filter.click();
  await expect(options).toHaveText([
    /^全部\s*4$/,
    /^Z 旅行\s*2$/,
    /^Z 京都\s*2$/,
    /^A 大阪\s*1$/,
    /^A 摄影\s*1$/,
    /^空合集\s*0$/,
    /^未加入合集\s*1$/,
  ]);
  await picker.getByRole("button", { name: "关闭筛选合集" }).click();
  await page.getByRole("button", { name: "管理员模式" }).click();
  await filter.click();
  await expect(options).toHaveText([
    /^全部\s*3$/,
    /^A 摄影\s*1$/,
    /^Z 旅行\s*1$/,
    /^A 大阪\s*1$/,
    /^Z 京都\s*1$/,
    /^未加入合集\s*1$/,
  ]);
});

test("collection selection can be shared and drops restricted data in guest preview", async ({
  page,
}) => {
  const state = await backend(page);
  const fixtures = searchFixture();
  state.archiveItems = fixtures;
  state.collections = [
    { id: collectionIds.travel, name: "旅行合集", parentId: null },
    { id: collectionIds.kyoto, name: "京都", parentId: collectionIds.travel },
    { id: collectionIds.private, name: "私人合集", parentId: null },
  ];
  state.memberships.set(fixtures[0].id, [collectionIds.kyoto]);
  state.memberships.set(fixtures[2].id, [collectionIds.private]);
  await page.goto(
    "/?search=" + encodeURIComponent("旅行 type:feed") + "&orderBy=updated_at",
  );
  await chooseCollection(page, "旅行合集");
  await expect(page).toHaveURL(
    new RegExp("collectionId=" + collectionIds.travel),
  );
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(page.getByText("私密旅行", { exact: true })).toHaveCount(0);
  await page.goBack();
  await expect(page.getByText("私密旅行", { exact: true })).toBeVisible();
  await page.goForward();
  await page.reload();
  await expect(page.getByRole("button", { name: "筛选合集" })).toContainText(
    "旅行合集",
  );
  await expect(page.getByRole("textbox", { name: "搜索时间线" })).toHaveValue(
    "旅行",
  );
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(page.getByText("私密旅行", { exact: true })).toHaveCount(0);
  expect(
    state.requests.filter(({ path }) => path === "/timeline-items").at(-1),
  ).toMatchObject({
    collectionId: collectionIds.travel,
    serviceLabel: "feed",
    orderBy: "updated_at",
    page: "0",
  });

  const collectionBar = page.getByRole("group", { name: "合集筛选" });
  await expect(collectionBar.getByRole("status")).toContainText("旅行合集");
  const card = page.locator(`[id="${fixtures[0].id}"]`);
  await card.getByRole("button", { name: "feed", exact: true }).click();
  await card.getByRole("button", { name: "多选", exact: true }).click();
  await expect(collectionBar).toHaveCount(0);
  const batchBar = page.getByRole("group", { name: "批量操作" });
  await expect(batchBar.getByRole("status")).toHaveText("已选 1 项");
  await batchBar.getByRole("button", { name: "退出多选" }).click();
  await expect(collectionBar.getByRole("status")).toContainText("旅行合集");
  await collectionBar.getByRole("button", { name: "查看全部" }).click();
  await expect(page.getByText("私密旅行", { exact: true })).toBeVisible();
  const params = new URL(page.url()).searchParams;
  expect(params.has("collectionId")).toBe(false);
  expect(params.get("search")).toBe("旅行 type:feed");
  expect(params.get("orderBy")).toBe("updated_at");

  await page.goto(
    "/?search=" +
      encodeURIComponent("id:" + fixtures[1].id) +
      "&collectionId=" +
      collectionIds.private,
  );
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  expect(
    state.requests.filter(({ path }) => path === "/timeline-items").at(-1)
      ?.collectionId,
  ).toBeNull();
  await chooseCollection(page, "私人合集");
  await expect(page.getByText("私密旅行", { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.has("search")).toBe(false);

  await page.getByRole("button", { name: "管理员模式" }).click();
  await expect(page).toHaveURL(
    new RegExp("collectionId=" + collectionIds.private),
  );
  await expect(page.getByText("合集不可用", { exact: true })).toBeVisible();
  await expect(
    page.getByText("没有找到相关内容", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("私人合集", { exact: true })).toHaveCount(0);
  await expect(page.getByText("私密旅行", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "管理面板", exact: true }),
  ).toHaveCount(0);
  await chooseCollection(page, "全部");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
});

async function dragCollection(
  page: Page,
  source: Locator,
  target: Locator,
  beforeTouchRelease?: () => Promise<void>,
) {
  const handle = source.getByTitle("拖拽移动合集");
  if (!(await page.evaluate(() => navigator.maxTouchPoints))) {
    await handle.dragTo(target);
    return;
  }
  await target.scrollIntoViewIfNeeded();
  await handle.scrollIntoViewIfNeeded();
  const from = await handle.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error("Missing collection drag coordinates");
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { x: from.x + from.width / 2, y: from.y + from.height / 2 },
      ],
    });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: to.x + to.width / 2, y: to.y + to.height / 2 }],
    });
    await beforeTouchRelease?.();
    await session.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await session.detach();
  }
}

test("moving a collection updates its subtree and the active filter", async ({
  page,
}) => {
  const state = await backend(page);
  const [item] = searchFixture();
  state.archiveItems = [item];
  state.collections = [
    { id: collectionIds.travel, name: "旅行", parentId: null },
    { id: collectionIds.photo, name: "摄影", parentId: null },
    { id: collectionIds.japan, name: "日本", parentId: collectionIds.travel },
    { id: collectionIds.kyoto, name: "京都", parentId: collectionIds.japan },
  ];
  state.memberships.set(item.id, [collectionIds.kyoto]);
  await page.goto("/?collectionId=" + collectionIds.travel);
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "管理面板", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("tab", { name: "合集" }).click();
  await expect(
    panel
      .getByRole("group", { name: "全部", exact: true })
      .getByText("1", { exact: true }),
  ).toBeVisible();
  const japan = panel.getByRole("group", { name: "日本", exact: true });
  await expect(panel.getByRole("button", { name: "移动日本到…" })).toHaveCount(
    0,
  );
  await dragCollection(
    page,
    japan,
    panel.getByRole("group", { name: "京都", exact: true }),
  );
  await expect(panel.getByRole("alert")).toHaveText(
    "不能将合集移到自身或后代下",
  );

  await dragCollection(
    page,
    japan,
    panel.getByRole("group", { name: "摄影", exact: true }),
  );
  await expect(panel.getByRole("status")).toHaveText("已移动合集。");
  const photoBranch = panel.getByRole("listitem").filter({
    has: page.getByRole("group", { name: "摄影", exact: true }),
  });
  await expect(
    photoBranch.getByRole("group", { name: "京都", exact: true }),
  ).toBeVisible();
  await expect(
    panel
      .getByRole("group", { name: "摄影", exact: true })
      .getByText("1", { exact: true }),
  ).toBeVisible();
  await expect(
    panel
      .getByRole("group", { name: "旅行", exact: true })
      .getByText("0", { exact: true }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "关闭管理面板" }).click();
  await expect(
    page.getByText("没有找到相关内容", { exact: true }),
  ).toBeVisible();
  await chooseCollection(page, "摄影");
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
});

test("a touch drag resets when its source collection is removed", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Requires touch capture");
  const state = await backend(page);
  state.collections = [
    { id: collectionIds.travel, name: "旅行", parentId: null },
    { id: collectionIds.japan, name: "日本", parentId: null },
    { id: collectionIds.photo, name: "摄影", parentId: null },
  ];
  await page.clock.install();
  await page.goto("/");
  await page.getByRole("button", { name: "管理面板", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("tab", { name: "合集" }).click();
  const source = panel.getByRole("group", { name: "旅行", exact: true });
  const target = panel.getByRole("group", { name: "摄影", exact: true });
  await expect(source).toBeVisible();
  await page.clock.fastForward(2500);

  await dragCollection(page, source, target, async () => {
    state.collections = state.collections.filter(
      ({ id }) => id !== collectionIds.travel,
    );
    await page.evaluate(() => {
      window.dispatchEvent(new Event("offline"));
      window.dispatchEvent(new Event("online"));
    });
    await expect(source).toHaveCount(0);
  });

  await panel
    .getByRole("group", { name: "日本", exact: true })
    .getByTitle("拖拽移动合集")
    .dragTo(target);
  await expect(panel.getByRole("status")).toHaveText("已移动合集。");
});

test("merging collections offers valid targets and refreshes the filtered timeline", async ({
  page,
}) => {
  const state = await backend(page);
  const [item] = searchFixture();
  state.archiveItems = [item];
  state.collections = [
    { id: collectionIds.travel, name: "旅行", parentId: null },
    { id: collectionIds.japan, name: "日本", parentId: collectionIds.travel },
    { id: collectionIds.kyoto, name: "京都", parentId: collectionIds.japan },
    { id: collectionIds.photo, name: "全部", parentId: null },
  ];
  state.memberships.set(item.id, [collectionIds.kyoto]);
  await page.goto("/?collectionId=" + collectionIds.photo);
  await expect(
    page.getByText("没有找到相关内容", { exact: true }),
  ).toBeVisible();
  const admin = page.getByRole("button", { name: "管理面板", exact: true });
  await admin.click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("tab", { name: "合集" }).click();
  const more = panel.getByRole("button", { name: "旅行的更多操作" });
  const merge = panel.getByRole("button", { name: "合并到…" });
  await more.press("Enter");
  await page.keyboard.press("Tab");
  await expect(merge).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(merge).toBeHidden();
  await expect(more).toBeFocused();
  await more.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "删除合集" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    panel.getByRole("button", { name: "在日本下新建子合集" }),
  ).toBeFocused();
  await expect(merge).toBeHidden();
  await more.click();
  await merge.click();

  const destination = panel.getByRole("combobox", { name: "目标合集" });
  const confirm = panel.getByRole("button", { name: "确认合并" });
  await expect(destination).toBeFocused();
  await expect(confirm).toBeDisabled();
  await expect(destination.locator("option")).toHaveText([
    "请选择目标合集",
    "全部",
    "全部 / 全部",
  ]);
  await destination.selectOption({ label: "全部 / 全部" });
  await confirm.click();
  await expect(panel.getByRole("status")).toHaveText("已合并合集。");
  await expect(more).toHaveCount(0);
  await panel.getByRole("button", { name: "关闭管理面板" }).click();
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();

  await admin.click();
  await panel.getByRole("tab", { name: "合集" }).click();
  const targetActions = panel.getByRole("button", { name: "全部的更多操作" });
  await targetActions.click();
  await merge.click();
  await destination.selectOption({ label: "全部" });
  await confirm.click();
  await expect(panel.getByRole("status")).toHaveText("已合并合集。");
  await expect(targetActions).toHaveCount(0);
  await panel.getByRole("button", { name: "关闭管理面板" }).click();
  await chooseCollection(page, "未加入合集");
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
});

test("renaming and deleting a collection updates labels and keeps timeline items", async ({
  page,
}) => {
  const state = await backend(page);
  const [travelItem, readingItem] = searchFixture();
  state.archiveItems = [travelItem, readingItem];
  state.collections = [
    { id: collectionIds.travel, name: "旅行", parentId: null },
    { id: collectionIds.japan, name: "日本", parentId: collectionIds.travel },
    { id: collectionIds.kyoto, name: "京都", parentId: collectionIds.japan },
    { id: collectionIds.photo, name: "摄影", parentId: null },
    { id: collectionIds.street, name: "街拍", parentId: collectionIds.photo },
  ];
  state.memberships.set(travelItem.id, [
    collectionIds.kyoto,
    collectionIds.street,
  ]);
  state.memberships.set(readingItem.id, [collectionIds.travel]);

  await page.goto("/?collectionId=" + collectionIds.travel);
  const travelCard = page.locator(`[id="${travelItem.id}"]`);
  const readingCard = page.locator(`[id="${readingItem.id}"]`);
  await expect(travelCard).toBeVisible();
  await expect(readingCard).toBeVisible();
  await expect(page.getByRole("button", { name: "筛选合集" })).toContainText(
    "旅行",
  );

  await page.getByRole("button", { name: "管理面板", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("tab", { name: "合集" }).click();
  await expect(panel.getByRole("button", { name: "重命名全部" })).toHaveCount(
    0,
  );
  await expect(
    panel.getByRole("button", { name: "全部的更多操作" }),
  ).toHaveCount(0);

  await panel.getByRole("button", { name: "重命名旅行" }).click();
  const nameInput = panel.getByRole("textbox", { name: "合集名称" });
  await expect(nameInput).toBeFocused();
  await expect(nameInput).toHaveValue("旅行");
  await panel.getByRole("button", { name: "重命名摄影" }).click();
  await expect(panel.getByRole("textbox", { name: "合集名称" })).toBeFocused();
  await expect(panel.getByRole("textbox", { name: "合集名称" })).toHaveValue(
    "摄影",
  );
  await panel.getByRole("button", { name: "重命名旅行" }).click();
  await expect(nameInput).toBeFocused();
  await expect(nameInput).toHaveValue("旅行");
  await nameInput.fill("   ");
  await expect(panel.getByRole("button", { name: "保存" })).toBeDisabled();
  await nameInput.fill("旅途");
  await nameInput.press("Enter");
  await expect(panel.getByRole("status")).toHaveText("已重命名合集。");
  await expect(
    panel.getByRole("group", { name: "旅途", exact: true }),
  ).toBeVisible();
  await expect(
    panel.getByRole("group", { name: "旅行", exact: true }),
  ).toHaveCount(0);
  await panel.getByRole("button", { name: "关闭管理面板" }).click();

  await expect(page.getByRole("button", { name: "筛选合集" })).toContainText(
    "旅途",
  );
  await expect(
    readingCard.getByRole("list", { name: "归属合集" }).getByText("旅途"),
  ).toBeVisible();

  await page.getByRole("button", { name: "管理面板", exact: true }).click();
  await panel.getByRole("tab", { name: "合集" }).click();
  const more = panel.getByRole("button", { name: "旅途的更多操作" });
  const remove = panel.getByRole("button", { name: "删除合集" });
  await more.click();
  await remove.click();
  await expect(
    panel.getByText(
      "将同时删除其下 2 个子合集，并解除相关条目归属；不会删除任何时间线项本身。",
    ),
  ).toBeVisible();
  const cancelDelete = panel.getByRole("button", { name: "取消", exact: true });
  await expect(cancelDelete).toBeFocused();
  await cancelDelete.click();
  await expect(more).toBeFocused();
  await expect(
    panel.getByRole("group", { name: "京都", exact: true }),
  ).toBeVisible();

  await more.click();
  await remove.click();
  await panel.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("已删除合集。");
  for (const deleted of ["旅途", "日本", "京都"]) {
    await expect(
      panel.getByRole("group", { name: deleted, exact: true }),
    ).toHaveCount(0);
  }
  await expect(
    panel.getByRole("group", { name: "街拍", exact: true }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "关闭管理面板" }).click();

  await expect(page.getByRole("button", { name: "筛选合集" })).toContainText(
    "合集不可用",
  );
  await expect(
    page.getByText("没有找到相关内容", { exact: true }),
  ).toBeVisible();
  await chooseCollection(page, "全部");
  await expect(page).toHaveURL(/\/$/);
  await expect(travelCard).toBeVisible();
  await expect(readingCard).toBeVisible();
  await expect(
    travelCard.getByRole("list", { name: "归属合集" }).getByText("街拍"),
  ).toBeVisible();
  await expect(
    travelCard.getByRole("list", { name: "归属合集" }).getByText("京都"),
  ).toHaveCount(0);
  await expect(readingCard.getByRole("list", { name: "归属合集" })).toHaveCount(
    0,
  );
});

test("returning to cached multi-page root refreshes renamed labels and focus after sibling reorder", async ({
  page,
}) => {
  const state = await backend(page);
  const [baseItem] = searchFixture();
  const newer = Array.from({ length: 20 }, (_, index) => ({
    ...baseItem,
    id: "fbc00000-0000-4000-8000-" + String(index).padStart(12, "0"),
    title: "全部页条目 " + index,
    created_at: new Date(Date.UTC(2026, 0, index + 2)).toISOString(),
  }));
  const secondPageItem = {
    ...baseItem,
    id: "fbc00000-0000-4000-8000-999999999999",
    title: "第二页旅行条目",
    created_at: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  };
  state.archiveItems = [...newer, secondPageItem];
  state.collections = [
    { id: collectionIds.travel, name: "旅行", parentId: null },
    { id: collectionIds.photo, name: "摄影", parentId: null },
  ];
  state.memberships.set(secondPageItem.id, [collectionIds.travel]);

  await page.goto("/");
  await page
    .getByRole("button", { name: "加载更多", exact: true })
    .scrollIntoViewIfNeeded();
  const secondCard = page.locator(`[id="${secondPageItem.id}"]`);
  await expect(secondCard).toBeVisible();
  await expect(
    secondCard.getByRole("list", { name: "归属合集" }).getByText("旅行"),
  ).toBeVisible();

  await chooseCollection(page, "旅行");
  await expect(page).toHaveURL(
    new RegExp("collectionId=" + collectionIds.travel),
  );
  await page.getByRole("button", { name: "管理面板", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("tab", { name: "合集" }).click();

  await panel.getByRole("button", { name: "重命名旅行" }).click();
  const input = panel.getByRole("textbox", { name: "合集名称" });
  await input.fill("0 旅途");
  await input.press("Enter");
  await expect(panel.getByRole("status")).toHaveText("已重命名合集。");

  // Renaming a tied sibling to reorder it must not drop focus to document.body.
  await panel.getByRole("button", { name: "在全部下新建子合集" }).click();
  await panel.getByRole("textbox", { name: "合集名称" }).fill("甲");
  await panel.getByRole("textbox", { name: "合集名称" }).press("Enter");
  await panel.getByRole("button", { name: "在全部下新建子合集" }).click();
  await panel.getByRole("textbox", { name: "合集名称" }).fill("乙");
  await panel.getByRole("textbox", { name: "合集名称" }).press("Enter");
  await panel.getByRole("button", { name: "重命名乙" }).click();
  await panel.getByRole("textbox", { name: "合集名称" }).fill("0 乙");
  await panel.getByRole("textbox", { name: "合集名称" }).press("Enter");
  await expect(
    panel.getByRole("button", { name: "在全部下新建子合集" }),
  ).toBeFocused();

  await panel.getByRole("button", { name: "关闭管理面板" }).click();
  await chooseCollection(page, "全部");
  await expect(page).toHaveURL(/\/$/);
  await page.getByText("没有更多噜", { exact: true }).scrollIntoViewIfNeeded();
  await expect(
    secondCard.getByRole("list", { name: "归属合集" }).getByText("0 旅途"),
  ).toBeVisible();
});

test("collection edit dialog keeps cancel and save actions pinned when scrolling", async ({
  page,
}) => {
  const state = await backend(page);
  const [item] = searchFixture();
  state.archiveItems = [item];
  state.collections = Array.from({ length: 30 }, (_, index) => ({
    id: `ffd00000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    name: `长列表合集 ${String(index).padStart(2, "0")}`,
    parentId: null,
  }));

  await page.goto("/");
  const card = page.locator(`[id="${item.id}"]`);
  await card.getByRole("button", { name: "feed", exact: true }).click();
  await card.getByRole("button", { name: "编辑合集" }).click();

  const editor = page.getByRole("dialog", { name: "编辑合集" });
  const cancel = editor.getByRole("button", { name: "取消", exact: true });
  const save = editor.getByRole("button", { name: "保存", exact: true });
  await expect(
    editor.getByRole("checkbox", { name: "长列表合集 00" }),
  ).toBeVisible();
  await expect(cancel).toBeInViewport();
  await expect(save).toBeInViewport();

  const scroller = editor.locator("div.overflow-auto");
  const scrollMetrics = await scroller.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    scrollTop: element.scrollTop,
  }));
  expect(scrollMetrics.scrollHeight).toBeGreaterThan(
    scrollMetrics.clientHeight,
  );
  expect(scrollMetrics.scrollTop).toBe(0);

  await editor.getByRole("checkbox", { name: "长列表合集 00" }).check();
  await save.click();
  await expect(editor).toBeHidden();
  await expect(
    card.getByRole("list", { name: "归属合集" }).getByText("长列表合集 00"),
  ).toBeVisible();

  await card.getByRole("button", { name: "feed", exact: true }).click();
  await card.getByRole("button", { name: "多选", exact: true }).click();
  await page
    .getByRole("group", { name: "批量操作" })
    .getByRole("button", { name: "编辑合集" })
    .click();
  await expect(
    editor.getByRole("checkbox", { name: "长列表合集 01" }),
  ).toBeVisible();
  await expect(cancel).toBeInViewport();
  await expect(save).toBeInViewport();
  const batchMetrics = await scroller.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    scrollTop: element.scrollTop,
  }));
  expect(batchMetrics.scrollHeight).toBeGreaterThan(batchMetrics.clientHeight);
  expect(batchMetrics.scrollTop).toBe(0);

  await editor.getByRole("checkbox", { name: "长列表合集 01" }).check();
  await save.click();
  await expect(editor).toBeHidden();
  await expect(
    card.getByRole("list", { name: "归属合集" }).getByText("长列表合集 01"),
  ).toBeVisible();
});

test("uncategorized filter shows at the end only when uncategorized items exist", async ({
  page,
}) => {
  const state = await backend(page);
  const [travel, reading, secret] = searchFixture();
  state.archiveItems = [travel, reading, secret];
  state.collections = [
    { id: collectionIds.travel, name: "旅行", parentId: null },
  ];
  state.memberships.set(travel.id, [collectionIds.travel]);
  state.memberships.set(reading.id, [collectionIds.travel]);

  await page.goto("/");
  const filter = page.getByRole("button", { name: "筛选合集", exact: true });
  const picker = page.getByRole("dialog", { name: "筛选合集" });
  const options = picker.locator("button[aria-pressed]");

  // Admin view has 1 private uncategorized item; option appears at the end.
  await filter.click();
  await expect(options).toHaveText([
    /^全部\s*3$/,
    /^旅行\s*2$/,
    /^未加入合集\s*1$/,
  ]);
  await picker
    .getByRole("button")
    .filter({ has: page.getByText("未加入合集", { exact: true }) })
    .click();
  await expect(page).toHaveURL(/\?collectionId=uncategorized$/);
  await expect(filter).toContainText("未加入合集");
  await expect(page.getByText("私密旅行", { exact: true })).toBeVisible();
  await expect(page.getByText("旅行文章", { exact: true })).toHaveCount(0);

  // Guest preview has 0 public uncategorized items, so the option is hidden.
  await page.getByRole("button", { name: "管理员模式" }).click();
  await expect(
    page.getByText("没有找到相关内容", { exact: true }),
  ).toBeVisible();
  await filter.click();
  await expect(options).toHaveText([/^全部\s*2$/, /^旅行\s*2$/]);
  await expect(picker.getByText("未加入合集")).toHaveCount(0);

  // When a public uncategorized item exists, guest view shows and filters it too.
  state.loggedIn = false;
  state.memberships.delete(reading.id);
  await page.goto("/?collectionId=uncategorized");
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  await expect(page.getByText("旅行文章", { exact: true })).toHaveCount(0);
  await expect(page.getByText("私密旅行", { exact: true })).toHaveCount(0);
  await filter.click();
  await expect(options).toHaveText([
    /^全部\s*2$/,
    /^旅行\s*1$/,
    /^未加入合集\s*1$/,
  ]);
});

test("an admin timeline fallback removes cached private collections after session expiry", async ({
  page,
}) => {
  const state = await backend(page);
  const fixtures = searchFixture();
  state.archiveItems = fixtures;
  state.collections = [
    { id: collectionIds.private, name: "会话私密合集", parentId: null },
  ];
  state.memberships.set(fixtures[2].id, [collectionIds.private]);

  await page.goto("/?collectionId=" + collectionIds.private);
  const filter = page.getByRole("button", { name: "筛选合集", exact: true });
  await expect(filter).toContainText("会话私密合集");
  await expect(page.getByText("私密旅行", { exact: true })).toBeVisible();
  state.loggedIn = false;

  const [fallback] = await Promise.all([
    page.waitForResponse((response) => {
      const { pathname, searchParams } = new URL(response.url());
      return (
        pathname === "/timeline-items" &&
        searchParams.get("view") === "admin" &&
        searchParams.get("search") === "公开查询"
      );
    }),
    page.getByRole("textbox", { name: "搜索时间线" }).fill("公开查询"),
  ]);
  expect(fallback.status()).toBe(200);
  expect(fallback.headers()["x-timeline-view"]).toBe("public");
  await expect(filter).toContainText("合集不可用");
  await expect(page.getByText("私密旅行", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "管理面板", exact: true }),
  ).toHaveCount(0);
  await expect(page).toHaveURL(
    new RegExp("collectionId=" + collectionIds.private),
  );
  await filter.click();
  const picker = page.getByRole("dialog", { name: "筛选合集" });
  await expect(
    picker.getByRole("button").filter({
      has: page.getByText("全部", { exact: true }),
    }),
  ).toBeVisible();
  await expect(picker.getByText("会话私密合集", { exact: true })).toHaveCount(
    0,
  );
});

test("returning to a collection reloads its cached second page after a move", async ({
  page,
}) => {
  const state = await backend(page);
  const [item] = searchFixture();
  const oldest = { ...item, title: "第二页的京都条目" };
  const newer = Array.from({ length: 20 }, (_, index) => ({
    ...item,
    id: "eac00000-0000-4000-8000-" + String(index).padStart(12, "0"),
    title: "旅行条目 " + index,
    created_at: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
  }));
  state.archiveItems = [...newer, oldest];
  state.collections = [
    { id: collectionIds.travel, name: "旅行", parentId: null },
    { id: collectionIds.photo, name: "摄影", parentId: null },
    { id: collectionIds.kyoto, name: "京都", parentId: collectionIds.travel },
  ];
  for (const entry of newer)
    state.memberships.set(entry.id, [collectionIds.travel]);
  state.memberships.set(oldest.id, [collectionIds.kyoto]);

  await page.goto("/?collectionId=" + collectionIds.travel);
  await page
    .getByRole("button", { name: "加载更多", exact: true })
    .scrollIntoViewIfNeeded();
  await expect(page.getByText(oldest.title, { exact: true })).toBeVisible();
  await chooseCollection(page, "全部");
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole("button", { name: "管理面板", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("tab", { name: "合集" }).click();
  await dragCollection(
    page,
    panel.getByRole("group", { name: "京都", exact: true }),
    panel.getByRole("group", { name: "摄影", exact: true }),
  );
  await expect(panel.getByRole("status")).toHaveText("已移动合集。");
  await panel.getByRole("button", { name: "关闭管理面板" }).click();

  const [secondPage] = await Promise.all([
    page.waitForResponse(
      (response) => {
        const { pathname, searchParams } = new URL(response.url());
        return (
          pathname === "/timeline-items" &&
          searchParams.get("collectionId") === collectionIds.travel &&
          searchParams.get("page") === "1"
        );
      },
      { timeout: 4_000 },
    ),
    page.goBack(),
  ]);
  expect(secondPage.status()).toBe(200);
  expect(await secondPage.json()).toEqual([]);
  await expect(page.getByText(oldest.title, { exact: true })).toHaveCount(0);
});

test("search offers a unique label and shows entries from all its sources", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  const fixtures = searchFixture();
  state.archiveItems = [
    ...["psn", "xbox", "steam"].map((id, index) => ({
      ...fixtures[index],
      sync_service_id: id,
      label: "成就奖杯",
      title: ["旅行成就", "Xbox 成就", "Steam 成就"][index],
      is_secret: false,
    })),
    {
      ...fixtures[0],
      id: "6f1e6c1a-6a1f-4b0e-8f3f-2a1e3f6c9d13",
      title: "普通文章",
    },
  ];
  await page.goto("/?search=旅行");
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  await expect(input).toHaveValue("旅行");
  await input.click();
  const choice = page
    .getByRole("list", { name: "按类型筛选" })
    .getByRole("button", { name: "成就奖杯", exact: true });
  await expect(choice).toHaveCount(1);
  await choice.click();
  await expect(input).toHaveValue("");
  await expect(
    page.getByRole("button", { name: "移除 类型: 成就奖杯" }),
  ).toBeVisible();
  await expect(choice).toHaveCount(0);
  for (const title of ["旅行成就", "Xbox 成就", "Steam 成就"]) {
    await expect(page.getByText(title, { exact: true })).toBeVisible();
  }
  await expect(page.getByText("普通文章", { exact: true })).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("search")).toBe("type:成就奖杯");
});

test("the reading month stays visible until search results arrive", async ({
  page,
}) => {
  const state = await backend(page);
  state.archiveItems = searchFixture();
  await page.goto("/");
  const month = page
    .getByRole("group", { name: "当前阅读年月" })
    .locator("time");
  await expect(month).toHaveAttribute("datetime", "2026-02");
  let release = () => {};
  state.timelineGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const input = page.getByRole("textbox", { name: "搜索时间线" });
  try {
    await input.fill("旅行文章");
    await input.press("Enter");
    await expect(page.getByText("读书评论", { exact: true })).toHaveCount(0);
    await expect(month).toHaveAttribute("datetime", "2026-02");
  } finally {
    release();
    state.timelineGate = null;
  }

  await expect(month).toHaveAttribute("datetime", "2025-01");
  await input.fill("找不到的内容");
  await input.press("Enter");
  await expect(
    page.getByText("没有找到相关内容", { exact: true }),
  ).toBeVisible();
  await expect(month).toHaveCount(0);
});

test("structured timeline filters restore URL history and cancel pending keywords", async ({
  page,
}) => {
  const state = await backend(page);
  state.archiveItems = searchFixture();
  state.loggedIn = false;
  await page.goto("/?search=旅行%20type:feed&orderBy=updated_at&ignored=yes");
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  await expect(input).toHaveValue("旅行");
  await expect(
    page.getByRole("button", { name: "移除 类型: feed", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "2026", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(input).toHaveValue("旅行");
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await page.evaluate(() =>
    window.history.pushState(null, "", "/?search=读书&orderBy=created_at"),
  );
  await expect(input).toHaveValue("读书");
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  await input.fill("尚未提交");
  await page.goBack();
  await expect(input).toHaveValue("旅行");
  await page.waitForTimeout(650);
  expect(new URL(page.url()).searchParams.get("search")).toBe("旅行 type:feed");
  await page.goForward();
  await expect(input).toHaveValue("读书");
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "搜索排序" }).click();
  await page.getByRole("button", { name: "按更新时间排序" }).click();
  await expect(page).toHaveURL(/orderBy=updated_at/);
  await expect(
    page.getByRole("heading", { name: "2025", exact: true }),
  ).toBeVisible();
});

test("structured conditions are removable, exclusive, and invalid syntax stays searchable", async ({
  page,
}) => {
  const state = await backend(page);
  state.archiveItems = searchFixture();
  state.loggedIn = false;
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  const id = state.archiveItems[0].id;
  await input.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData,
      }),
    );
  }, `id:${id}`);
  await expect(
    page.getByRole("button", { name: `移除 id:${id}`, exact: true }),
  ).toBeVisible();
  await expect(input).toHaveValue("");
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("group", { name: "当前阅读年月" })).toContainText(
    "2025 年 01 月",
  );
  await page.screenshot({
    path: test.info().outputPath("timeline-search-id.png"),
  });
  await input.fill("读书 type:github");
  await input.press("Enter");
  await expect(
    page.getByRole("button", { name: `移除 id:${id}`, exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "移除 类型: github", exact: true }),
  ).toBeVisible();
  await expect(input).toHaveValue("读书");
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "移除 类型: github", exact: true })
    .click();
  await expect(page).toHaveURL(/search=%E8%AF%BB%E4%B9%A6$/);
  const historyLength = await page.evaluate(() => window.history.length);
  await input.fill("id:hello type:unknown");
  await expect
    .poll(
      () =>
        state.requests.filter((r) => r.path === "/timeline-items").at(-1)
          ?.search,
    )
    .toBe("id:hello type:unknown");
  expect(
    state.requests.filter((r) => r.path === "/timeline-items").at(-1)?.id,
  ).toBeNull();
  expect(
    state.requests.filter((r) => r.path === "/timeline-items").at(-1)
      ?.serviceLabel,
  ).toBeNull();
  expect(await page.evaluate(() => window.history.length)).toBe(
    historyLength + 1,
  );
  await expect(input).toHaveValue("id:hello type:unknown");
  await expect(
    page.getByRole("status").filter({ hasText: "没有找到相关内容" }),
  ).toBeVisible();
  await input.fill(`id:${id}`);
  await input.press("Enter");
  await page
    .getByRole("button", { name: `移除 id:${id}`, exact: true })
    .click();
  await expect(input).toHaveValue("");
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    page.viewportSize()!.width,
  );
});

test("source menus share single items and filter types without changing state on clipboard failure", async ({
  page,
}) => {
  const state = await backend(page);
  state.archiveItems = searchFixture();
  state.loggedIn = false;
  let copied = "";
  await page.exposeFunction("captureTimelineLink", (value: string) => {
    copied = value;
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (value: string) =>
          Reflect.get(window, "captureTimelineLink")(value),
      },
    });
  });
  await page.goto("/");
  const id = state.archiveItems[0].id;
  await page
    .locator(`[id="${id}"]`)
    .getByRole("button", { name: "feed", exact: true })
    .click();
  await page.getByRole("button", { name: "只看当前类型", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "移除 类型: feed", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "feed", exact: true }).click();
  const beforeCopy = page.url();
  await page.getByRole("button", { name: "复制分享链接", exact: true }).click();
  await expect.poll(() => copied).not.toBe("");
  await expect(page.getByText("分享链接已复制", { exact: true })).toBeVisible();
  await page.waitForTimeout(650);
  expect(new URL(copied).searchParams.get("search")).toBe(`id:${id}`);
  await expect(page).toHaveURL(beforeCopy);
  await expect(
    page.getByRole("button", { name: "移除 类型: feed", exact: true }),
  ).toBeVisible();
  await page.goto(copied);
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: `移除 id:${id}`, exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: `移除 id:${id}`, exact: true })
    .click();
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  const before = page.url();
  await page.evaluate(() =>
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: async () => {
        throw new Error("denied");
      },
    }),
  );
  await page
    .locator(`[id="${id}"]`)
    .getByRole("button", { name: "feed", exact: true })
    .click();
  await page.getByRole("button", { name: "复制分享链接", exact: true }).click();
  await expect(
    page.getByText("复制失败，请检查剪贴板权限后重试", { exact: true }),
  ).toBeVisible();
  expect(page.url()).toBe(before);
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
});

test("source labels with spaces and apostrophes restore and filter every matching item", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  const source = "Lolipop's Thoughts";
  state.serviceLabels.push("Lolipop's", source);
  state.archiveItems = searchFixture().map((item, index) => ({
    ...item,
    sync_service_id: index < 2 ? source : "other",
    is_secret: false,
    title: index < 2 ? item.title : "其它来源",
  }));
  await page.goto("/?search=type%3ALolipop%27s+Thoughts");
  const tag = page.getByRole("button", {
    name: `移除 类型: ${source}`,
    exact: true,
  });
  await expect(tag).toBeVisible();
  await expect(page.getByRole("textbox", { name: "搜索时间线" })).toHaveValue(
    "",
  );
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  await expect(page.getByText("其它来源", { exact: true })).toHaveCount(0);
  expect(
    state.requests
      .filter((request) => request.path === "/timeline-items")
      .at(-1)?.serviceLabel,
  ).toBe(source);
  expect(
    state.requests
      .filter((request) => request.path === "/timeline-items")
      .at(-1)?.search,
  ).toBeNull();
  await tag.click();
  await expect(page.getByText("其它来源", { exact: true })).toBeVisible();
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  await input.pressSequentially(`type:${source}`);
  await input.press("Enter");
  await expect(tag).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  await tag.click();
  await expect(page.getByText("其它来源", { exact: true })).toBeVisible();
  await page
    .locator(`[id="${state.archiveItems[0].id}"]`)
    .getByRole("button", { name: source, exact: true })
    .click();
  await page.getByRole("button", { name: "只看当前类型", exact: true }).click();
  await expect(tag).toBeVisible();
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  await expect(page.getByText("其它来源", { exact: true })).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("search")).toBe(`type:${source}`);
  await page.reload();
  await expect(tag).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
});

test("source menu puts link opening before sharing and type filtering", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  await page.goto("/");
  const source = page.getByRole("button", { name: "feed", exact: true });
  await source.click();
  await expect(source.locator("..").locator("ul > li")).toHaveText([
    "打开链接",
    "复制分享链接",
    "只看当前类型",
  ]);
});

test("the archive frame persists through all three initial loading stages", async ({
  page,
}) => {
  const state = await backend(page);
  const login = Promise.withResolvers<void>();
  const services = Promise.withResolvers<void>();
  const entries = Promise.withResolvers<void>();
  state.loginGate = login.promise;
  state.servicesGate = services.promise;
  state.timelineGate = entries.promise;

  await page.goto("/");
  const toolbar = page.getByRole("complementary", { name: "时间线工具" });
  const archive = page.locator("[data-timeline-archive]");
  const status = archive.getByRole("status");
  const frame = () =>
    archive.evaluate((element) => {
      const { x, y, width } = element.getBoundingClientRect();
      return { x, y, width };
    });

  await expect(toolbar).toBeVisible();
  await expect(archive).toHaveCSS("border-left-width", "1px");
  await expect(status).toHaveText("正在确认登录状态…");
  await expect(archive.locator("[aria-hidden=true]")).toBeVisible();
  const initialFrame = await frame();

  login.resolve();
  await expect(status).toHaveText("正在加载筛选来源");
  expect(await frame()).toEqual(initialFrame);
  services.resolve();
  await expect(status).toHaveText("正在加载时间线");
  expect(await frame()).toEqual(initialFrame);
  entries.resolve();
  await expect(archive.getByText("PRIVATE", { exact: true })).toBeVisible();
  expect(await frame()).toEqual(initialFrame);
});

test("service catalog failure gates structured requests and can be retried", async ({
  page,
}) => {
  const state = await backend(page);
  state.archiveItems = searchFixture();
  state.loggedIn = false;
  state.failServices = true;
  await page.goto("/?search=type:feed");
  await expect(
    page.locator("[data-timeline-archive]").getByRole("alert"),
  ).toHaveText("筛选来源加载失败");
  expect(
    state.requests.filter((request) => request.path === "/timeline-items"),
  ).toHaveLength(0);
  state.failServices = false;
  await page.getByRole("button", { name: "重试加载", exact: true }).click();
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "移除 类型: feed", exact: true }),
  ).toBeVisible();
  expect(
    state.requests
      .filter((request) => request.path === "/timeline-items")
      .at(-1)?.serviceLabel,
  ).toBe("feed");
});

test("private ID links stay empty for visitors and preview, and restore for administrators", async ({
  page,
}) => {
  const state = await backend(page);
  state.archiveItems = searchFixture();
  state.loggedIn = false;
  const id = state.archiveItems[2].id;
  await page.goto(`/?search=id:${id}`);
  await expect(
    page.getByRole("status").filter({ hasText: "没有找到相关内容" }),
  ).toBeVisible();
  state.loggedIn = true;
  await page.reload();
  await expect(page.getByText("私密旅行", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "feed", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "复制分享链接", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  const preview = page.getByRole("button", {
    name: /^(访客预览|管理员模式)$/,
  });
  await preview.click();
  await expect(page.getByText("私密旅行", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({ hasText: "没有找到相关内容" }),
  ).toBeVisible();
  await preview.click();
  await expect(page.getByText("私密旅行", { exact: true })).toBeVisible();
  await page.goto("/?search=id:00000000-0000-4000-8000-000000000000");
  await expect(
    page.getByRole("status").filter({ hasText: "没有找到相关内容" }),
  ).toBeVisible();
});

test("typed conditions preserve service prefixes and unknown suffixes until confirmation", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.serviceLabels.push("feedExtra");
  state.archiveItems = searchFixture();
  state.archiveItems[1].sync_service_id = "feedExtra";
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  await input.pressSequentially("type:feedExtra", { delay: 25 });
  await input.press("Enter");
  await expect(
    page.getByRole("button", { name: "移除 类型: feedExtra", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("读书评论", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "移除 类型: feedExtra", exact: true })
    .click();
  await expect(page).toHaveURL("/");
  await expect(
    page.getByRole("button", { name: "移除 类型: feedExtra", exact: true }),
  ).toHaveCount(0);
  await input.pressSequentially("type:feedUnknown", { delay: 25 });
  await input.press("Enter");
  await expect
    .poll(
      () =>
        state.requests.filter((r) => r.path === "/timeline-items").at(-1)
          ?.search,
    )
    .toBe("type:feedUnknown");
  expect(
    state.requests.filter((r) => r.path === "/timeline-items").at(-1)
      ?.serviceLabel,
  ).toBeNull();
  await expect(input).toHaveValue("type:feedUnknown");
});

test("keyword spaces survive the debounced URL update", async ({ page }) => {
  const state = await backend(page);
  state.loggedIn = false;
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  await input.pressSequentially("hello ");
  await page.waitForTimeout(700);
  await expect(input).toHaveValue("hello ");
  await input.pressSequentially("world");
  await input.press("Enter");
  await expect(input).toHaveValue("hello world");
  await expect(page).toHaveURL(/search=hello\+world$/);
});

test("source filtering includes the keyword draft before its debounce expires", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.archiveItems = searchFixture()
    .slice(0, 2)
    .map((item, index) => ({
      ...item,
      sync_service_id: "feed",
      title: index ? "new" : "old",
    }));
  await page.goto("/?search=old");
  await expect(page.getByText("old", { exact: true })).toBeVisible();
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  await input.fill("new");
  await page.getByRole("button", { name: "feed", exact: true }).click();
  await page.getByRole("button", { name: "只看当前类型", exact: true }).click();
  await page.clock.fastForward(700);
  await page.clock.resume();
  await expect(input).toHaveValue("new");
  await expect(page.getByText("new", { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("search")).toBe("new type:feed");
});

test("late clipboard completion cannot cancel a newer URL's keyword submission", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.archiveItems = searchFixture().map((item, index) => ({
    ...item,
    is_secret: false,
    title: ["old", "new", "later"][index],
  }));
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: () =>
          new Promise<void>((resolve) =>
            Reflect.set(window, "finishTimelineCopy", resolve),
          ),
      },
    }),
  );
  await page.goto("/?search=old");
  await page.getByRole("button", { name: "feed", exact: true }).click();
  await page.getByRole("button", { name: "复制分享链接", exact: true }).click();
  await page.evaluate(() => window.history.pushState(null, "", "/?search=new"));
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  await expect(input).toHaveValue("new");
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await input.fill("later");
  await page.evaluate(() => Reflect.get(window, "finishTimelineCopy")());
  await page.clock.fastForward(700);
  await page.clock.resume();
  await expect
    .poll(
      () =>
        state.requests.filter((r) => r.path === "/timeline-items").at(-1)
          ?.search,
    )
    .toBe("later");
  await expect(page.getByText("later", { exact: true })).toBeVisible();
});

test("IME composition stays in the input until its condition is confirmed", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.serviceLabels.push("日志");
  state.archiveItems = searchFixture();
  state.archiveItems[0].sync_service_id = "日志";
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await input.evaluate((element) => {
    element.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(element, "type:日志");
    element.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertCompositionText",
        data: "日志",
        isComposing: true,
      }),
    );
  });
  await page.clock.fastForward(700);
  expect(new URL(page.url()).search).toBe("");
  await expect(input).toHaveValue("type:日志");
  await page.clock.resume();
  await input.evaluate((element) =>
    element.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: "日志" }),
    ),
  );
  await input.press("Enter");
  await expect(
    page.getByRole("button", { name: "移除 类型: 日志", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
});

test("stored source links still work after their configuration is removed", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.archiveItems = searchFixture();
  state.archiveItems[0].sync_service_id = "retired-feed";
  await page.goto("/?search=type:retired-feed");
  await expect(page.getByText("旅行文章", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "移除 类型: retired-feed", exact: true }),
  ).toBeVisible();
  expect(
    state.requests.filter((r) => r.path === "/timeline-items").at(-1)
      ?.serviceLabel,
  ).toBe("retired-feed");
});

test("the archive date and site links fit the responsive toolbar", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  await page.goto("/");
  const toolbar = page.getByRole("complementary", { name: "时间线工具" });
  await expect(
    page.getByRole("button", {
      name: /^(访客预览|管理员模式)$/,
      includeHidden: true,
    }),
  ).toHaveCount(0);
  const reading = toolbar.getByRole("group", { name: "当前阅读年月" });
  await expect(reading.getByText("貳〇貳陸", { exact: true })).toBeVisible();
  await expect(reading.getByText("金秋十月", { exact: true })).toBeVisible();

  const configuredLinks = [
    { name: "个人主页", href: clientConfig.homepage },
    { name: "GitHub", href: clientConfig.github },
    {
      name: "电子邮件",
      href: clientConfig.email ? `mailto:${clientConfig.email}` : undefined,
    },
  ].flatMap(({ name, href }) => (href ? [{ name, href }] : []));
  const trigger = toolbar.getByRole("button", { name: "时间线菜单" });
  const search = toolbar.getByRole("textbox", { name: "搜索时间线" });
  const searchWidth = () =>
    search.evaluate((el) => el.getBoundingClientRect().width);
  const { width, height } = page.viewportSize()!;
  if (width >= 1024) {
    await expect(trigger).toBeHidden();
    for (const { name } of configuredLinks) {
      const link = toolbar.getByRole("link", { name, exact: true });
      await expect(link).toBeInViewport();
      expect(
        await link.evaluate((el) => el.getBoundingClientRect().top),
      ).toBeGreaterThan(height - 100);
    }
  }

  await page.setViewportSize({ width: 320, height });
  const narrowWidth = await searchWidth();
  expect(narrowWidth).toBeGreaterThan(96);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  await expect(trigger).toBeVisible();
  await trigger.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  for (const { name, href } of configuredLinks) {
    const link = toolbar.getByRole("link", { name, exact: true });
    await expect(link).toBeInViewport();
    await expect(link).toHaveAttribute("href", href);
  }
  await page.keyboard.press("Tab");
  await expect(
    toolbar.getByRole("button", { name: "登录", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    toolbar.getByRole("button", { name: "纸张浅色主题" }),
  ).toBeFocused();
  if (configuredLinks.length) {
    await page.keyboard.press("Tab");
    await expect(
      toolbar.getByRole("link", { name: configuredLinks[0].name, exact: true }),
    ).toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 390, height });
  expect(await searchWidth()).toBeGreaterThan(narrowWidth);
});

test("the timeline mounts only nearby cards after loading several pages", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.archiveItems = Array.from({ length: 77 }, (_, index) => {
    const date = new Date(Date.UTC(2026, 1, 20 - index)).toISOString();
    return {
      id: `virtual-${index}`,
      content_id: `virtual-${index}`,
      sync_service_id: "feed",
      sync_service_type: SyncServiceType.FEED,
      collectionLabels: [],
      title: `Virtual entry ${index + 1}`,
      content: "Timeline content\n\n".repeat(
        index === 0 ? 80 : (index % 5) + 1,
      ),
      url: "https://example.com/item",
      created_at: date,
      updated_at: date,
    };
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const first = page.getByRole("link", { name: /Virtual entry 1\b/ });
  const last = page.getByRole("link", { name: /Virtual entry 77\b/ });
  const scrollToEnd = () =>
    page.evaluate(() =>
      window.scrollTo(0, document.documentElement.scrollHeight),
    );
  await expect(first).toBeInViewport();
  await page.getByRole("button", { name: "展开全文" }).click();
  await page.getByRole("textbox", { name: "搜索时间线" }).focus();
  for (const index of [1, 2, 3]) {
    await expect
      .poll(async () => {
        await scrollToEnd();
        return state.requests.some(
          (request) =>
            request.path === "/timeline-items" &&
            request.page === String(index),
        );
      })
      .toBe(true);
  }
  await expect(page.getByText("没有更多噜")).toBeVisible();
  await scrollToEnd();
  await expect(last).toBeInViewport();
  await expect
    .poll(() => page.locator(".timeline-item").count())
    .toBeLessThan(30);
  await expect(first).toHaveCount(0);
  const reading = page.getByRole("group", { name: "当前阅读年月" });
  await expect(reading).toContainText("2025 年 12 月");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.getByRole("button", { name: "回到顶部" }).click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(first).toBeInViewport();
  await expect(page.getByRole("button", { name: "收起全文" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(last).toHaveCount(0);
  await expect(reading).toContainText("2026 年 02 月");

  await first.focus();
  await scrollToEnd();
  await expect(last).toBeInViewport();
  await expect(first).toBeFocused();
});

test("remounted image rows reserve their previously measured height", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  const imageUrl = "https://example.com/remembered-height.svg";
  state.archiveItems = Array.from({ length: 18 }, (_, index) => ({
    id: `image-row-${index}`,
    content_id: `image-row-${index}`,
    sync_service_id: "github",
    sync_service_type: SyncServiceType.GITHUB_ISSUE_COMMENT,
    collectionLabels: [],
    title: `Image row ${index}`,
    content:
      index === 0
        ? `# Remembered image\n\n![remembered](${imageUrl})`
        : `# Comment ${index}\n\n${"Other comment content.\n\n".repeat(12)}`,
    created_at: new Date(Date.UTC(2026, 1, 20 - index)).toISOString(),
    updated_at: new Date(Date.UTC(2026, 1, 20 - index)).toISOString(),
  }));
  let holdImage = false;
  let failImage = false;
  let imageRequests = 0;
  const { promise: imageGate, resolve: releaseImage } =
    Promise.withResolvers<void>();
  await page.route("**/remembered-height.svg*", async (route) => {
    imageRequests += 1;
    if (holdImage) await imageGate;
    if (failImage) return route.fulfill({ status: 404, body: "missing image" });
    await route.fulfill({
      contentType: "image/svg+xml",
      headers: { "cache-control": "no-store" },
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640"><rect width="640" height="640" fill="tomato"/></svg>',
    });
  });
  await page.addInitScript((url) => {
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLImageElement.prototype,
      "src",
    );
    if (!descriptor?.set) throw new Error("Image src setter is unavailable");
    const setSrc = descriptor.set;
    let imageVersion = 0;
    // Give remounts fresh requests instead of Chromium's decoded image cache.
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      ...descriptor,
      set(value: string) {
        if (value === url) value = `${value}?mount=${++imageVersion}`;
        setSrc.call(this, value);
      },
    });
  }, imageUrl);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const row = page.locator('[data-timeline-row="image-row-0"]');
  const image = row.locator("img");
  await expect
    .poll(() =>
      image.evaluate(
        (element) =>
          element instanceof HTMLImageElement && element.naturalWidth,
      ),
    )
    .toBe(640);
  const measuredHeight = await row.evaluate(
    (element) => element.getBoundingClientRect().height,
  );
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await expect(row).toHaveCount(0);
  holdImage = true;
  try {
    await page.mouse.wheel(0, -100_000);
    await expect(image).toBeAttached();
    await expect.poll(() => imageRequests).toBeGreaterThan(1);
    expect(
      await image.evaluate(
        (element) => element instanceof HTMLImageElement && element.complete,
      ),
    ).toBe(false);
    await expect
      .poll(() =>
        row.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeCloseTo(measuredHeight, 0);
    const viewport = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    await page.evaluate((expandedHeight) => {
      const descriptor = Object.getOwnPropertyDescriptor(window, "innerHeight");
      if (!descriptor) throw new Error("window.innerHeight is unavailable");
      Object.assign(window, { __innerHeightDescriptor: descriptor });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: expandedHeight,
      });
      window.dispatchEvent(new Event("resize"));
    }, viewport.height + 60);
    await expect
      .poll(() =>
        row.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeCloseTo(measuredHeight, 0);
    await page.evaluate(() => {
      const holder = window as Window & {
        __innerHeightDescriptor?: PropertyDescriptor;
      };
      if (holder.__innerHeightDescriptor) {
        Object.defineProperty(
          window,
          "innerHeight",
          holder.__innerHeightDescriptor,
        );
        delete holder.__innerHeightDescriptor;
      }
      window.dispatchEvent(new Event("resize"));
    });
    await page.setViewportSize({
      ...viewport,
      width: viewport.width >= 1024 ? 900 : viewport.width - 40,
    });
    await expect
      .poll(() =>
        row.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeLessThan(measuredHeight - 50);
    await page.setViewportSize(viewport);
    releaseImage();
    await expect
      .poll(() =>
        image.evaluate(
          (element) =>
            element instanceof HTMLImageElement && element.naturalWidth,
        ),
      )
      .toBe(640);
    await expect
      .poll(() =>
        row.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeCloseTo(measuredHeight, 0);
    await page.evaluate(() =>
      window.scrollTo(0, document.documentElement.scrollHeight),
    );
    await expect(row).toHaveCount(0);
    failImage = true;
    await page.mouse.wheel(0, -100_000);
    await expect(image).toBeAttached();
    await expect
      .poll(() =>
        image.evaluate(
          (element) => element instanceof HTMLImageElement && element.complete,
        ),
      )
      .toBe(true);
    expect(
      await image.evaluate(
        (element) =>
          element instanceof HTMLImageElement && element.naturalWidth,
      ),
    ).toBe(0);
    await expect
      .poll(() =>
        row.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeLessThan(measuredHeight - 50);
  } finally {
    releaseImage();
  }
});

test("remounted GitHub comments start collapsed without a height transition", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.archiveItems = Array.from({ length: 18 }, (_, index) => ({
    id: `comment-${index}`,
    content_id: `comment-${index}`,
    sync_service_id: "github",
    sync_service_type: SyncServiceType.GITHUB_ISSUE_COMMENT,
    collectionLabels: [],
    title: `Comment ${index}`,
    content: `# Comment ${index}\n\n${"Long comment paragraph.\n\n".repeat(80)}`,
    created_at: new Date(Date.UTC(2026, 1, 20 - index)).toISOString(),
    updated_at: new Date(Date.UTC(2026, 1, 20 - index)).toISOString(),
  }));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const card = document.querySelector<HTMLElement>(
        "#comment-0 div[tabindex='-1']",
      );
      if (card && !card.dataset.initialHeight) {
        card.dataset.initialHeight = String(
          card.getBoundingClientRect().height,
        );
      }
    }).observe(document, { childList: true, subtree: true });
    document.addEventListener("transitionrun", (event) => {
      const card = event.target;
      if (
        event.propertyName === "height" &&
        card instanceof HTMLElement &&
        card.matches("#comment-0 div[tabindex='-1']")
      ) {
        card.dataset.heightTransitions = String(
          Number(card.dataset.heightTransitions ?? 0) + 1,
        );
      }
    });
  });
  await page.goto("/");
  const card = page.locator("#comment-0 div[tabindex='-1']");
  await expect(card.getByRole("button", { name: "展开全文" })).toBeAttached();
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await expect(card).toHaveCount(0);
  await page.mouse.wheel(0, -100_000);
  await expect(card.getByRole("button", { name: "展开全文" })).toBeAttached();
  const initialHeight = Number(await card.getAttribute("data-initial-height"));
  const collapsedHeight = await page.evaluate(() => window.innerHeight * 0.8);
  expect(initialHeight).toBeLessThanOrEqual(collapsedHeight + 1);
  const initialTransitions = await card.evaluate(
    (element) =>
      new Promise<number>((resolve) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            resolve(
              Number(element.getAttribute("data-height-transitions") ?? 0),
            );
          }),
        );
      }),
  );
  expect(initialTransitions).toBe(0);
  await page.evaluate(() => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "innerHeight");
    if (!descriptor) throw new Error("window.innerHeight is unavailable");
    Object.assign(window, { __innerHeightDescriptor: descriptor });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: window.innerHeight + 60,
    });
    window.dispatchEvent(new Event("resize"));
  });
  await expect
    .poll(() =>
      card.evaluate((element) => element.getBoundingClientRect().height),
    )
    .toBeCloseTo(collapsedHeight, 0);
  await page.evaluate(() => {
    const holder = window as Window & {
      __innerHeightDescriptor?: PropertyDescriptor;
    };
    if (holder.__innerHeightDescriptor) {
      Object.defineProperty(
        window,
        "innerHeight",
        holder.__innerHeightDescriptor,
      );
      delete holder.__innerHeightDescriptor;
    }
    window.dispatchEvent(new Event("resize"));
  });
  await card.getByRole("button", { name: "展开全文" }).click();
  await expect(card).toHaveAttribute("data-height-transitions", "1");
  await expect
    .poll(() =>
      card.evaluate((element) => element.getBoundingClientRect().height),
    )
    .toBeGreaterThan(collapsedHeight);
});

test("archive joins pages within a month and follows the sorted reading position", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  const item = (title: string, created_at: string): TimelineItemClient => ({
    id: title,
    content_id: title,
    sync_service_id: "feed",
    sync_service_type: SyncServiceType.FEED,
    collectionLabels: [],
    title,
    content:
      '[链接](https://example.com)\n\n> 引用\n\n<pre><code><span class="pl-c">代码</span></code></pre>',
    created_at,
    updated_at: created_at,
  });
  const latest = {
    ...item("Latest article", "2026-02-10T12:30:00Z"),
    url: "https://example.com/technical-blog",
  };
  const coverName = "【Cover story】";
  state.archiveItems = [
    {
      ...latest,
      content: `${latest.content}\n\n<img src="${COVER_URL}" alt="归档图片">\n\n${"长文段落。\n\n".repeat(30)}`,
    },
    {
      ...item(coverName, "2025-12-27T11:45:00Z"),
      sync_service_id: "video",
      sync_service_type: SyncServiceType.BILIBILI_WORK,
      collectionLabels: [],
      url: "https://example.com/cover",
      attachments: [
        {
          filename: "cover.svg",
          url: COVER_URL,
        },
      ],
      content: "封面简介",
    },
    {
      ...item("Short comment", "2025-12-26T11:45:00Z"),
      sync_service_id: "github",
      sync_service_type: SyncServiceType.GITHUB_ISSUE_COMMENT,
      collectionLabels: [],
      content: "Short comment body",
    },
    ...Array.from({ length: 21 }, (_, index) => ({
      ...item(
        `Archive ${index}`,
        `2025-12-${String(25 - index).padStart(2, "0")}T11:45:00Z`,
      ),
      ...(index === 20 && { updated_at: "2026-03-14T09:15:00Z" }),
    })),
    {
      ...item("Final short comment", "2025-11-28T11:45:00Z"),
      sync_service_type: SyncServiceType.GITHUB_ISSUE_COMMENT,
      collectionLabels: [],
      content: "Final short comment body",
    },
  ];
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await page.goto("/");
  const year = (name: string) =>
    page.getByRole("heading", { name, exact: true });
  const reading = page.getByRole("group", { name: "当前阅读年月" });
  await expect(year("2026")).toBeVisible();
  await expect(year("2025")).toBeVisible();
  await expect(reading).toContainText("2026 年 02 月");
  const color = (locator: Locator) =>
    locator.evaluate((element) => getComputedStyle(element).color);
  const februaryLabel = reading.getByText("融冬二月", { exact: true });
  const darkMonthColor = await color(februaryLabel);
  const december = page.getByRole("region", { name: "12 月", exact: true });
  const decemberTick = december.getByRole("heading", {
    name: "12 月",
    exact: true,
  });
  const tickRotation = (locator: Locator) =>
    locator.evaluate((element) => getComputedStyle(element, "::before").rotate);
  expect(await tickRotation(year("2025"))).not.toBe(
    await tickRotation(decemberTick),
  );
  await expect(december.getByText("Short comment body")).toBeVisible();
  const cover = december.getByRole("img");
  await expect(cover).toBeVisible();
  const coverLink = december.getByRole("link", {
    name: coverName,
    exact: true,
  });
  await expect(coverLink).toHaveAttribute("href", "https://example.com/cover");
  await expect(coverLink.getByText("封面简介")).toBeVisible();
  const coverTitle = coverLink.getByRole("heading", { name: coverName });
  expect
    .soft(
      await coverTitle.evaluate(
        (element) => getComputedStyle(element).marginInlineStart,
      ),
    )
    .toBe("-10px");
  const overlay = coverTitle.locator("..");
  const gradient = () =>
    overlay.evaluate((element) => getComputedStyle(element).backgroundImage);
  const darkGradient = await gradient();
  expect(darkGradient).toContain("linear-gradient");
  const imageBounds = (await cover.boundingBox())!;
  expect((await coverTitle.boundingBox())!.y).toBeGreaterThan(
    imageBounds.y + imageBounds.height / 2,
  );
  await expect(coverTitle).toHaveCSS("color", "rgb(232, 230, 225)");
  const article = page
    .getByRole("region", { name: "02 月", exact: true })
    .locator("article");
  await expect(article).toHaveCSS("color", "rgb(232, 230, 225)");
  const title = article.getByRole("link", { name: "Latest article" });
  await expect(title).toHaveCSS("color", "rgb(255, 255, 255)");
  const entry = page.locator(".timeline-item").filter({
    has: page.getByRole("link", { name: "Latest article" }),
  });
  const timestamp = entry.locator("time");
  const tick = () =>
    entry.evaluate((element) => {
      const style = getComputedStyle(element, "::before");
      return { color: style.backgroundColor, scale: style.scale };
    });
  const idleTick = { color: "rgb(13, 14, 16)", scale: "none" };
  const isDesktop = page.viewportSize()!.width >= 1024;
  const hoverSupported = await page.evaluate(
    () => matchMedia("(hover: hover)").matches,
  );
  await expect.poll(tick).toEqual(idleTick);
  if (isDesktop)
    await expect(timestamp).toHaveCSS("color", "rgb(163, 162, 158)");
  if (hoverSupported) {
    await title.hover();
    await expect(title).toHaveCSS("background-size", "100% 100%");
    await expect(title).toHaveCSS("text-decoration-line", "none");
    await expect
      .poll(tick)
      .toEqual({ color: "rgb(232, 230, 225)", scale: "1.25" });
    if (isDesktop)
      await expect(timestamp).toHaveCSS("color", "rgb(232, 230, 225)");
    await page.mouse.move(0, 0);
    await expect.poll(tick).toEqual(idleTick);
  }
  await title.focus();
  await expect(title).toBeFocused();
  await expect
    .poll(tick)
    .toEqual({ color: "rgb(163, 162, 158)", scale: "1.25" });
  if (isDesktop)
    await expect(timestamp).toHaveCSS("color", "rgb(163, 162, 158)");
  await expect(article.locator("blockquote")).toHaveCSS(
    "color",
    "rgb(163, 162, 158)",
  );
  await expect(article.locator("pre")).toHaveCSS(
    "background-color",
    "rgb(33, 35, 40)",
  );
  await expect(article.getByText("代码")).toHaveCSS(
    "color",
    "rgb(163, 162, 158)",
  );
  await showToolbarControls(page);
  await page.getByRole("button", { name: "纸张浅色主题" }).click();
  await expect(article).toHaveCSS("color", "rgb(45, 41, 34)");
  await expect(title).toHaveCSS("color", "rgb(45, 41, 34)");
  const paperMonthColor = await color(februaryLabel);
  expect(paperMonthColor).not.toBe(darkMonthColor);
  const inactiveTickColor = await color(decemberTick);
  await expect(article.locator("blockquote")).toHaveCSS(
    "color",
    "rgb(95, 88, 76)",
  );
  await expect(article.locator("pre")).toHaveCSS(
    "background-color",
    "rgb(238, 229, 213)",
  );
  await expect(article.getByText("代码")).toHaveCSS("color", "rgb(95, 88, 76)");
  await expect(december.getByRole("img")).toHaveCSS("filter", "none");
  await expect(coverTitle).toHaveCSS("color", "rgb(45, 41, 34)");
  expect(await gradient()).toContain("linear-gradient");
  expect(await gradient()).not.toBe(darkGradient);
  const card = entry.locator("div[tabindex='-1']");
  const bounds = () =>
    card.evaluate((element) => {
      const { top, height, width } = element.getBoundingClientRect();
      return { top, height, width };
    });
  const expectIconRow = async (button: Locator) => {
    await expect(button).toBeVisible();
    await expect(button.locator("svg")).toHaveCount(1);
    expect.soft(await button.textContent()).toBe("");
    expect
      .soft((await button.boundingBox())!.width)
      .toBeCloseTo((await bounds()).width, 0);
  };
  const expand = card.getByRole("button", { name: "展开全文" });
  await expectIconRow(expand);
  const collapsedHeight = (await bounds()).height;
  expect(collapsedHeight).toBeCloseTo(
    await page.evaluate(() => window.innerHeight * 0.8),
    0,
  );
  await expand.press("Enter");
  await expect(card).toBeFocused();
  expect((await bounds()).height).toBeGreaterThan(collapsedHeight);
  await expect(page.locator(".timeline-item :focus")).toContainText(
    "Latest article",
  );
  await article.getByRole("link", { name: "归档图片" }).click();
  const lightbox = page.locator(".fancybox__container");
  const close = lightbox.getByRole("button", { name: "Close", exact: true });
  await expect(close).toHaveCSS("color", "rgb(45, 41, 34)");
  await expect(close).toHaveCSS("background-color", "rgb(255, 249, 239)");
  await expect(lightbox.getByRole("img", { name: "归档图片" })).toHaveCSS(
    "filter",
    "none",
  );
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();
  const collapse = card.getByRole("button", { name: "收起全文" });
  await expectIconRow(collapse);
  await collapse.scrollIntoViewIfNeeded();
  expect((await bounds()).top).toBeLessThan(0);
  await collapse.click({ position: { x: 6, y: 20 } });
  await expect(card).toBeFocused();
  await expect(expand).toBeVisible();
  await expect
    .poll(async () => (await bounds()).height)
    .toBeCloseTo(collapsedHeight, 0);
  await expect.poll(async () => (await bounds()).top).toBeGreaterThanOrEqual(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await reading.evaluate((element) => {
    element.addEventListener("transitionrun", (event) => {
      if (!(event instanceof TransitionEvent)) return;
      const transition = `${event.target instanceof Node ? event.target.textContent : ""}:${event.propertyName}`;
      element.dataset.dateTransitions = `${element.dataset.dateTransitions ?? ""} ${transition}`;
    });
  });
  await december.locator(".timeline-item").first().scrollIntoViewIfNeeded();
  await december
    .locator(".timeline-item")
    .first()
    .evaluate((entry) => {
      window.scrollBy(0, entry.getBoundingClientRect().top - 10);
    });
  await expect(reading).toContainText("2025 年 12 月");
  for (const label of ["貳〇貳陸", "貳〇貳伍", "融冬二月", "歲末十二"]) {
    for (const property of ["opacity", "translate"]) {
      await expect(reading).toHaveAttribute(
        "data-date-transitions",
        new RegExp(`${label}:${property}`),
        { timeout: 2_000 },
      );
    }
  }
  expect(await color(reading.getByText("歲末十二", { exact: true }))).not.toBe(
    paperMonthColor,
  );
  await expect(decemberTick).toHaveCSS("color", inactiveTickColor);
  await coverLink.focus();
  await expect(cover).toHaveCSS("scale", "1.01");
  const more = page.getByRole("button", { name: "加载更多" });
  await more.scrollIntoViewIfNeeded();
  await expect(december.getByText("Archive 20", { exact: true })).toBeVisible();
  await expect(december).toHaveCount(1);
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await expect(reading).toContainText("2025 年 11 月");
  await expect(
    page.getByRole("heading", { name: "11 月", exact: true }),
  ).not.toHaveAttribute("aria-current", "true");

  await page.getByRole("button", { name: "搜索排序" }).click();
  await page.getByRole("button", { name: "按更新时间排序" }).click();
  const march = page.getByRole("region", { name: "03 月", exact: true });
  const updated = march.locator("time");
  await expect(updated).toHaveText("03/14 09:15");
  await expect(updated).toHaveAttribute("datetime", "2026-03-14T09:15:00Z");
  await expect(march.getByText("Archive 20", { exact: true })).toBeVisible();
  await page.getByRole("textbox").fill("no matches");
  await expect(
    page.getByText("没有找到相关内容", { exact: true }),
  ).toBeVisible();
  await expect(reading).toBeEmpty();
  await expect(year("2026")).toHaveCount(0);
});

for (const colorScheme of ["dark", "light"] as const) {
  test(`static first paint uses ${colorScheme} and restores saved themes`, async ({
    page,
  }) => {
    const state = await backend(page);
    state.loggedIn = false;
    state.multiPage = true;
    const reducedMotion = colorScheme === "dark" ? "no-preference" : "reduce";
    await page.emulateMedia({ colorScheme, reducedMotion });
    const nextScripts = "**/_next/static/**/*.js";
    await page.route(nextScripts, (route) => route.abort());
    const root = page.locator("html");
    const theme = colorScheme === "dark" ? "dark" : "paper";
    const other = colorScheme === "dark" ? "paper" : "dark";
    const saved = () =>
      page.evaluate(() => localStorage.getItem("timeline-theme"));
    await page.goto("/");
    await expect(root).toHaveAttribute("data-theme", theme);
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      theme === "paper" ? "rgb(245, 239, 226)" : "rgb(13, 14, 16)",
    );
    expect(await saved()).toBe(theme);
    await expect(
      page.getByRole("button", { name: "纸张浅色主题" }),
    ).toHaveCount(0);

    await page.evaluate(() =>
      localStorage.setItem("timeline-theme", "invalid"),
    );
    await page.unroute(nextScripts);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (
        message.type() === "error" &&
        /hydrat|server.rendered HTML/i.test(message.text())
      )
        errors.push(message.text());
    });
    await page.goto("/?search=fixture&orderBy=updated_at");
    await showToolbarControls(page);
    const toggle = page.getByRole("button", { name: "纸张浅色主题" });
    await expect(toggle).toHaveAttribute(
      "aria-pressed",
      String(theme === "paper"),
    );
    const publicTitle = page.getByText("PUBLIC", { exact: true });
    await expect(publicTitle).toBeVisible();
    expect(await saved()).toBe(theme);
    const card = page
      .locator(".timeline-item")
      .filter({ has: publicTitle })
      .locator("div[tabindex='-1']");
    const outline = () =>
      card.evaluate(
        (element) => getComputedStyle(element, "::after").boxShadow,
      );
    const initialOutline = await outline();
    expect(initialOutline).toContain("inset");

    await root.evaluate((element) => {
      const startTransition = document.startViewTransition;
      if (!startTransition) return;
      document.startViewTransition = (update) => {
        element.setAttribute("data-theme-requested", "true");
        const transition = startTransition.call(document, update);
        void transition.ready.then(
          () => {
            const reveal = getComputedStyle(
              element,
              "::view-transition-new(root)",
            );
            element.setAttribute("data-theme-animation", reveal.animationName);
          },
          () => {},
        );
        return transition;
      };
    });
    await page.evaluate(() => window.scrollTo(0, window.innerHeight + 100));
    const position = await page.evaluate(() => window.scrollY);
    expect(position).toBeGreaterThan(0);
    await toggle.evaluate((button) => button.focus({ preventScroll: true }));
    await page.keyboard.press("Space");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute(
      "aria-pressed",
      String(other === "paper"),
    );
    await expect(root).toHaveAttribute("data-theme", other);
    expect(await saved()).toBe(other);
    if (reducedMotion === "reduce") {
      await expect(root).not.toHaveAttribute("data-theme-requested", "true");
    } else {
      await expect(root).toHaveAttribute(
        "data-theme-animation",
        "theme-reveal",
      );
    }
    expect(await outline()).toContain("inset");
    expect(await outline()).not.toBe(initialOutline);
    expect(await page.evaluate(() => window.scrollY)).toBe(position);
    await expect(page.getByRole("textbox")).toHaveValue("fixture");
    expect(new URL(page.url()).searchParams.get("orderBy")).toBe("updated_at");

    await page.emulateMedia({
      colorScheme: colorScheme === "dark" ? "light" : "dark",
    });
    await expect(root).toHaveAttribute("data-theme", other);
    await page.keyboard.press("Enter");
    await expect(root).toHaveAttribute("data-theme", theme);
    expect(await saved()).toBe(theme);
    expect(errors).toEqual([]);
    await page.route(nextScripts, (route) => route.abort());
    await page.reload();
    await expect(root).toHaveAttribute("data-theme", theme);
    expect(await saved()).toBe(theme);
  });
}

test("timeline requests can be retried without replacing loaded entries", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.multiPage = true;
  state.failTimelinePage = 0;
  await page.goto("/");
  const retry = page.getByRole("button", { name: "重试加载" });
  const failure = page.getByRole("alert").filter({ hasText: "时间线加载失败" });
  await expect(
    page.locator("[data-timeline-archive]").getByRole("alert"),
  ).toHaveText("时间线加载失败");
  await expect(page.getByText("没有找到相关内容", { exact: true })).toHaveCount(
    0,
  );
  state.failTimelinePage = null;
  await retry.click();
  await expect(page.getByText("PUBLIC", { exact: true })).toBeVisible();

  state.failTimelinePage = 1;
  await page.getByRole("button", { name: "加载更多" }).scrollIntoViewIfNeeded();
  await expect(failure).toBeVisible();
  await expect(page.getByText("PUBLIC-19", { exact: true })).toBeVisible();
  state.failTimelinePage = null;
  await retry.click();
  await expect(page.getByText("PUBLIC-24", { exact: true })).toBeVisible();
  await expect(failure).toBeHidden();
  await page.getByRole("button", { name: "回到顶部" }).click();
  await expect(page.getByText("PUBLIC", { exact: true })).toBeInViewport();
});

test("timeline disclosures preserve keyboard focus", async ({ page }) => {
  await backend(page);
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "搜索时间线" });
  const sort = page.getByRole("button", { name: "搜索排序" });
  const updated = page.getByRole("button", { name: "按更新时间排序" });
  const source = page
    .getByRole("button", { name: "feed", exact: true })
    .first();
  await input.fill("fixture");
  await page.getByRole("button", { name: "清空搜索" }).press("Enter");
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();

  await sort.press("Enter");
  await updated.press("Escape");
  await expect(sort).toBeFocused();
  await expect(updated).toBeHidden();
  await sort.press("Enter");
  await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/timeline-items" &&
        url.searchParams.get("orderBy") === "updated_at"
      );
    }),
    updated.press("Enter"),
  ]);
  await expect(sort).toBeFocused();
  await expect(updated).toBeHidden();

  await source.press("Enter");
  const link = page.getByRole("link", { name: "打开链接", exact: true });
  await link.press("Escape");
  await expect(source).toBeFocused();
  await expect(link).toBeHidden();
  await source.press("Enter");
  await input.press("Escape");
  await expect(input).toBeFocused();
  await expect(link).toBeHidden();
});

test("album navigation supports touch, visible indicators, and source actions", async ({
  page,
}, testInfo) => {
  const state = await backend(page);
  state.archiveItems = [
    {
      id: "album",
      content_id: "album",
      sync_service_id: "album",
      sync_service_type: SyncServiceType.QZONE_TALK,
      collectionLabels: [],
      label: "相册",
      title: "Album",
      content: "",
      url: "https://example.com/album",
      created_at: "2026-10-03T01:00:00Z",
      updated_at: "2026-10-03T01:00:00Z",
      attachments: ["one.svg", "two.svg"].map((filename) => ({
        filename,
        url: COVER_URL,
      })),
    },
  ];
  await page.goto("/");
  const first = page.getByRole("button", { name: "跳转到第 1 张" });
  const second = page.getByRole("button", { name: "跳转到第 2 张" });
  await expect(first).toBeVisible();
  await expect(first.locator("..")).toHaveCSS("opacity", "1");
  await expect(first).toHaveAttribute("aria-current", "true");
  if (testInfo.project.use.hasTouch) {
    const image = page.getByRole("button", { name: "查看第 1 张图片" });
    await image.scrollIntoViewIfNeeded();
    const bounds = (await image.boundingBox())!;
    const x = Math.round(bounds.x + bounds.width / 2);
    const y = Math.round(bounds.y + bounds.height / 2);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x - 75, y }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await cdp.detach();
  } else {
    await page.getByRole("button", { name: "下一张" }).click();
  }
  await expect(second).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("button", { name: "上一张" })).toBeVisible();
  await expect(page.locator(".fancybox__container")).toBeHidden();

  await first.click();
  await expect(first).toHaveAttribute("aria-current", "true");
  await page.getByRole("button", { name: "查看第 1 张图片" }).click();
  const lightbox = page.locator(".fancybox__container");
  await expect(lightbox).toBeVisible();
  await lightbox.getByRole("button", { name: /next/i }).click();
  await lightbox.getByRole("button", { name: "Close", exact: true }).click();
  await expect(second).toHaveAttribute("aria-current", "true");

  await page.getByRole("button", { name: "相册", exact: true }).click();
  await page.getByRole("button", { name: "设为私密" }).click();
  await page.getByRole("button", { name: "确认", exact: true }).click();
  await expect(page.getByText("私密", { exact: true })).toBeVisible();
});

test("primary admin actions stay in view while reading long logs", async ({
  page,
}) => {
  const state = await backend(page);
  state.logCount = 40;
  const mobile = (page.viewportSize()?.width ?? 0) < 640;
  if (mobile) await page.setViewportSize({ width: 375, height: 780 });
  await page.goto("/");
  const entry = page.getByRole("button", { name: "管理面板", exact: true });
  await expect(entry).toHaveCount(1);
  await entry.click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("tab", { name: "日志" }).click();
  const logs = panel.locator("pre").filter({ hasText: "LOG-MARKER" });
  await expect(logs).toHaveCount(1);
  const rows = logs.getByRole("group", { name: "错误", exact: true });
  await expect(rows).toHaveCount(40);
  await expect(rows.nth(1)).toContainText("[Sync] <img");
  const lineNumber = (row: Locator) =>
    row.evaluate((element) => getComputedStyle(element, "::before").content);
  expect(await lineNumber(rows.nth(1))).toBe('"2"');
  expect(await lineNumber(rows.last())).toBe('"40"');
  await logs.evaluate((element) => element.scrollIntoView({ block: "end" }));
  for (const name of ["退出登录", "关闭管理面板"]) {
    await expect(panel.getByRole("button", { name })).toBeInViewport();
  }
  await expect(panel.getByText("访客预览", { exact: true })).toHaveCount(0);
  await expect(panel.getByRole("tab", { name: "同步" })).toBeInViewport();
  if (mobile) {
    await page.setViewportSize({ width: 780, height: 375 });
    await expect(
      panel.getByRole("button", { name: "退出登录" }),
    ).toBeInViewport();
    await expect(logs).toBeVisible();
  } else {
    const bounds = await panel.boundingBox();
    expect(bounds?.x).toBeGreaterThan(0);
    expect(bounds!.x + bounds!.width).toBe(page.viewportSize()!.width);
  }
  await page.keyboard.press("Escape");
  await expect(entry).toBeFocused();
});

test("visitors can return to the top of a long timeline", async ({ page }) => {
  const state = await backend(page);
  state.loggedIn = false;
  state.multiPage = true;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.getByText("PUBLIC", { exact: true })).toBeVisible();
  const backToTop = page.getByRole("button", { name: "回到顶部" });
  await expect(backToTop).toBeHidden();
  await page.evaluate(() => window.scrollTo(0, window.innerHeight + 100));
  await expect(backToTop).toBeInViewport();
  const siteLinks = page.getByRole("list", { name: "站点链接" });
  if (await siteLinks.isVisible()) {
    const button = (await backToTop.boundingBox())!;
    const links = (await siteLinks.boundingBox())!;
    expect(button.y + button.height).toBeCloseTo(links.y + links.height);
  }
  await backToTop.click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(backToTop).toBeHidden();
});

test("admin panel is keyboard accessible and a completed run refreshes timeline once", async ({
  page,
}) => {
  const state = await backend(page);
  state.history.push({
    id: "historical-run",
    trigger: "scheduled",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    status: "succeeded",
    services: [],
  });
  const timelineReads = () =>
    state.requests.filter((request) =>
      request.path.startsWith("/timeline-items"),
    ).length;
  await recordDialogMotion(page);
  await page.goto("/");
  await expect(page.getByText("PRIVATE", { exact: true })).toBeVisible();
  const initialReads = timelineReads();
  const entry = page
    .getByRole("button", { name: "管理面板", exact: true })
    .filter({ visible: true });
  await entry.focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await expect(panel).toBeVisible();
  const motion = page.viewportSize()!.width >= 1024 ? "translate" : "scale";
  await expect(panel).toHaveAttribute("data-motion", new RegExp(motion));
  await expect(panel).toHaveAttribute("data-motion", /opacity::backdrop/);
  await expect(panel.getByText("运行 historical-run")).toBeVisible();
  await panel.getByRole("tab", { name: "同步", exact: true }).focus();
  await page.keyboard.press("End");
  await expect(
    panel.getByRole("tab", { name: "合集", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(
    panel.getByRole("tab", { name: "日志", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Home");
  await expect(
    panel.getByRole("tab", { name: "同步", exact: true }),
  ).toBeFocused();
  await panel.getByRole("button", { name: "开始同步" }).click();
  const selection = page.getByRole("dialog", { name: "选择同步任务" });
  await expect(
    selection.getByRole("checkbox", { name: "博客(feed)" }),
  ).toBeChecked();
  await expect(
    selection.getByRole("checkbox", { name: "博客(empty)" }),
  ).toBeChecked();
  await expect(selection.getByRole("checkbox")).toHaveCount(2);
  expect(state.run).toBeNull();
  await selection.getByRole("button", { name: "立即同步" }).click();
  await expect(panel.getByRole("status")).toContainText("正在等待执行结果");
  await expect(panel.getByRole("button", { name: "开始同步" })).toBeDisabled();
  expect(timelineReads()).toBe(initialReads);
  const itemReads = () =>
    state.requests.filter((request) => request.path === "/timeline-items")
      .length;
  const before = itemReads();
  await expect(panel.getByText(/新增或更新/)).toHaveCount(0);
  state.run!.status = "succeeded";
  state.run!.finishedAt = new Date().toISOString();
  state.run!.services = [
    {
      id: "feed",
      type: SyncServiceType.FEED,
      status: "succeeded",
      itemCount: 3,
    },
    {
      id: "empty",
      type: SyncServiceType.FEED,
      status: "succeeded",
      itemCount: 0,
    },
  ];
  state.history.unshift(state.run!);
  state.run = {
    ...state.run!,
    id: "newer-scheduled-run",
    trigger: "scheduled",
    services: [],
  };
  await expect(panel.getByText(/^运行 /)).toHaveText([
    "运行 newer-scheduled-run",
    "运行 test-run",
    "运行 historical-run",
  ]);
  await expect(panel.getByText("新增或更新 3 条")).toBeVisible();
  await expect(panel.getByText("新增或更新 0 条")).toBeVisible();
  await expect(panel.getByRole("status")).toContainText("本轮同步已结束");
  await expect.poll(itemReads).toBe(before + 1);

  const filter = panel.getByRole("combobox", { name: "同步任务" });
  await filter.selectOption({ label: "博客(feed)" });
  await expect(panel.getByText("新增或更新 3 条")).toBeVisible();
  await expect(panel.getByText("新增或更新 0 条")).toHaveCount(0);
  await filter.selectOption({ label: "博客(empty)" });
  await expect(panel.getByText("新增或更新 0 条")).toBeVisible();
  await expect(panel.getByText("新增或更新 3 条")).toHaveCount(0);
  expect(timelineReads()).toBe(initialReads + 1);

  const scheduled = state.run!;
  state.run = null;
  state.history = Array.from({ length: 10 }, (_, index) => ({
    ...scheduled,
    id: `scheduled-${index}`,
  }));
  await expect(panel.getByText("当前任务尚无同步记录。")).toBeVisible();
  await expect.poll(itemReads).toBe(before + 2);
  await filter.selectOption({ label: "全部任务" });
  await expect(panel.getByText("运行 scheduled-0")).toBeVisible();
  await expect(panel.getByRole("status")).toHaveText(
    "同步已受理（test-run）。",
  );
  await expect.poll(itemReads).toBe(before + 2);

  await page.keyboard.press("Escape");
  await expect(panel).not.toBeVisible();
  await expect(entry).toBeFocused();
});

test("the sync picker submits the currently enabled selection after a status refresh", async ({
  page,
}) => {
  const state = await backend(page);
  await page.goto("/");
  await page
    .getByRole("button", { name: "管理面板", exact: true })
    .filter({ visible: true })
    .click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  await panel.getByRole("combobox", { name: "同步任务" }).selectOption("feed");
  await panel.getByRole("button", { name: "开始同步" }).click();
  const picker = page.getByRole("dialog", { name: "选择同步任务" });
  const removed = picker.getByRole("checkbox", { name: "博客(feed)" });
  const remaining = picker.getByRole("checkbox", { name: "博客(empty)" });
  await expect(removed).toBeChecked();
  await expect(remaining).not.toBeChecked();
  const unfiltered = page.waitForRequest(
    (request) => {
      const url = new URL(request.url());
      return (
        request.method() === "GET" &&
        url.pathname === "/admin/sync" &&
        !url.searchParams.has("serviceId")
      );
    },
    { timeout: 5000 },
  );
  state.syncServices = state.syncServices.filter(({ id }) => id !== "feed");
  await expect(removed).toHaveCount(0);

  const confirm = picker.getByRole("button", { name: "立即同步" });
  await expect(confirm).toBeDisabled();
  await unfiltered;
  await remaining.check();
  const submitted = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/admin/sync",
  );
  await confirm.click();
  expect((await submitted).postDataJSON()).toEqual({ serviceIds: ["empty"] });
});

test("a QQ session failure opens the account QR route", async ({ page }) => {
  const state = await backend(page);
  state.history.push({
    id: "qzone-failure",
    trigger: "scheduled",
    startedAt: "2026-11-03T00:00:00Z",
    finishedAt: "2026-11-03T00:01:00Z",
    status: "failed",
    services: [
      {
        id: "qzone-expired",
        type: SyncServiceType.QZONE_TALK,
        status: "failed",
        error: "QQ 空间登录已失效，请扫码并确认登录。",
        qzoneLoginPath: "/qzone-login?qqNumber=123456789",
      },
      {
        id: "qzone-network-error",
        type: SyncServiceType.QZONE_TALK,
        status: "failed",
        error: "Network error",
      },
    ],
  });
  await page.goto("/");
  const qrUrl = new URL(
    `${(clientConfig.apiBaseURL ?? "").replace(/\/$/, "")}/qzone-login?qqNumber=123456789`,
    page.url(),
  ).href;
  await page
    .context()
    .route(qrUrl, (route) => route.fulfill({ body: "QR fixture" }));
  await page
    .getByRole("button", { name: "管理面板", exact: true })
    .filter({ visible: true })
    .click();
  const panel = page.getByRole("dialog", { name: "管理面板" });
  const links = panel.getByRole("link", { name: "显示登录二维码" });
  await expect(links).toHaveCount(1);
  await expect(panel.getByText(/QQ 空间登录已失效/)).toBeVisible();
  const popup = page.waitForEvent("popup");
  await links.click();
  await expect(await popup).toHaveURL(qrUrl);
});

test("logs are text, can be filtered and paused, and stop polling when closed or hidden", async ({
  page,
}, testInfo) => {
  const state = await backend(page);
  await page.clock.install();
  await page.goto("/");
  await page
    .getByRole("button", { name: "管理面板", exact: true })
    .filter({ visible: true })
    .click();
  await page.getByRole("tab", { name: "日志", exact: true }).click();
  const panel = page.getByRole("dialog");
  await expect(panel.getByText(/LOG-MARKER/)).toBeVisible();
  await expect(panel.getByText(/LOG-STACK-MARKER/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("admin-logs.png") });
  expect(await page.evaluate(() => "logInjected" in window)).toBe(false);
  const requests = () =>
    state.requests.filter((request) => request.path === "/admin/logs").length;
  const initialCount = requests();
  await page.clock.fastForward(5000);
  await expect.poll(requests).toBe(initialCount + 1);
  await panel.getByRole("checkbox", { name: "自动刷新" }).uncheck();
  const pausedCount = requests();
  await page.clock.fastForward(6000);
  expect(requests()).toBe(pausedCount);
  await panel.getByRole("button", { name: "刷新日志" }).click();
  await expect.poll(requests).toBe(pausedCount + 1);
  await panel.getByRole("textbox", { name: "模块" }).fill("m");
  await panel.getByRole("textbox", { name: "模块" }).fill("missing");
  await panel.getByRole("textbox", { name: "关键词" }).fill("LOG-MARKER");
  expect(requests()).toBe(pausedCount + 1);
  await page.clock.fastForward(500);
  await expect(panel.getByText("无匹配日志。", { exact: true })).toBeVisible();
  expect(requests()).toBe(pausedCount + 2);
  await panel.getByRole("textbox", { name: "模块" }).fill("");
  await page.clock.fastForward(500);
  await panel.getByRole("checkbox", { name: "自动刷新" }).check();
  await expect(panel.getByText(/LOG-MARKER/)).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const hiddenCount = requests();
  await page.clock.fastForward(6000);
  expect(requests()).toBe(hiddenCount);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await panel.getByRole("tab", { name: "同步", exact: true }).click();
  const switchedCount = requests();
  await page.clock.fastForward(6000);
  expect(requests()).toBe(switchedCount);
  await panel.getByRole("button", { name: "关闭管理面板" }).click();
  const closedCount = state.requests.filter((request) =>
    request.path.startsWith("/admin/"),
  ).length;
  await page.clock.fastForward(6000);
  expect(
    state.requests.filter((request) => request.path.startsWith("/admin/"))
      .length,
  ).toBe(closedCount);
});

test("logout failure keeps data and allows a successful retry", async ({
  page,
}) => {
  const state = await backend(page);
  await page.goto("/");
  await page
    .getByRole("button", { name: "管理面板", exact: true })
    .filter({ visible: true })
    .click();
  state.failLogout = true;
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("alert").filter({ hasText: "退出失败" }),
  ).toBeVisible();
  await expect(page.getByText("PRIVATE", { exact: true })).toBeVisible();
  state.failLogout = false;
  await page.getByRole("button", { name: "重试退出", exact: true }).click();
  await expect(page.getByText("PRIVATE", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "管理面板", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText("PUBLIC", { exact: true })).toBeVisible();
});

test("guest preview preserves login and filters while replacing cached private data", async ({
  page,
}) => {
  const state = await backend(page);
  await page.goto("/?search=fixture%20type:feed&orderBy=updated_at");
  await expect(page.getByText("PRIVATE", { exact: true })).toBeVisible();
  const themeToggle = page.getByRole("button", {
    name: "纸张浅色主题",
    includeHidden: true,
  });
  const previewToggle = page.getByRole("button", {
    name: /^(访客预览|管理员模式)$/,
  });
  const menuTrigger = page.getByRole("button", { name: "时间线菜单" });
  const reading = page.getByRole("group", { name: "当前阅读年月" });
  await expect(reading).toContainText("2026 年 11 月");
  await expect(previewToggle).toBeInViewport({ ratio: 1 });
  await expect(previewToggle).toHaveAccessibleName("管理员模式");
  await expect(previewToggle.locator("svg")).toBeVisible();
  await expect(previewToggle).toHaveText("");
  const viewport = page.viewportSize()!;
  const previewBounds = (await previewToggle.boundingBox())!;
  expect(
    viewport.width - previewBounds.x - previewBounds.width,
  ).toBeLessThanOrEqual(48);
  expect(
    viewport.height - previewBounds.y - previewBounds.height,
  ).toBeLessThanOrEqual(48);
  const panelBounds = (await page
    .getByRole("button", { name: "管理面板", exact: true })
    .boundingBox())!;
  expect(panelBounds.y + panelBounds.height).toBeLessThan(previewBounds.y);
  await showToolbarControls(page);
  if ((await themeToggle.getAttribute("aria-pressed")) === "false")
    await themeToggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  const login = page.getByRole("button", { name: "登录", exact: true });
  await expect(login).toHaveCount(0);
  await previewToggle.press("Space");
  await expect(previewToggle).toBeFocused();
  await expect(previewToggle).toHaveAccessibleName("访客预览");
  await expect(previewToggle.locator("svg")).toBeVisible();
  await expect(previewToggle).toHaveText("");
  expect(await previewToggle.boundingBox()).toEqual(previewBounds);
  await showToolbarControls(page);
  await expect(login).toBeVisible();
  const loginBounds = (await login.boundingBox())!;
  const previewThemeBounds = (await themeToggle.boundingBox())!;
  expect(loginBounds.y + loginBounds.height).toBeLessThanOrEqual(
    previewThemeBounds.y,
  );
  await expect(page.getByRole("region", { name: "访客预览" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "退出登录" })).toHaveCount(0);
  await expect(themeToggle).toHaveAttribute("aria-pressed", "true");
  await expect(reading).toContainText("2026 年 10 月");
  await expect(page.getByText("PRIVATE", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("textbox").filter({ visible: true })).toHaveValue(
    "fixture",
  );
  expect(state.loggedIn).toBe(true);
  expect(
    state.requests.filter((request) => request.path === "/logout"),
  ).toHaveLength(0);
  await page.getByRole("button", { name: "feed", exact: true }).first().click();
  await expect(page.getByRole("link", { name: "打开链接" })).toBeVisible();
  await expect(page.getByRole("button", { name: "设为私密" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "删除", exact: true }),
  ).toHaveCount(0);
  await previewToggle.click();
  await expect(previewToggle).toBeFocused();
  await expect(previewToggle).toHaveAccessibleName("管理员模式");
  await expect(page.getByText("PRIVATE", { exact: true })).toBeVisible();
  await expect(themeToggle).toHaveAttribute("aria-pressed", "true");
  await expect(reading).toContainText("2026 年 11 月");
  await expect(page.getByRole("textbox").filter({ visible: true })).toHaveValue(
    "fixture",
  );
  expect(
    state.requests
      .filter((request) => request.path === "/timeline-items")
      .map((request) => request.view),
  ).toContain("public");
  expect(
    state.requests
      .filter((request) => request.path === "/timeline-items")
      .at(-1)?.view,
  ).toBe("admin");
  for (const request of state.requests.filter((request) =>
    request.path.startsWith("/timeline-items"),
  )) {
    expect(request.search).toBe("fixture");
    expect(request.serviceLabel).toBe("feed");
    expect(request.orderBy).toBe("updated_at");
  }
  await previewToggle.click();
  await page.reload();
  await expect(page.getByText("PRIVATE", { exact: true })).toBeVisible();
  await expect(previewToggle).toHaveAttribute("aria-label", "管理员模式");
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(previewToggle).toBeInViewport({ ratio: 1 });
  await expect(themeToggle).toBeHidden();
  await showToolbarControls(page);
  await expect(themeToggle).toHaveCSS("border-width", "0px");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  await page.keyboard.press("Escape");
  await expect(menuTrigger).toBeFocused();
  for (const width of [640, 767, 768, 1023]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(previewToggle).toBeInViewport({ ratio: 1 });
    await expect(themeToggle).toHaveCount(1);
    await expect(themeToggle).toBeInViewport();
    if (width < 768) {
      await expect(themeToggle.locator("span")).toBeHidden();
      expect((await themeToggle.boundingBox())!.width).toBe(44);
    } else await expect(themeToggle.locator("span")).toBeVisible();
    await expect(themeToggle).toHaveAttribute("aria-pressed", "true");
    const themeBounds = (await themeToggle.boundingBox())!;
    if (await menuTrigger.isVisible())
      expect((await menuTrigger.boundingBox())!.y).toBe(themeBounds.y);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  }
});

for (const transition of ["preview", "logout", "401"] as const) {
  test(`late private pages and logs cannot return after ${transition}`, async ({
    page,
  }) => {
    const state = await backend(page);
    state.multiPage = true;
    await page.goto("/");
    await expect(page.getByText("PRIVATE", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "加载更多", exact: true }).click();
    await expect(page.getByText("PUBLIC", { exact: true })).toBeVisible();
    await page
      .getByRole("button", { name: "管理面板", exact: true })
      .filter({ visible: true })
      .click();
    const panel = page.getByRole("dialog");
    await panel.getByRole("tab", { name: "日志", exact: true }).click();
    await expect(panel.getByText(/LOG-MARKER/)).toBeVisible();
    let releaseLogs = () => {};
    let releaseTimeline = () => {};
    state.logsGate = new Promise<void>((resolve) => {
      releaseLogs = resolve;
    });
    state.timelineGate = new Promise<void>((resolve) => {
      releaseTimeline = resolve;
    });
    const pendingLogs = page.waitForRequest(
      (request) => new URL(request.url()).pathname === "/admin/logs",
    );
    await panel.getByRole("button", { name: "刷新日志" }).click();
    await pendingLogs;
    state.run = {
      id: "completed-run",
      trigger: "scheduled",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: "running",
      services: [],
    };
    await panel.getByRole("tab", { name: "同步", exact: true }).click();
    await expect(panel.getByText("运行中", { exact: true })).toBeVisible();
    state.run.status = "succeeded";
    state.run.finishedAt = new Date().toISOString();
    const pendingTimeline = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === "/timeline-items" &&
        new URL(request.url()).searchParams.get("view") === "admin",
    );
    await panel.getByRole("button", { name: "刷新状态" }).click();
    await pendingTimeline;
    const previewToggle = page.getByRole("button", {
      name: /^(访客预览|管理员模式)$/,
      includeHidden: true,
    });
    if (transition === "preview") {
      await panel.getByRole("button", { name: "关闭管理面板" }).click();
      await previewToggle.click();
    } else if (transition === "logout")
      await panel
        .getByRole("button", { name: "退出登录", exact: true })
        .click();
    else {
      state.expireSync = true;
      await panel.getByRole("button", { name: "刷新状态" }).click();
    }
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText("PRIVATE", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/LOG-MARKER/)).toHaveCount(0);
    const oldResponses = Promise.all([
      page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/admin/logs",
      ),
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/timeline-items" &&
          new URL(response.url()).searchParams.get("view") === "admin",
      ),
    ]);
    releaseLogs();
    releaseTimeline();
    await oldResponses;
    await expect(page.getByText("PRIVATE", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/LOG-MARKER/)).toHaveCount(0);
    await expect(page.getByText("PUBLIC", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("group", { name: "当前阅读年月" }),
    ).toContainText(/\d{4} 年 \d{2} 月/);
    if (transition === "preview") {
      await expect(previewToggle).toBeInViewport();
      await expect(previewToggle).toHaveAccessibleName("访客预览");
      expect(state.loggedIn).toBe(true);
    } else await expect(previewToggle).toHaveCount(0);
  });
}

test("unknown acceptance is reconciled with GET and closing the panel stops polling without cancelling work", async ({
  page,
}) => {
  const state = await backend(page);
  state.loseAcceptance = true;
  await page.goto("/");
  const entry = page.getByRole("button", { name: "管理面板", exact: true });
  await entry.click();
  const panel = page.getByRole("dialog");
  await panel.getByRole("combobox", { name: "同步任务" }).selectOption("empty");
  await panel.getByRole("button", { name: "开始同步" }).click();
  const selection = page.getByRole("dialog", { name: "选择同步任务" });
  const feed = selection.getByRole("checkbox", { name: "博客(feed)" });
  const empty = selection.getByRole("checkbox", { name: "博客(empty)" });
  const confirm = selection.getByRole("button", { name: "立即同步" });
  await expect(feed).not.toBeChecked();
  await expect(empty).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(selection).toBeHidden();
  await expect(panel.getByRole("button", { name: "开始同步" })).toBeFocused();
  await panel.getByRole("button", { name: "开始同步" }).click();
  await empty.uncheck();
  await expect(confirm).toBeDisabled();
  await feed.check();
  await confirm.click();
  await expect(panel.getByRole("status")).toContainText("受理结果未知");
  expect(state.run?.services.map(({ id }) => id)).toEqual(["feed"]);
  await expect(panel.getByRole("button", { name: "开始同步" })).toBeDisabled();
  const heading = (await panel
    .getByRole("heading", { name: "管理面板" })
    .boundingBox())!;
  await page.mouse.move(heading.x + 10, heading.y + 10);
  await page.mouse.down();
  await page.mouse.move(1, 1);
  await page.mouse.up();
  await expect(panel).toBeVisible();
  await page.mouse.click(1, 1);
  await expect(panel).not.toBeVisible();
  await expect(entry).toBeFocused();
  const reads = state.requests.filter(
    (request) => request.path === "/admin/sync" && request.method === "GET",
  ).length;
  await page.waitForTimeout(2200);
  expect(
    state.requests.filter(
      (request) => request.path === "/admin/sync" && request.method === "GET",
    ),
  ).toHaveLength(reads);
  expect(
    state.requests.filter(
      (request) => request.path === "/admin/sync" && request.method === "POST",
    ),
  ).toHaveLength(1);
  expect(state.run?.status).toBe("running");
});

test("native login modal traps focus and cleans up each dismissal", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  await recordDialogMotion(page);

  for (const dismissal of ["escape", "button", "backdrop"]) {
    const reduced = dismissal === "button";
    await page.emulateMedia({
      reducedMotion: reduced ? "reduce" : "no-preference",
    });
    await page.goto("/?login&search=fixture#timeline");
    const dialog = page.getByRole("dialog", { name: "管理员登录" });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(
      true,
    );
    if (reduced) {
      await expect(dialog).toHaveCSS("transition-duration", "0s");
    } else {
      await expect(dialog).toHaveAttribute("data-motion", /scale/);
      await expect(dialog).toHaveAttribute("data-motion", /opacity::backdrop/);
    }

    const username = dialog.getByRole("textbox", { name: "用户名" });
    const search = page.locator('input[aria-label="搜索时间线"]');
    await expect(search).toBeAttached();
    await username.focus();
    await search.evaluate((element) => element.focus());
    await expect(username).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByLabel("密码", { exact: true })).toBeFocused();

    if (dismissal === "escape") await page.keyboard.press("Escape");
    else if (dismissal === "button")
      await dialog.getByRole("button", { name: "关闭登录" }).click();
    else await page.mouse.click(1, 1);

    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/\?search=fixture#timeline$/);
  }
});

test("login confirmation gates admin requests, and the login form still works", async ({
  page,
}) => {
  const state = await backend(page);
  state.loggedIn = false;
  await page.goto("/?search=fixture#timeline");
  await showToolbarControls(page);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(/\/\?search=fixture&login=?#timeline$/);
  await expect(
    page.getByRole("button", { name: "管理面板", exact: true }),
  ).toHaveCount(0);
  expect(
    state.requests.filter((request) => request.path.startsWith("/admin/")),
  ).toHaveLength(0);
  const dialog = page.getByRole("dialog", { name: "管理员登录" });
  await dialog.getByLabel("用户名").fill("test");
  await dialog.getByLabel("密码").fill("test");
  await dialog.getByRole("button", { name: "登 录", exact: true }).click();
  await expect(page).toHaveURL(/\/\?search=fixture#timeline$/);
  await expect(
    page
      .getByRole("button", { name: "管理面板", exact: true })
      .filter({ visible: true }),
  ).toBeVisible();
});

test("unconfirmed identity issues no admin reads and log 401 clears existing restricted data", async ({
  page,
}) => {
  const state = await backend(page);
  let releaseLogin = () => {};
  state.loginGate = new Promise<void>((resolve) => {
    releaseLogin = resolve;
  });
  await page.goto("/");
  await expect
    .poll(
      () =>
        state.requests.filter((request) => request.path === "/login").length,
    )
    .toBe(1);
  await expect(page.getByText("正在确认登录状态…")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "管理面板", exact: true }),
  ).toHaveCount(0);
  expect(
    state.requests.filter(
      (request) =>
        request.path.startsWith("/admin/") ||
        request.path.startsWith("/timeline-items"),
    ),
  ).toHaveLength(0);
  releaseLogin();
  await expect(page.getByText("PRIVATE", { exact: true })).toBeVisible();
  expect(
    state.requests
      .filter((request) => request.path.startsWith("/timeline-items"))
      .every((request) => request.view === "admin"),
  ).toBe(true);
  await page
    .getByRole("button", { name: "管理面板", exact: true })
    .filter({ visible: true })
    .click();
  await page.getByRole("tab", { name: "日志", exact: true }).click();
  await expect(page.getByRole("dialog").getByText(/LOG-MARKER/)).toBeVisible();
  state.expireLogs = true;
  await page.getByRole("button", { name: "刷新日志" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText(/LOG-MARKER/)).toHaveCount(0);
  await expect(page.getByText("PRIVATE", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "管理面板", exact: true }),
  ).toHaveCount(0);
});

test("inline confirmation updates the cache only for confirmed admin actions", async ({
  page,
}) => {
  const state = await backend(page);
  const nativeDialogs: string[] = [];
  page.on("dialog", (dialog) => {
    nativeDialogs.push(dialog.type());
    void dialog.dismiss();
  });
  await page.goto("/");
  const item = page
    .locator(".timeline-item")
    .filter({ has: page.getByText("PRIVATE", { exact: true }) });
  const source = item.getByRole("button", { name: "feed", exact: true });
  const confirm = item.getByRole("button", { name: "确认", exact: true });
  const cancel = item.getByRole("button", { name: "取消", exact: true });
  const remove = item.getByRole("button", { name: "删除", exact: true });
  const requestCount = (method: string) =>
    state.requests.filter(
      (request) =>
        request.path === "/timeline-items/PRIVATE" && request.method === method,
    ).length;

  await source.click();
  await item.getByRole("button", { name: "设为公开", exact: true }).click();
  await expect(cancel).toBeFocused();
  expect(requestCount("PATCH")).toBe(0);
  await confirm.click();
  await expect(source).toBeFocused();
  await expect(item.getByText("私密", { exact: true })).toHaveCount(0);
  await source.click();
  await expect(
    item.getByRole("button", { name: "设为私密", exact: true }),
  ).toBeVisible();
  expect(requestCount("PATCH")).toBe(1);

  await remove.click();
  await cancel.click();
  await expect(remove).toBeVisible();
  await remove.click();
  await page.keyboard.press("Escape");
  await expect(source).toBeFocused();
  await expect(confirm).toBeHidden();
  await source.click();
  await remove.click();
  await page.getByRole("heading", { name: "2026", exact: true }).click();
  await expect(confirm).toBeHidden();
  expect(requestCount("DELETE")).toBe(0);

  await source.click();
  await remove.click();
  await confirm.click();
  await expect(item).toHaveCount(0);
  expect(requestCount("DELETE")).toBe(1);
  expect(nativeDialogs).toEqual([]);
});

test("feed cover banners display, link, and hide broken images cleanly across themes", async ({
  page,
}, testInfo) => {
  if (testInfo.project.name === "mobile")
    await page.setViewportSize({ width: 360, height: 800 });
  const state = await backend(page);
  state.archiveItems = [
    {
      id: "20000000-0000-4000-8000-000000000001",
      content_id: "feed-with-cover",
      sync_service_id: "feed",
      sync_service_type: SyncServiceType.FEED,
      collectionLabels: [],
      title: "带封面文章",
      content: "这是一篇带封面的文章摘要。",
      url: "https://example.com/posts/with-cover",
      attachments: [{ filename: "cover.png", url: COVER_URL }],
      created_at: "2026-11-23T00:00:00Z",
      updated_at: "2026-11-23T00:00:00Z",
      is_secret: false,
    },
    {
      id: "20000000-0000-4000-8000-000000000002",
      content_id: "feed-without-cover",
      sync_service_id: "feed",
      sync_service_type: SyncServiceType.FEED,
      collectionLabels: [],
      title: "无封面文章",
      content: "这是一篇没有封面的文章摘要。",
      url: "https://example.com/posts/without-cover",
      attachments: null,
      created_at: "2026-11-22T00:00:00Z",
      updated_at: "2026-11-22T00:00:00Z",
      is_secret: false,
    },
    {
      id: "20000000-0000-4000-8000-000000000003",
      content_id: "feed-broken-cover",
      sync_service_id: "feed",
      sync_service_type: SyncServiceType.FEED,
      collectionLabels: [],
      title: "封面失效文章",
      content: "封面加载失败时应隐藏封面并保留正文。",
      url: "https://example.com/posts/broken-cover",
      attachments: [
        {
          filename: "cover.png",
          url: "https://example.com/missing-feed-cover.png",
        },
      ],
      created_at: "2026-11-21T00:00:00Z",
      updated_at: "2026-11-21T00:00:00Z",
      is_secret: false,
    },
  ];
  await page.route("**/missing-feed-cover.png", (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.goto("/");

  await expect(page.getByRole("article")).toHaveCount(3);

  const withCoverCard = page.getByRole("article").filter({
    has: page.getByRole("heading", { name: /带封面文章/ }),
  });
  const coverLink = withCoverCard.getByRole("link", {
    name: "带封面文章 封面",
    exact: true,
  });
  const coverImg = withCoverCard.getByRole("img", {
    name: "带封面文章 封面",
    exact: true,
  });
  const titleLink = withCoverCard.getByRole("heading").getByRole("link");

  await expect(coverLink).toHaveAttribute(
    "href",
    "https://example.com/posts/with-cover",
  );
  await expect(coverImg).toBeVisible();
  await expect
    .poll(() => coverImg.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(640);
  const coverBox = await coverImg.boundingBox();
  const titleBox = await titleLink.boundingBox();
  if (!coverBox || !titleBox)
    throw new Error("Missing feed cover or title box");
  expect(coverBox.width / coverBox.height).toBeCloseTo(16 / 9, 1);
  expect(coverBox.y + coverBox.height).toBeLessThanOrEqual(titleBox.y);

  const withoutCoverCard = page.getByRole("article").filter({
    has: page.getByRole("heading", { name: /无封面文章/ }),
  });
  await expect(withoutCoverCard.locator("img")).toHaveCount(0);

  const brokenCoverCard = page.getByRole("article").filter({
    has: page.getByRole("heading", { name: /封面失效文章/ }),
  });
  await brokenCoverCard.scrollIntoViewIfNeeded();
  await expect(brokenCoverCard.locator("img")).toHaveCount(0);
  await expect(
    brokenCoverCard.getByText("封面加载失败时应隐藏封面并保留正文。"),
  ).toBeVisible();

  for (const theme of ["dark", "paper"]) {
    await showToolbarControls(page);
    if ((await page.locator("html").getAttribute("data-theme")) !== theme)
      await page.getByRole("button", { name: "纸张浅色主题" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const menu = page.getByRole("button", { name: "时间线菜单" });
    if (
      (await menu.isVisible()) &&
      (await menu.getAttribute("aria-expanded")) === "true"
    )
      await menu.click();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  }
});

test("markdown images reserve height-only placeholders, preserve aspect ratio, and crop long images", async ({
  page,
}, testInfo) => {
  const state = await backend(page);
  state.loggedIn = false;

  const svg = (width: number, height: number, color = "teal") =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${color}"/></svg>`;

  const defer = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  const heightOnlyGate = defer();
  const heightOnlyTallGate = defer();
  const heightOnlyBrokenGate = defer();

  await page.route("https://example.com/e2e-img/**", async (route) => {
    const file = new URL(route.request().url()).pathname.split("/").pop();
    const fulfillSvg = (width: number, height: number, color?: string) =>
      route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: svg(width, height, color),
      });

    switch (file) {
      case "height-only.svg":
        await heightOnlyGate.promise;
        return fulfillSvg(640, 360);
      case "height-only-tall.svg":
        await heightOnlyTallGate.promise;
        return fulfillSvg(640, 360, "royalblue");
      case "height-only-broken.svg":
        await heightOnlyBrokenGate.promise;
        return route.fulfill({ status: 404 });
      case "long.svg":
        return fulfillSvg(600, 3000, "purple");
      case "square-1200.svg":
        return fulfillSvg(1200, 1200, "seagreen");
      case "square-500.svg":
        return fulfillSvg(500, 500, "goldenrod");
      case "small-120x80.svg":
        return fulfillSvg(120, 80, "coral");
      case "badge.svg":
        return fulfillSvg(160, 40, "slateblue");
      default:
        return route.fulfill({ status: 404 });
    }
  });

  const commentItem = (
    id: string,
    created_at: string,
    content: string,
  ): TimelineItemClient => ({
    id,
    content_id: id,
    sync_service_id: "github",
    sync_service_type: SyncServiceType.GITHUB_ISSUE_COMMENT,
    collectionLabels: [],
    content,
    created_at,
    updated_at: created_at,
  });

  state.archiveItems = [
    commentItem(
      "img-height-ok",
      "2026-12-06T12:00:00Z",
      '<img src="https://example.com/e2e-img/height-only.svg" alt="仅高占位" height="320">',
    ),
    commentItem(
      "img-height-cap",
      "2026-12-05T12:00:00Z",
      '<img src="https://example.com/e2e-img/height-only-tall.svg" alt="仅高超限占位" height="2000">',
    ),
    commentItem(
      "img-height-fail",
      "2026-12-04T12:00:00Z",
      '<img src="https://example.com/e2e-img/height-only-broken.svg" alt="仅高失败占位" height="320">',
    ),
    commentItem(
      "img-long",
      "2026-12-03T12:00:00Z",
      '<img src="https://example.com/e2e-img/long.svg" alt="超长截图">',
    ),
    commentItem(
      "img-square-1200",
      "2026-12-02T12:00:00Z",
      '<img src="https://example.com/e2e-img/square-1200.svg" alt="大方图" width="1200" height="1200">',
    ),
    commentItem(
      "img-boundaries",
      "2026-12-01T12:00:00Z",
      [
        '<img src="https://example.com/e2e-img/square-500.svg" alt="显式缩高方图" height="120">',
        '<img src="https://example.com/e2e-img/small-120x80.svg" alt="小尺寸图标">',
        "[![外链徽章](https://example.com/e2e-img/badge.svg)](https://example.com/badge)",
      ].join("\n\n"),
    ),
  ];

  await page.goto("/");

  const getSvh60 = () =>
    page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.cssText = "position:fixed;height:60svh;visibility:hidden";
      document.body.appendChild(probe);
      const height = probe.getBoundingClientRect().height;
      probe.remove();
      return height;
    });

  const getSlotWidth = (link: Locator) =>
    link.evaluate(
      (element) => element.parentElement!.getBoundingClientRect().width,
    );

  // 1. 仅含 height 属性：加载前宽度占满、高度等于 min(height, 60svh)，且未读到尺寸前隐藏图片像素
  const heightOkLink = page.getByRole("link", { name: "仅高占位" });
  const heightOkImg = heightOkLink.getByRole("img", { name: "仅高占位" });
  await heightOkLink.scrollIntoViewIfNeeded();
  await expect(heightOkImg).toHaveCSS("opacity", "0");
  const heightOkBoxBefore = await heightOkLink.boundingBox();
  expect(heightOkBoxBefore?.width).toBeCloseTo(
    await getSlotWidth(heightOkLink),
    0,
  );
  expect(heightOkBoxBefore?.height).toBeCloseTo(320, 0);

  const heightTallLink = page.getByRole("link", { name: "仅高超限占位" });
  const heightTallImg = heightTallLink.getByRole("img", {
    name: "仅高超限占位",
  });
  await heightTallLink.scrollIntoViewIfNeeded();
  const svh60 = await getSvh60();
  const heightTallBoxBefore = await heightTallLink.boundingBox();
  expect(heightTallBoxBefore?.width).toBeCloseTo(
    await getSlotWidth(heightTallLink),
    0,
  );
  expect(heightTallBoxBefore?.height).toBeCloseTo(svh60, 0);

  const heightBrokenLink = page.getByRole("link", { name: "仅高失败占位" });
  await heightBrokenLink.scrollIntoViewIfNeeded();
  const heightBrokenBoxBefore = await heightBrokenLink.boundingBox();
  expect(heightBrokenBoxBefore?.height).toBeCloseTo(320, 0);

  // 加载完成后：保留 height 上限且恢复原图 16:9 比例
  heightOnlyGate.resolve();
  heightOnlyTallGate.resolve();
  await expect
    .poll(() =>
      heightOkImg.evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBe(640);
  await expect
    .poll(() =>
      heightTallImg.evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBe(640);

  const heightOkBoxAfter = (await heightOkImg.boundingBox())!;
  await expect(heightOkImg).toHaveCSS("opacity", "1");
  expect(heightOkBoxAfter.height).toBeLessThanOrEqual(320.5);
  expect(heightOkBoxAfter.width / heightOkBoxAfter.height).toBeCloseTo(
    640 / 360,
    1,
  );
  await expect(heightOkLink.locator('[title="长图"]')).toHaveCount(0);

  const heightTallBoxAfter = (await heightTallImg.boundingBox())!;
  expect(heightTallBoxAfter.width / heightTallBoxAfter.height).toBeCloseTo(
    640 / 360,
    1,
  );

  // 加载失败后：释放预占位高度
  heightOnlyBrokenGate.resolve();
  await expect
    .poll(async () => (await heightBrokenLink.boundingBox())?.height ?? 999)
    .toBeLessThan(100);

  // 2. 长图裁剪、顶部对齐、纯图标徽章与灯箱交互
  const longLink = page.getByRole("link", { name: "超长截图" });
  const longImg = longLink.getByRole("img", { name: "超长截图" });
  await longLink.scrollIntoViewIfNeeded();
  await expect
    .poll(() => longImg.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(600);

  const longSlotWidth = await getSlotWidth(longLink);
  const expectedLongWidth = Math.min(240, longSlotWidth * 0.6, 600);
  const longBox = (await longLink.boundingBox())!;
  expect(longBox.width).toBeCloseTo(expectedLongWidth, 0);
  expect(longBox.height).toBeCloseTo(await getSvh60(), 0);
  await expect(longImg).toHaveCSS("object-fit", "cover");
  await expect(longImg).toHaveCSS("object-position", "50% 0%");

  const longBadge = longLink.locator('[title="长图"]');
  await expect(longBadge).toBeVisible();
  await expect(longBadge).toHaveAttribute("aria-hidden", "true");
  await expect(longBadge.locator("svg")).toHaveCount(1);
  await longBadge.click();
  const lightbox = page.locator(".fancybox__container");
  await expect(lightbox).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();

  // 3. 大方图、显式缩高方图、小图保护与嵌套链接
  const square1200Img = page.getByRole("img", { name: "大方图" });
  await square1200Img.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      square1200Img.evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBe(1200);
  const square1200Box = (await square1200Img.boundingBox())!;
  expect(square1200Box.width).toBeCloseTo(square1200Box.height, 0);
  expect(square1200Box.height).toBeLessThanOrEqual((await getSvh60()) + 1);

  const square500Link = page.getByRole("link", { name: "显式缩高方图" });
  const square500Img = square500Link.getByRole("img", { name: "显式缩高方图" });
  await square500Img.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      square500Img.evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBe(500);
  const square500Box = (await square500Img.boundingBox())!;
  expect(square500Box.width).toBeCloseTo(120, 0);
  expect(square500Box.height).toBeCloseTo(120, 0);
  await expect(square500Link.locator('[title="长图"]')).toHaveCount(0);

  const smallImg = page.getByRole("img", { name: "小尺寸图标" });
  await smallImg.scrollIntoViewIfNeeded();
  await expect
    .poll(() => smallImg.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(120);
  const smallBox = (await smallImg.boundingBox())!;
  expect(smallBox.width).toBeCloseTo(120, 0);
  expect(smallBox.height).toBeCloseTo(80, 0);

  const outerLink = page.getByRole("link", { name: "外链徽章" });
  await outerLink.scrollIntoViewIfNeeded();
  await expect(outerLink).toHaveAttribute("href", "https://example.com/badge");
  await expect(outerLink).not.toHaveAttribute("data-fancybox", /.+/);
  await expect(outerLink.locator("a")).toHaveCount(0);

  // 4. 窗口缩放重算
  await page.setViewportSize(
    testInfo.project.name === "mobile"
      ? { width: 320, height: 568 }
      : { width: 960, height: 600 },
  );
  await longLink.scrollIntoViewIfNeeded();
  const resizedSvh60 = await getSvh60();
  const resizedSlotWidth = await getSlotWidth(longLink);
  await expect
    .poll(async () => (await longLink.boundingBox())?.height ?? 0)
    .toBeCloseTo(resizedSvh60, 0);
  const resizedLongBox = (await longLink.boundingBox())!;
  expect(resizedLongBox.width).toBeCloseTo(
    Math.min(240, resizedSlotWidth * 0.6, 600),
    0,
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

function createPngParts(width: number, height: number) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) {
      c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 0; // grayscale

  const raw = Buffer.alloc((width + 1) * height);
  const idatChunk = chunk("IDAT", deflateSync(raw));
  const splitPoint = Math.max(12, Math.floor(idatChunk.length / 2));

  return {
    head: Buffer.concat([
      signature,
      chunk("IHDR", ihdrData),
      idatChunk.subarray(0, splitPoint),
    ]),
    tail: Buffer.concat([
      idatChunk.subarray(splitPoint),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  };
}

test("markdown images size immediately from streaming header bytes without layout shift on load", async ({
  page,
}) => {
  const { head, tail } = createPngParts(600, 3000);
  const openResponses = new Set<http.ServerResponse>();
  let releaseStream!: () => void;
  const streamGate = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });

  const server = http.createServer((req, res) => {
    if (!req.url?.startsWith("/stream-long.png")) {
      res.writeHead(404).end();
      return;
    }
    openResponses.add(res);
    res.on("close", () => openResponses.delete(res));
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
    });
    res.write(head);
    void streamGate.then(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.end(tail);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind temporary PNG server");
  }
  const streamUrl = `http://127.0.0.1:${address.port}/stream-long.png`;

  try {
    const state = await backend(page);
    state.loggedIn = false;
    state.archiveItems = [
      {
        id: "img-stream-long",
        content_id: "img-stream-long",
        sync_service_id: "github",
        sync_service_type: SyncServiceType.GITHUB_ISSUE_COMMENT,
        collectionLabels: [],
        content: `<img height="3000" src="${streamUrl}" alt="流式长图">`,
        created_at: "2026-12-06T12:00:00Z",
        updated_at: "2026-12-06T12:00:00Z",
      },
    ];

    await page.goto("/");

    const streamLink = page.getByRole("link", { name: "流式长图" });
    const streamImg = streamLink.getByRole("img", { name: "流式长图" });
    await streamLink.scrollIntoViewIfNeeded();

    // 收到首包 PNG 头部后，在整图下载完成前（complete === false）即锁定最终裁剪尺寸并显现
    await expect
      .poll(() =>
        streamImg.evaluate((img: HTMLImageElement) => ({
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          complete: img.complete,
          opacity: getComputedStyle(img).opacity,
        })),
      )
      .toEqual({
        naturalWidth: 600,
        naturalHeight: 3000,
        complete: false,
        opacity: "1",
      });

    const svh60 = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.cssText = "position:fixed;height:60svh;visibility:hidden";
      document.body.appendChild(probe);
      const height = probe.getBoundingClientRect().height;
      probe.remove();
      return height;
    });
    const slotWidth = await streamLink.evaluate(
      (el) => el.parentElement!.getBoundingClientRect().width,
    );
    const boxDuringStream = (await streamLink.boundingBox())!;
    expect(boxDuringStream.width).toBeCloseTo(
      Math.min(240, slotWidth * 0.6, 600),
      0,
    );
    expect(boxDuringStream.height).toBeCloseTo(svh60, 0);
    await expect(streamLink.locator('[title="长图"]')).toBeVisible();

    // 发送剩余图像数据直到 complete === true，外框尺寸保持零形变
    releaseStream();
    await expect
      .poll(() => streamImg.evaluate((img: HTMLImageElement) => img.complete))
      .toBe(true);

    const boxAfterLoad = (await streamLink.boundingBox())!;
    expect(boxAfterLoad.width).toBeCloseTo(boxDuringStream.width, 0);
    expect(boxAfterLoad.height).toBeCloseTo(boxDuringStream.height, 0);
  } finally {
    releaseStream();
    for (const res of openResponses) {
      res.destroy();
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
