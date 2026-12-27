import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { assertFitsViewport } from "./viewport.mjs";

async function assertDialogDescription(dialog, guidance) {
  const page = dialog.page();
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const title = await dialog.getByRole("heading").innerText();
    const accessible = nodes.find(node => node.role?.value === "dialog" && node.name?.value === title.replace(/\s+/g, " ").trim());
    if (!guidance.test(accessible?.description?.value ?? ""))
      throw new Error(`Missing accessible guidance for ${title}`);
  } finally {
    await session.detach();
  }
}

async function withMobileDark(page, check) {
  const viewport = page.viewportSize();
  const previous = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  const toggle = theme => page.getByRole("button", { name: `Switch to ${theme} theme` });
  try {
    if (previous !== "dark") await toggle("dark").press("Enter");
    await page.setViewportSize({ width: 360, height: 740 });
    await check();
  } finally {
    await page.setViewportSize(viewport);
    if (previous !== "dark") await toggle(previous).press("Enter");
  }
}

const root = new URL("../../", import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), "deploy-manager-project-browser-"));
const executable = join(dir, "deploy-manager");
const appListen = "127.0.0.1:18440";
const fixtureListen = "127.0.0.1:18441";
const fixtureOrigin = `https://${fixtureListen}`;
const fixtureURL = `${fixtureOrigin}/repo.git`;
const password = "Project browser test password 2026!";
const focusedOutcomesComplete = Symbol("focused deployment outcomes complete");
let app;
let fixture;
let sshFixture;
let browser;
let appOutput = "";
let releasePauseFailure;
let currentStep = "initialization";
const suiteStartedAt = Date.now();
function milestone(label) {
  currentStep = label;
  console.log(`[projects-browser +${Date.now() - suiteStartedAt}ms] ${label}`);
}
function trace(label) {
  console.log(`[projects-browser +${Date.now() - suiteStartedAt}ms] ${label}`);
}

function outcome(code, message, data = null) {
  return { code, message, data };
}

async function withDeadline(promise, label, milliseconds = 10000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), milliseconds); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function httpsRequestStatus(host, port, path, method = "GET", body = "", headers = {}) {
  return new Promise((resolveStatus, reject) => {
    const request = httpsRequest({ hostname: host, port, path, method, rejectUnauthorized: false, headers }, response => {
      response.resume();
      response.on("end", () => resolveStatus(response.statusCode));
    });
    request.on("error", reject);
    request.setTimeout(5000, () => request.destroy(new Error("HTTPS fixture request timed out")));
    request.end(body);
  });
}

async function waitFor(check, label) {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    try {
      if (await check()) return;
    } catch {}
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
  throw new Error(`${label} did not become ready${appOutput ? `: ${appOutput}` : ""}`);
}

async function confirmPublication(page, path, explanation, action = "Deploy") {
  const trigger = page.getByRole("button", { name: action, exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const review = await dialog.innerText();
  if (!review.includes(path) || !explanation.test(review)) throw new Error(`Incomplete ${action} review: ${review}`);
  await dialog.getByRole("button", { name: action, exact: true }).click();
}

async function waitForNoopHistory(page, deploymentID, card) {
  await waitFor(async () => {
    const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, deploymentID);
    return jobs[0]?.status === "noop";
  }, "latest no-op deployment job");
  await card.getByRole("region", { name: "Job history for Production site" }).locator("ul > li").first().getByText("No changes", { exact: true }).waitFor();
}

const sectionLink = (page, name) => page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name, exact: true });
const currentSection = (page, name) => sectionLink(page, name).and(page.locator('[aria-current="page"]')).waitFor();

async function projectSection(page, name) {
  await sectionLink(page, name).press("Enter");
  await currentSection(page, name);
}

async function assertProjectSections(page) {
  const panels = {
    History: page.getByText("No deployment activity yet.", { exact: true }),
    Webhooks: page.getByRole("region", { name: "GitHub webhook" }),
    Settings: page.getByRole("heading", { name: "Git LFS destinations" }),
    Overview: page.getByRole("heading", { name: "Branches and tags" })
  };
  const viewport = page.viewportSize();
  for (const theme of ["dark", "light"]) {
    await page.getByRole("button", { name: `Switch to ${theme} theme` }).press("Enter");
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: 800 });
      await sectionLink(page, "Overview").press("Tab");
      if (!await sectionLink(page, "History").evaluate(node => node.matches(":focus-visible") && getComputedStyle(node).outlineStyle !== "none")) {
        throw new Error("Tab did not visibly focus History");
      }
      for (const [name, panel] of Object.entries(panels)) {
        await projectSection(page, name);
        await panel.waitFor();
        const active = sectionLink(page, name);
        const distinct = await active.evaluate(link => {
          const style = node => {
            const css = getComputedStyle(node);
            return [css.color, css.backgroundColor, css.borderBottomColor, css.fontWeight, css.boxShadow].join("/");
          };
          const rect = link.getBoundingClientRect();
          const links = [...link.closest("nav").querySelectorAll("a")];
          return rect.left >= 0 && rect.right <= innerWidth &&
            links.every(other => other === link || (!other.hasAttribute("aria-current") && style(other) !== style(link)));
        });
        if (!distinct) throw new Error(`${name} not visibly selected at ${width}px in ${theme} theme`);
        await page.getByRole("heading", { name: "Fixture site", exact: true }).waitFor();
        for (const other of Object.values(panels)) {
          if (other !== panel && await other.isVisible()) throw new Error(`Another section is visible in ${name}`);
        }
        await assertFitsViewport(page, `${theme} project ${name}`);
      }
    }
    await page.setViewportSize(viewport);
  }
}

async function openProjectSettings(page, id, name) {
  await page.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: "Projects", exact: true }).click();
  await page.getByRole("link", { name, exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${id}`);
  await projectSection(page, "Settings");
}

async function assertDashboardAlignment(context) {
  milestone("dashboard alignment on direct loads and keyboard navigation");
  const page = await context.newPage();
  const main = page.getByRole("main");
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const brand = page.getByRole("link", { name: "Deploy Manager", exact: true });
  const baselines = new Map();
  async function visit(name, leading) {
    const heading = main.getByRole("heading", { level: 1, name, exact: true });
    // Resize in place rather than opening a new live subscription for every combination.
    for (const load of ["navigation", "reload"]) {
      if (load === "reload") await page.reload();
      await heading.waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (load === "reload" && await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme) !== "light")
        throw new Error(`${name} lost the light theme on reload`);
      for (const width of [1280, 360]) {
        await page.setViewportSize({ width, height: 800 });
        const theme = load === "navigation" ? "light" : "dark";
        const toggle = page.getByRole("button", { name: `Switch to ${theme} theme` });
        if (await toggle.isVisible()) await toggle.press("Enter");
        await assertFitsViewport(page, name, heading);
        const shell = await brand.boundingBox();
        const content = await main.boundingBox();
        const start = await (leading ?? heading).boundingBox();
        const inset = start.y - shell.y - shell.height;
        const baseline = baselines.get(width);
        if (Math.abs(content.x - shell.x) > 1 || Math.abs(start.x - shell.x) > 1 ||
            inset < 0 || content.x < 0 || content.x + content.width > width + 1 ||
            (baseline && (Math.abs(content.width - baseline.width) > 1 || Math.abs(inset - baseline.inset) > 3)) ||
            await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme) !== theme) {
          throw new Error(`${name} (${width}, ${theme}): ${JSON.stringify({ shell, content, start, baseline })}`);
        }
        if (!baseline) baselines.set(width, { inset, width: content.width });
      }
    }
  }
  await page.goto(`https://${appListen}/dashboard/unknown/path`);
  await visit("Page not found");
  await page.getByRole("button", { name: "Account", exact: true }).press("Tab");
  const back = main.getByRole("link", { name: "Back to projects" });
  if (!await back.evaluate(node => node === document.activeElement)) throw new Error("Cannot tab to projects");
  await page.keyboard.press("Enter");
  await visit("Projects");
  await main.getByRole("link", { name: "Fixture site", exact: true }).press("Enter");
  await visit("Fixture site", main.getByRole("navigation", { name: "Breadcrumb" }));
  await main.getByRole("link", { name: "Production site", exact: true }).press("Enter");
  await visit("Production site", main.getByRole("link", { name: "Fixture site", exact: true }));
  for (const label of ["Activity", "Repository keys", "SSH hosts", "Storage"]) {
    await menu.press("Enter");
    await page.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: label }).press("Enter");
    await visit(label === "SSH hosts" ? "SSH host keys" : label);
  }
  await brand.press("Enter");
  await visit("Dashboard");
  await page.getByRole("button", { name: "Switch to light theme" }).press("Enter");
  await page.close();
}

async function assertActivity(page, projectId, deploymentId, job) {
  milestone("cross-project activity and on-demand job log");
  const feed = "**/api/activity?*";
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route(feed, async route => {
    await pending;
    await route.fulfill({ status: 500, body: "PRIVATE_BACKEND_ERROR" });
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const list = page.getByRole("list", { name: "Activity" });
  const site = list.getByRole("link", { name: "SSH published site" });
  const other = list.getByRole("link", { name: "Production site" }).first();
  await page.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: "Activity" }).press("Enter");
  await page.getByText("Loading activity…").waitFor();
  release();
  await button("Retry").waitFor();
  if ((await page.getByRole("main").innerText()).includes("PRIVATE_BACKEND_ERROR")) throw new Error("activity disclosed server error");
  await page.unroute(feed);
  await button("Retry").click();
  await site.waitFor();
  await other.waitFor();
  const project = page.getByRole("combobox", { name: "Project", exact: true });
  const result = page.getByRole("combobox", { name: "Result", exact: true });
  await project.selectOption(projectId);
  await other.waitFor({ state: "hidden" });
  await result.selectOption("failed");
  await page.getByText("No matching jobs.").waitFor();
  await button("Reset filters").press("Enter");
  await other.waitFor();
  await project.selectOption(projectId);
  await result.selectOption("succeeded");
  await site.waitFor();
  await other.waitFor({ state: "hidden" });
  const logRequest = page.waitForResponse(response => response.url().endsWith(`/api/activity/${job.id}`));
  await button("View log").press("Enter");
  if (!(await logRequest).ok()) throw new Error("could not inspect selected job");
  await list.locator("pre").waitFor();
  if (!job.log || await list.locator("pre").textContent() !== job.log) throw new Error("selected job log mismatch");
  for (const [width, theme] of [[1280, "dark"], [360, "light"]]) {
    await button(`Switch to ${theme} theme`).click();
    await page.setViewportSize({ width, height: 900 });
    await assertFitsViewport(page, "Activity");
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  // Simulate a burst of newer jobs on the next real live invalidation.
  const cursor = "1:" + "a".repeat(32);
  const detail = `**/api/activity/${job.id}`;
  let releaseDetail;
  const held = new Promise(resolve => { releaseDetail = resolve; });
  let detailReads = 0;
  await page.route(detail, async route => {
    detailReads++;
    await held;
    await route.continue();
  });
  let attempts = 0;
  await page.route(feed, async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("project") !== projectId || params.get("result") !== "succeeded")
      throw new Error("Activity refresh requested unfiltered jobs");
    const after = params.get("cursor");
    if (after && after !== cursor) throw new Error("Unexpected activity cursor");
    if (after && !attempts++) return route.fulfill({ status: 500 });
    const response = await route.fetch({ url: route.request().url().split("&cursor=")[0] });
    const body = await response.json();
    if (!after) {
      body.data.jobs = Array.from({ length: 25 }, (_, i) => ({
        ...body.data.jobs[0], id: String(i).padStart(32, "0"), deploymentName: `Newer site ${i}`
      }));
      body.data.nextCursor = cursor;
    }
    await route.fulfill({ response, json: body });
  });
  const accepted = await page.evaluate(async id => (await fetch(`/api/deployments/${id}/deploy`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
  })).status, deploymentId);
  if (accepted !== 202) throw new Error(`activity deployment rejected (${accepted})`);
  await button("Load more").waitFor();
  if (await project.inputValue() !== projectId || await result.inputValue() !== "succeeded")
    throw new Error("Live refresh lost activity filters");
  if (await list.getByRole("listitem").count() !== 25 || await site.count())
    throw new Error("Selected log was presented as a matching first-page job");
  await page.getByRole("main").locator("pre").waitFor();
  if (await page.getByRole("main").locator("pre").textContent() !== job.log) throw new Error("Live refresh lost the selected log");
  await waitFor(() => detailReads > 0, "displaced log refresh");
  await button("Load more").click();
  await button("Retry").click();
  await site.waitFor();
  await list.locator("pre").waitFor();
  if (detailReads !== 1) throw new Error("Activity restarted a pending log request");
  const updated = page.waitForResponse(response => response.url().endsWith(`/api/activity/${job.id}`));
  releaseDetail();
  if (!(await updated).ok()) throw new Error("Pending log refresh did not finish");
  await page.unroute(detail);
  await button("Hide log").press("Enter");
  // A live invalidation can re-read both pages after Retry succeeds.
  const destinations = await list.getByRole("link", { name: /^(Newer site \d+|SSH published site)$/ }).allTextContents();
  if (attempts < 2 || new Set(destinations).size !== 26 || await list.getByRole("listitem").count() !== 26)
    throw new Error(`Retry did not restore both activity pages (${attempts} cursor reads, ${destinations.length} destinations)`);
  await page.unroute(feed);
  await result.selectOption("noop");
  await site.waitFor();
  await list.getByText("No changes", { exact: true }).waitFor();
  await site.press("Enter");
  await page.waitForURL(`**/dashboard/projects/${projectId}/deployments/${deploymentId}`);
}

async function reviewChange(opener, expected, prepare) {
  const page = opener.page();
  const dialog = page.getByRole("dialog");
  const viewport = page.viewportSize();
  const original = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  for (const theme of ["light", "dark"]) {
    const toggle = page.getByRole("button", { name: `Switch to ${theme} theme` });
    if (await toggle.isVisible()) await toggle.press("Enter");
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 740 });
      await prepare?.();
      await opener.press("Enter");
      await dialog.waitFor({ timeout: 3000 });
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      if (!await cancel.evaluate(node => node === document.activeElement)) throw new Error("Cancel did not receive initial focus");
      await assertModalDialog(dialog);
      const text = await dialog.innerText();
      const missing = expected.filter(part => !text.includes(part));
      if (missing.length) throw new Error(`Confirmation at ${width}, ${theme} missing ${JSON.stringify(missing)}`);
      if (await dialog.evaluate((node, theme) => node.scrollWidth > node.clientWidth || getComputedStyle(node).colorScheme !== theme, theme)) throw new Error(`Confirmation layout or theme at ${width}, ${theme}`);
      if (width === 360) await page.keyboard.press("Escape");
      else await cancel.click();
      await dialog.waitFor({ state: "hidden" });
      if (!await opener.evaluate(node => node === document.activeElement)) throw new Error("Confirmation did not restore focus");
    }
  }
  await page.setViewportSize(viewport);
  if (original === "light") await page.getByRole("button", { name: "Switch to light theme" }).press("Enter");
}

async function confirmChange(opener, name) {
  await opener.press("Enter");
  await opener.page().getByRole("dialog").getByRole("button", { name, exact: true }).press("Enter");
}

async function interruptChange(opener, name, path, message) {
  const page = opener.page();
  const interrupt = route => route.request().method() === "POST" ? route.abort() : route.continue();
  await page.route(`**${path}`, interrupt);
  try {
    await confirmChange(opener, name);
    await page.getByRole("alert").filter({ hasText: message }).waitFor();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  } finally {
    await page.unroute(`**${path}`, interrupt);
  }
}

async function assertModalDialog(dialog) {
  // Inspect rendering and browser behavior, rather than trusting aria-modal alone.
  const state = await dialog.evaluate(node => {
    const rect = node.getBoundingClientRect();
    let overlay = node;
    while (overlay && getComputedStyle(overlay).position !== "fixed") overlay = overlay.parentElement;
    return {
      nativeModal: node.matches(":modal"),
      fixedOverlay: Boolean(overlay),
      insideViewport: rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth,
      focusInside: node.contains(document.activeElement)
    };
  });
  if ((!state.nativeModal && !state.fixedOverlay) || !state.insideViewport || !state.focusInside) {
    throw new Error(`dialog renders as page content instead of a modal: ${JSON.stringify(state)}`);
  }
  const focusableCount = await dialog.locator("button:enabled, input:enabled, select:enabled, textarea:enabled, a[href]").count();
  // Chromium can report BODY while Tab visits browser chrome. That is not
  // background page focus; the native modal still makes the page inert.
  const focusStaysModal = () => dialog.evaluate(node => node.contains(document.activeElement) || (node.matches(":modal") && document.activeElement === document.body));
  for (let index = 0; index <= focusableCount; index++) {
    await dialog.page().keyboard.press("Tab");
    if (!(await focusStaysModal())) throw new Error("Tab moved focus behind the modal");
  }
  await dialog.page().keyboard.press("Shift+Tab");
  if (!(await focusStaysModal())) throw new Error("Shift+Tab moved focus behind the modal");
  const backgroundBlocked = await dialog.evaluate(node => {
    node.querySelector("button:enabled")?.focus();
    document.querySelector('nav[aria-label="Dashboard"] a')?.focus();
    return node.contains(document.activeElement);
  });
  if (!backgroundBlocked) throw new Error("background navigation remained focusable while the modal was open");
}

async function assertProjectLayout(page) {
  await projectSection(page, "Settings");
  // The original two-column layout placed storage and LFS outside the selected project's column.
  // Check the actual rendered rectangles, not just CSS class names or a screenshot snapshot.
  for (const width of [1440, 1049, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await page.evaluate(() => {
      const detail = document.querySelector("main")?.getBoundingClientRect();
      const storage = document.getElementById("storage-heading")?.closest("section")?.getBoundingClientRect();
      const actions = [...document.querySelectorAll("button")].find(node => node.textContent.trim() === "Delete project")?.getBoundingClientRect();
      const lfs = [...document.querySelectorAll("h2")].find(node => node.textContent.trim() === "Git LFS destinations")?.closest("section")?.getBoundingClientRect();
      return { detail: detail && { left: detail.left, right: detail.right }, storage: storage && { left: storage.left, right: storage.right }, actions: actions && { left: actions.left, right: actions.right }, lfs: lfs && { left: lfs.left, right: lfs.right }, hasProjectList: [...document.querySelectorAll("h2")].some(node => node.textContent === "Your projects"), scrollWidth: document.documentElement.scrollWidth, width: window.innerWidth };
    });
    if (!bounds.detail || !bounds.storage || !bounds.actions || !bounds.lfs) throw new Error(`missing project detail section at ${width}px: ${JSON.stringify(bounds)}`);
    if (bounds.hasProjectList || [bounds.storage, bounds.actions, bounds.lfs].some(rect => rect.left < bounds.detail.left - 2 || rect.right > bounds.detail.right + 2) || bounds.scrollWidth > bounds.width) throw new Error(`project detail escaped its dedicated page at ${width}px: ${JSON.stringify(bounds)}`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await projectSection(page, "Overview");
}

async function clearFromStorage(page, id, siblingId) {
  milestone("measure and clear one project's caches");
  const measurements = () => page.evaluate(async () => (await (await fetch("/api/projects")).json()).data);
  const before = await measurements();
  const sibling = before.find(project => project.id === siblingId);
  if (!sibling?.gitCacheBytes) throw new Error("missing populated sibling cache");
  const size = bytes => {
    if (bytes < 1024) return `${bytes} B`;
    const mb = bytes >= 1048576;
    return `${(bytes / (mb ? 1048576 : 1024)).toLocaleString("en-US", { maximumFractionDigits: 1 })} ${mb ? "MB" : "KB"}`;
  };
  const row = projectId => page.getByRole("listitem").filter({ has: page.locator(`a[href="/dashboard/projects/${projectId}"]`) });
  async function verify(projects) {
    let git = 0, lfs = 0;
    for (const project of projects) {
      git += project.gitCacheBytes;
      lfs += project.lfsCacheBytes;
      await row(project.id).getByText(`Git ${size(project.gitCacheBytes)} · LFS ${size(project.lfsCacheBytes)}`, { exact: true }).waitFor();
    }
    await page.getByRole("heading", { name: `${size(git + lfs)} in caches`, exact: true }).waitFor();
    await page.getByText(`Git · ${size(git)}`, { exact: true }).waitFor();
    await page.getByText(`Git LFS · ${size(lfs)}`, { exact: true }).waitFor();
  }
  await page.getByRole("link", { name: "View storage" }).press("Enter");
  await verify(before);
  const trigger = row(id).getByRole("button", { name: "Clear cache…" });
  const dialog = page.getByRole("dialog", { name: /Fixture site/ });
  await page.getByRole("button", { name: "Switch to dark theme" }).press("Enter");
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 740 });
  await trigger.press("Enter");
  await dialog.getByText(/Unreachable commits and LFS payloads/).waitFor();
  await assertFitsViewport(page, "Storage", page.getByRole("dialog"));
  await dialog.getByRole("button", { name: "Cancel" }).press("Enter");
  await dialog.waitFor({ state: "hidden" });
  if (!await trigger.evaluate(node => node === document.activeElement)) throw new Error("storage cancellation lost focus");
  if ((await measurements()).find(p => p.id === id).gitCacheBytes !== before.find(p => p.id === id).gitCacheBytes) throw new Error("cancel cleared cache");
  await page.setViewportSize(viewport);
  await page.getByRole("button", { name: "Switch to light theme" }).press("Enter");
  const endpoint = `**/api/projects/${id}/cache/recreate`;
  for (const [code, message] of [["project.cache_recovery_required", /recovery is required/], ["service.unavailable", /Try again shortly/]]) {
    await page.route(endpoint, route => route.fulfill({ status: 503, json: outcome(code, "Cache unavailable.", null) }), { times: 1 });
    await trigger.click();
    await dialog.getByRole("button", { name: "Clear cache", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: message }).waitFor();
    if (code === "project.cache_recovery_required") {
      if (await trigger.isEnabled()) throw new Error("clear available during recovery");
      await page.reload({ waitUntil: "domcontentloaded" });
    }
  }
  await trigger.click();
  const response = page.waitForResponse(endpoint);
  await dialog.getByRole("button", { name: "Clear cache", exact: true }).click();
  const result = await response;
  const cleared = await result.json();
  if (result.status() !== 200 || cleared.code !== "project.cache_cleared" || cleared.data !== null) throw new Error("unexpected clear outcome");
  const after = await measurements();
  const unchanged = after.find(project => project.id === siblingId);
  if (unchanged.gitCacheBytes !== sibling.gitCacheBytes || unchanged.lfsCacheBytes !== sibling.lfsCacheBytes) throw new Error("sibling cache changed");
  await row(id).getByText("Git 0 B · LFS 0 B").waitFor();
  await verify(after);
  await row(id).getByRole("link").click();
  await page.waitForURL(`**/dashboard/projects/${id}`);
  await projectSection(page, "Settings");
}

async function assertCacheClearFailureFeedback(page, projectID) {
  const storage = page.getByRole("region", { name: "Repository storage" });
  const dialog = storage.getByRole("dialog");
  const clearURL = `**/api/projects/${projectID}/cache/recreate`;
  const trigger = storage.getByRole("button", { name: "Clear cache…" });
  for (const [width, theme] of [[360, "dark"], [1280, "light"]]) {
    await page.getByRole("button", { name: `Switch to ${theme} theme` }).press("Enter");
    await page.setViewportSize({ width, height: 740 });
    await trigger.press("Enter");
    await dialog.getByText(/Fixture site/).waitFor();
    await dialog.getByText(/Live files stay in place/).waitFor();
    await assertFitsViewport(page, "Project cache confirmation", dialog);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.id === "cache-recreate-trigger");
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  let clearRequests = 0;
  let failRefresh = true;
  await page.route(clearURL, async route => {
    clearRequests++;
    await route.fulfill({
      status: clearRequests === 1 ? 500 : 200,
      contentType: "application/json",
      body: JSON.stringify(outcome(clearRequests === 1 ? "internal.error" : "project.cache_cleared", "Cache test response."))
    });
  });
  await page.route("**/api/projects", async route => {
    if (route.request().method() !== "GET" || !failRefresh) return route.continue();
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify(outcome("internal.error", "Size refresh test failure.")) });
  });
  try {
    await storage.getByRole("button", { name: "Clear cache…" }).click();
    await dialog.getByRole("button", { name: "Clear cache", exact: true }).click();
    await page.getByText("Could not clear repository storage. Try again.", { exact: true }).waitFor();
    if (!(await dialog.getByRole("alert").filter({ hasText: "Could not clear repository storage." }).count())) throw new Error("cache-clear failure feedback is outside the modal");
    if (!(await dialog.evaluate(node => node.matches(":modal")))) throw new Error("cache-clear failure closed the modal unexpectedly");
    await dialog.getByRole("button", { name: "Clear cache", exact: true }).click();
    await page.getByText(/Storage was cleared, but the sizes could not be refreshed/).waitFor();
    if (!(await dialog.getByRole("alert").filter({ hasText: /Storage was cleared/ }).count())) throw new Error("cache-clear partial-success feedback is outside the modal");
    if (await dialog.getByRole("button", { name: "Clear cache", exact: true }).count()) throw new Error("cache clearing remained available after storage was already cleared");
    const failedRefresh = page.waitForResponse(response => new URL(response.url()).pathname === "/api/projects" && response.request().method() === "GET");
    await dialog.getByRole("button", { name: "Refresh sizes", exact: true }).click();
    if ((await failedRefresh).status() !== 500) throw new Error("size-refresh failure fixture did not run");
    await dialog.getByRole("alert").filter({ hasText: /Storage was cleared/ }).waitFor();
    if (clearRequests !== 2) throw new Error("retrying the size refresh repeated cache clearing");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await storage.getByRole("button", { name: "Clear cache…" }).click();
    if (await dialog.getByRole("button", { name: "Clear cache", exact: true }).count()) throw new Error("reopening partial-success confirmation enabled cache clearing again");
    failRefresh = false;
    await dialog.getByRole("button", { name: "Refresh sizes", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.id === "cache-recreate-trigger");
    if (clearRequests !== 2) throw new Error("recovering the size refresh repeated cache clearing");
    await page.route(clearURL, route => route.fulfill({
      status: 503, json: outcome("project.cache_recovery_required", "Repository cache recovery is required.", null)
    }), { times: 1 });
    await trigger.press("Enter");
    await dialog.getByRole("button", { name: "Clear cache", exact: true }).press("Enter");
    await dialog.getByRole("alert").filter({ hasText: /restart Deploy Manager/ }).waitFor();
    await page.keyboard.press("Escape");
    await storage.getByRole("alert").filter({ hasText: /restart Deploy Manager/ }).waitFor();
    if (await trigger.isEnabled()) throw new Error("cache clearing available before recovery");
  } finally {
    await page.unroute(clearURL);
    await page.unroute("**/api/projects");
  }
}

async function assertPostApprovalCreateFailure(page, origin, hostChanges = false) {
  let approved = false;
  let approvals = 0;
  let creations = 0;
  let fingerprint = `SHA256:${"a".repeat(43)}`;
  const host = `${"a".repeat(60)}.example`;
  const url = `ssh://git@${host}:2222/owner/site.git`;
  await page.route("**/api/ssh-hosts", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(outcome("ssh_host.listed", "SSH hosts loaded.", [{
      host, port: 2222, fingerprint,
      warning: approved ? "" : "Verify the SSH host independently.", trusted: approved
    }]))
  }));
  await page.route("**/api/ssh-hosts/approve", async route => {
    if (route.request().postDataJSON().fingerprint !== fingerprint) throw new Error("approval reused a stale host fingerprint");
    approved = true;
    approvals++;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(outcome("ssh_host.approved", "SSH host approved.")) });
  });
  await page.route("**/api/projects", async route => {
    if (route.request().method() !== "POST") return route.continue();
    creations++;
    if (creations === 1) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify(outcome("ssh_host.approval_required", "Verify and approve the SSH host first.")) });
    if (creations === 2) {
      if (hostChanges) {
        approved = false;
        fingerprint = "SHA256:changed-after-approval";
        return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify(outcome("ssh_host.approval_required", "Verify and approve the changed SSH host first.")) });
      }
      return route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify(outcome("git.authentication_failed", "Repository authentication failed.")) });
    }
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(outcome("project.created", "Project created.", { id: "ssh-approved-retry", name: "Approved host project", url, keyId: "fixture-key", lastFetched: null, gitCacheBytes: 0, lfsCacheBytes: 0 })) });
  });
  try {
    await page.goto(`${origin}/dashboard/projects`, { waitUntil: "domcontentloaded" });
    if (hostChanges) await withMobileDark(page, verifyHost);
    else await verifyHost();
    async function verifyHost() {
      await page.getByRole("button", { name: "Add project", exact: true }).first().press("Enter");
      await page.getByLabel("Project name").fill("Approved host project");
      await page.getByLabel("Repository URL").fill(url);
      await page.getByLabel("SSH key").selectOption("fixture-key");
      await page.getByRole("button", { name: "Add repository" }).press("Enter");
      const verification = page.getByRole("dialog", { name: "Verify this SSH host" });
      for (const value of [host, "2222", fingerprint]) await verification.getByText(value, { exact: true }).waitFor();
      await assertFitsViewport(page, "SSH verification", verification);
      await assertDialogDescription(verification, /fingerprint.*independent, trusted source/i);
      await page.getByRole("dialog").getByRole("button", { name: /Approve/ }).click();
      if (hostChanges) {
        await page.getByRole("dialog").getByText("SHA256:changed-after-approval", { exact: true }).waitFor();
        if (approvals !== 1 || creations !== 2) throw new Error("changed host was approved or repository retried before reviewing its new fingerprint");
        await page.getByRole("dialog").getByRole("button", { name: /Approve/ }).click();
      } else {
        await verification.waitFor({ state: "detached" });
        const failure = await page.getByRole("dialog", { name: "Add project" }).getByRole("alert").innerText();
        if (failure !== "Repository authentication failed.") throw new Error(`successful host approval masked the repository failure: ${failure}`);
        await page.waitForFunction(() => document.activeElement?.id === "add-repository-button");
        if (approvals !== 1 || creations !== 2) throw new Error("unexpected request sequence after approved-host repository failure");
        if (await page.getByLabel("Project name").inputValue() !== "Approved host project" || await page.getByLabel("Repository URL").inputValue() !== url || await page.getByLabel("SSH key").inputValue() !== "fixture-key") throw new Error("repository failure after approval cleared the project form");
        await page.getByText(/selected SSH key has read access/i).waitFor();
        await page.getByRole("button", { name: "Retry clone" }).press("Enter");
      }
      await page.waitForURL("**/dashboard/projects/ssh-approved-retry");
    }
    if (approvals !== (hostChanges ? 2 : 1) || creations !== 3) throw new Error("repository retry did not follow the current host approval");
  } finally {
    await page.unroute("**/api/projects");
    await page.unroute("**/api/ssh-hosts");
    await page.unroute("**/api/ssh-hosts/approve");
  }
}

async function startApplication(cert, key, gitCA) {
  const env = { ...process.env, DEPLOY_MANAGER_TEST_GIT_CA: gitCA, DEPLOY_MANAGER_TEST_GIT_ORIGIN: fixtureOrigin, DEPLOY_MANAGER_TEST_LFS_CA: gitCA };
  app = spawn(executable, ["serve", "--data", dir, "--listen", appListen, "--tls-cert", cert, "--tls-key", key, "--origin", `https://${appListen}`, "--auth-rate-per-minute", "1000"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  app.stdout.on("data", chunk => { appOutput += chunk.toString(); });
  app.stderr.on("data", chunk => { appOutput += chunk.toString(); });
  await waitFor(async () => (await httpsRequestStatus("127.0.0.1", 18440, "/api/session")) === 401, "application server");
}

try {
  const binary = process.env.DEPLOY_MANAGER_BINARY;
  const fixtureBinary = process.env.DEPLOY_MANAGER_FIXTURE_BINARY;
  const sshFixtureBinary = process.env.DEPLOY_MANAGER_SSH_FIXTURE_BINARY;
  if (!binary || !fixtureBinary || !sshFixtureBinary) throw new Error("combined app, smart-HTTPS fixture, and SSH fixture binaries are required");
  await copyFile(resolve(binary), executable);
  await chmod(executable, 0o700);

  const setup = spawnSync(executable, ["setup", "--data", dir, "--listen", appListen], { cwd: dir, encoding: "utf8" });
  if (setup.status !== 0) throw new Error(setup.stderr || "CLI setup failed");
  const setupURL = setup.stdout.trim();
  const grant = new URL(setupURL).hash.slice(1);
  if (!grant || !setupURL.startsWith(`http://${appListen}/register#`)) throw new Error("CLI did not issue a fragment-only local setup grant");

  // Register through the application before starting its HTTPS-only login flow.
  app = spawn(executable, ["serve", "--data", dir, "--listen", appListen, "--auth-rate-per-minute", "1000"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  app.stdout.on("data", chunk => { appOutput += chunk.toString(); });
  app.stderr.on("data", chunk => { appOutput += chunk.toString(); });
  await waitFor(async () => {
    try { return (await fetch(`http://${appListen}/register`, { headers: { Accept: "text/html" } })).status === 200; } catch { return false; }
  }, "registration server");

  const cert = join(dir, "app.crt");
  const key = join(dir, "app.key");
  const certificate = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-days", "1"], { encoding: "utf8" });
  if (certificate.status !== 0) throw new Error(certificate.stderr || "Could not create app TLS certificate");
  const fixtureCert = join(dir, "fixture.crt");
  const fixtureKey = join(dir, "fixture.key");
  const fixtureCertificate = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", fixtureKey, "-out", fixtureCert, "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-days", "1"], { encoding: "utf8" });
  if (fixtureCertificate.status !== 0) throw new Error(fixtureCertificate.stderr || "Could not create fixture TLS certificate");

  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(), args: ["--no-sandbox"] });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  context.setDefaultTimeout(10000);
  context.setDefaultNavigationTimeout(15000);
  const page = await context.newPage();
  const pageErrors = [];
  // Playwright otherwise silently dismisses unexpected browser prompts.
  context.on("dialog", async dialog => {
    pageErrors.push(`Unexpected native ${dialog.type()} during ${currentStep}`);
    await dialog.dismiss();
  });
  const dashboardSockets = [];
  const dashboardSocketStatus = [];
  page.on("websocket", socket => {
    if (socket.url().endsWith("/api/events")) {
      dashboardSockets.push(socket);
      const status = { closed: null, errors: [] };
      dashboardSocketStatus.push(status);
      socket.on("close", code => { status.closed = code; });
      socket.on("socketerror", error => status.errors.push(error));
    }
  });
  page.on("pageerror", error => pageErrors.push(error.message));

  milestone("register administrator");
  await page.goto(setupURL, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("Administrator account created. You can close this page.").waitFor({ timeout: 60000 });
  app.kill("SIGTERM");
  await once(app, "exit");
  app = null;

  fixture = spawn(resolve(fixtureBinary), ["--listen", fixtureListen, "--tls-cert", fixtureCert, "--tls-key", fixtureKey, "--data", join(dir, "fixture-data")], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  fixture.stderr.on("data", chunk => { appOutput += chunk.toString(); });
  await waitFor(async () => (await httpsRequestStatus("127.0.0.1", 18441, "/")) === 404, "smart-HTTPS Git fixture");
  sshFixture = spawn(resolve(sshFixtureBinary), ["--listen", "127.0.0.1:18442", "--lfs-href", `${fixtureOrigin}/private-lfs`], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  sshFixture.stderr.on("data", chunk => { appOutput += chunk.toString(); });
  await waitFor(async () => {
    try { const socket = await import("node:net").then(({ createConnection }) => new Promise(resolveSocket => { const client = createConnection({ host: "127.0.0.1", port: 18442 }); client.once("connect", () => { client.destroy(); resolveSocket(true); }); client.once("error", () => resolveSocket(false)); })); return socket; } catch { return false; }
  }, "SSH Git fixture");
  await startApplication(cert, key, fixtureCert);

  milestone("sign in over HTTPS");
  const fallback = "/dashboard/unknown/path";
  const response = await page.goto(`https://${appListen}${fallback}`);
  if (response.status() !== 200) throw new Error(`Dashboard shell returned ${response.status()}`);
  await page.waitForURL(url => url.pathname === "/login" && url.searchParams.get("next") === fallback);
  await page.goto(`https://${appListen}/login`, { waitUntil: "domcontentloaded" });
  const unauthenticated = await page.evaluate(async () => (await fetch("/api/projects")).status);
  if (unauthenticated !== 401) throw new Error(`unauthenticated project API read returned ${unauthenticated}`);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByText(/You’re signed in/).waitFor({ timeout: 30000 });
  await page.goto(`https://${appListen}/dashboard/unknown/path`);
  await page.getByRole("heading", { name: "Page not found" }).waitFor({ timeout: 5000 });
  await page.getByRole("main").getByRole("link", { name: "Back to projects" }).press("Enter");
  await page.waitForURL("**/dashboard/projects");
  await page.getByText("No projects yet.", { exact: true }).waitFor();
  const dashboardNav = page.getByRole("navigation", { name: "Dashboard" });
  await page.route("**/api/projects", async route => {
    await page.getByText("Measuring cache sizes…").waitFor();
    await route.fulfill({ status: 503, json: outcome("service.unavailable", "Unavailable.") });
  }, { times: 1 });
  await dashboardNav.getByRole("link", { name: "Storage" }).press("Enter");
  await page.getByRole("alert").filter({ hasText: "Could not load cache sizes" }).waitFor();
  await page.getByRole("button", { name: "Refresh sizes" }).press("Enter");
  await page.getByRole("heading", { name: "0 B in caches" }).waitFor();
  await dashboardNav.getByRole("link", { name: "Projects", exact: true }).click();
  await page.getByText("No projects yet.", { exact: true }).waitFor();
  const loadingProjects = page.getByText("Loading projects…");
  let checkedLoading = false;
  await page.route("**/api/projects", async route => {
    if (!checkedLoading) await loadingProjects.waitFor({ timeout: 5000 });
    checkedLoading = true;
    await route.fulfill({ status: 500, contentType: "text/plain", body: "PRIVATE_PROJECT_ERROR" });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("alert").filter({ hasText: "Project list could not be refreshed" }).waitFor();
  if ((await page.getByRole("main").innerText()).includes("PRIVATE_PROJECT_ERROR")) throw new Error("Project list disclosed server error");
  await page.unroute("**/api/projects");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("No projects yet.", { exact: true }).waitFor();
  const addProject = page.getByRole("button", { name: "Add project", exact: true }).first();
  const creation = page.getByRole("dialog", { name: "Add project", exact: true });
  await addProject.press("Enter");
  await creation.waitFor({ timeout: 2500 });
  if (!await page.getByLabel("Project name").evaluate(input => input === document.activeElement)) throw new Error("Add project did not focus the form");
  milestone("reject HTTPS credentials without sending or redisplaying them");
  const repository = page.getByLabel("Repository URL");
  const projectName = page.getByLabel("Project name");
  const leaked = request => request.postData()?.includes("PRIVATE_URL_SENTINEL");
  const sentSecrets = [];
  const inspectRequest = request => { if (leaked(request)) sentSecrets.push(request.method()); };
  page.on("request", inspectRequest);
  await projectName.fill("My project");
  await repository.fill("https://user:PRIVATE_URL_SENTINEL@code.example/team/site.git");
  await repository.press("Enter");
  await page.getByRole("alert").filter({ hasText: /credentials/i }).waitFor({ timeout: 2500 });
  if (sentSecrets.length || await repository.inputValue() || (await page.locator("body").innerText()).includes("PRIVATE_URL_SENTINEL")) throw new Error("credential-bearing URL was not discarded safely");
  page.off("request", inspectRequest);
  if (await projectName.inputValue() !== "My project") throw new Error("invalid repository cleared the project name");
  await repository.fill("ssh://git@other.example:2222/team/site.git");
  await page.getByRole("link", { name: "Manage repository keys" }).waitFor();
  if (!await page.getByLabel("SSH key").isDisabled() || !await page.getByRole("button", { name: "Add repository" }).isDisabled()) throw new Error("SSH clone available without a repository key");
  await creation.getByRole("button", { name: "Cancel" }).press("Enter");
  await creation.waitFor({ state: "hidden" });
  if (!await addProject.evaluate(node => node === document.activeElement)) throw new Error("Cancel did not restore focus to Add project");
  const emptyAdd = page.getByRole("button", { name: "Add your first project", exact: true });
  for (const theme of ["dark", "light"]) {
    await page.getByRole("button", { name: `Switch to ${theme} theme` }).press("Enter");
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: width === 360 ? 640 : 900 });
      await emptyAdd.press("Enter");
      await creation.waitFor();
      await repository.fill("git@host.example:owner/site.git");
      await assertFitsViewport(page, `Creation form (${theme})`, creation);
      await assertModalDialog(creation);
      await page.keyboard.press("Escape");
      await creation.waitFor({ state: "hidden" });
      if (!await emptyAdd.evaluate(node => node === document.activeElement)) throw new Error("Escape did not restore empty-state focus");
    }
  }
  milestone("approve SSH host while adding a repository");
  await page.route("**/api/repository-keys", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ code: "repository_key.listed", message: "Repository keys loaded.", data: [{ id: "fixture-key", name: "Fixture key", algorithm: "ed25519", bits: 256, fingerprint: "SHA256:test", publicKey: "ssh-ed25519 test", createdAt: new Date().toISOString(), projectCount: 0 }] })
  }));
  await page.reload({ waitUntil: "domcontentloaded" });
  await addProject.press("Enter");
  await page.getByLabel("Project name").fill("SSH fixture site");
  await page.getByLabel("Repository URL").fill("git@host.example:owner/site.git");
  await page.getByRole("link", { name: "review SSH host warnings" }).waitFor();
  const sshKeySelect = page.getByLabel("SSH key");
  await sshKeySelect.locator("option").nth(1).waitFor({ state: "attached" });
  await sshKeySelect.selectOption({ index: 1 });
  const observedHost = {
    host: "host.example",
    port: 22,
    fingerprint: "SHA256:observed-key-fingerprint",
    warning: "SSH host key is not approved; verify the fingerprint independently before approval",
    trusted: false
  };
  let projectAttempts = 0;
  const projectRequests = [];
  let approvalAttempts = 0;
  let latestWarning = observedHost;
  let hideWarningAfterApprovalFailure = false;
  let warningDisappearsAfterApprovalFailure = false;
  let releaseApprovalFailure;
  await page.route("**/api/ssh-hosts", async route => {
    if (route.request().method() === "GET") {
      const hosts = [
        { host: observedHost.host, port: observedHost.port, fingerprint: "SHA256:trusted-key", warning: "", trusted: true },
        { ...latestWarning, host: "other.example", port: 22 },
        latestWarning
      ];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ code: "ssh_host.listed", message: "SSH hosts loaded.", data: warningDisappearsAfterApprovalFailure
          ? hosts.filter(host => host.host !== observedHost.host || !host.warning)
          : hosts })
      });
      return;
    }
    await route.continue();
  });
  await page.route("**/api/ssh-hosts/approve", async route => {
    approvalAttempts++;
    if (approvalAttempts === 1) {
      if (!hideWarningAfterApprovalFailure) await new Promise(resolveApproval => { releaseApprovalFailure = resolveApproval; });
      latestWarning = { ...observedHost, fingerprint: "SHA256:replacement-key-fingerprint" };
      if (hideWarningAfterApprovalFailure) warningDisappearsAfterApprovalFailure = true;
      await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "ssh_host.observation_changed", message: "SSH host details changed. Review them again.", data: null }) });
      return;
    }
    const approval = route.request().postDataJSON();
    if (approval.fingerprint !== latestWarning.fingerprint || approval.host !== observedHost.host || approval.port !== observedHost.port || approval.confirm !== true) {
      throw new Error(`approval did not match the reviewed observation: ${JSON.stringify(approval)}`);
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(outcome("ssh_host.approved", "SSH host approved.")) });
  });
  await page.route("**/api/projects", async route => {
    if (route.request().method() !== "POST") return route.continue();
    projectAttempts++;
    projectRequests.push(route.request().postDataJSON());
    if (projectAttempts <= 2) {
      await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify(outcome("ssh_host.approval_required", "Verify and approve the SSH host first.")) });
      return;
    }
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(outcome("project.created", "Project created.", { id: "ssh-browser-project", name: "SSH fixture site", url: "git@host.example:owner/site.git", keyId: "fixture-key", lastFetched: null, gitCacheBytes: 0, lfsCacheBytes: 0 })) });
  });
  const createButton = page.getByRole("button", { name: "Add repository" });
  await createButton.click();
  const approvalDialog = page.getByRole("dialog", { name: "Verify this SSH host" });
  await approvalDialog.waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await assertModalDialog(approvalDialog);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await approvalDialog.getByText("host.example", { exact: true }).waitFor();
  await approvalDialog.getByText("22", { exact: true }).waitFor();
  await approvalDialog.getByText(observedHost.fingerprint, { exact: true }).waitFor();
  await approvalDialog.getByText(/independently/i).waitFor();
  await page.keyboard.press("Escape");
  await approvalDialog.waitFor({ state: "detached" });
  if (!(await createButton.evaluate(node => node === document.activeElement))) throw new Error("closing host approval did not restore focus to Add repository");
  if (projectAttempts !== 1 || approvalAttempts !== 0) throw new Error("canceling host approval created a project or approved a key");
  if (await page.getByLabel("Project name").inputValue() !== "SSH fixture site" || await page.getByLabel("Repository URL").inputValue() !== "git@host.example:owner/site.git") {
    throw new Error("canceling host approval cleared the project form");
  }
  await createButton.click();
  await page.getByRole("dialog").getByRole("button", { name: /Approve/ }).click();
  await waitFor(() => Boolean(releaseApprovalFailure), "pending SSH host approval");
  await page.keyboard.press("Escape");
  if (!(await approvalDialog.isVisible()) || !(await approvalDialog.getByRole("button", { name: "Cancel" }).isDisabled())) throw new Error("Escape dismissed host approval during its request");
  releaseApprovalFailure();
  await page.getByRole("dialog").getByText("SHA256:replacement-key-fingerprint", { exact: true }).waitFor();
  await page.getByRole("dialog").getByRole("alert").filter({ hasText: /changed|review/i }).waitFor();
  if (projectAttempts !== 2) throw new Error("project creation retried before the changed fingerprint was reviewed");
  await page.getByRole("dialog").getByRole("button", { name: /Approve/ }).click();
  await page.waitForURL("**/dashboard/projects/ssh-browser-project");
  if (projectAttempts !== 3 || approvalAttempts !== 2) throw new Error(`approval did not retry project creation: projects=${projectAttempts}, approvals=${approvalAttempts}`);
  if (projectRequests.some(body => body.name !== "SSH fixture site" || body.url !== "git@host.example:owner/site.git" || body.keyId !== "fixture-key")) {
    throw new Error(`approval retry did not preserve the project form: ${JSON.stringify(projectRequests)}`);
  }
  milestone("dismiss stale host approval when warning disappears");
  await page.goto(`https://${appListen}/dashboard/projects`, { waitUntil: "domcontentloaded" });
  await addProject.press("Enter");
  await page.getByLabel("Project name").fill("SSH fixture site");
  await page.getByLabel("Repository URL").fill("git@host.example:owner/site.git");
  await page.getByLabel("SSH key").selectOption({ index: 1 });
  projectAttempts = 0;
  approvalAttempts = 0;
  latestWarning = observedHost;
  hideWarningAfterApprovalFailure = true;
  warningDisappearsAfterApprovalFailure = false;
  await page.getByRole("button", { name: "Add repository" }).click();
  const staleApprovalDialog = approvalDialog;
  await staleApprovalDialog.waitFor();
  if (projectAttempts !== 1) throw new Error("SSH create did not first request the project before showing host approval");
  await staleApprovalDialog.getByRole("button", { name: /Approve/ }).click();
  await page.getByRole("alert").filter({ hasText: /host warning is no longer available/i }).waitFor();
  if (await staleApprovalDialog.count()) throw new Error("stale host fingerprint remained approvable after its warning disappeared");
  if (approvalAttempts !== 1 || projectAttempts !== 1) throw new Error(`missing-warning recovery retried approval or project creation: projects=${projectAttempts}, approvals=${approvalAttempts}`);
  if (await page.getByLabel("Project name").inputValue() !== "SSH fixture site" || await page.getByLabel("Repository URL").inputValue() !== "git@host.example:owner/site.git") {
    throw new Error("missing-warning recovery cleared the project form");
  }
  await page.unroute("**/api/projects");
  await page.unroute("**/api/ssh-hosts");
  await page.unroute("**/api/ssh-hosts/approve");
  milestone("preserve repository failure after successful SSH host approval");
  await assertPostApprovalCreateFailure(page, `https://${appListen}`);
  milestone("re-review host fingerprint changed after successful approval");
  await assertPostApprovalCreateFailure(page, `https://${appListen}`, true);
  await page.unroute("**/api/repository-keys");
  await page.goto(`https://${appListen}/dashboard/projects`, { waitUntil: "domcontentloaded" });
  const sessionCookie = (await context.cookies()).find(cookie => cookie.name === "__Host-deploy-manager-session")?.value;
  if (!sessionCookie) throw new Error("authenticated browser session cookie is missing");
  const crossOriginMutation = await httpsRequestStatus("127.0.0.1", 18440, "/api/ssh-hosts/approve", "POST", JSON.stringify({ host: "127.0.0.1", port: 18442, fingerprint: "SHA256:invalid", confirm: true }), { Cookie: `__Host-deploy-manager-session=${sessionCookie}`, Origin: "https://attacker.example", "Content-Type": "application/json" });
  if (crossOriginMutation !== 403) throw new Error(`cross-origin SSH approval returned ${crossOriginMutation}`);
  milestone("create HTTPS project and retry webhook settings");
  await addProject.press("Enter");
  await page.getByLabel("Project name").fill("Fixture site");
  await page.getByLabel("Repository URL").fill(fixtureURL);
  if (await page.getByLabel("SSH key").count()) throw new Error("HTTPS repository prompted for an SSH key");
  let webhookSettingsGets = 0;
  let webhookRotationPosts = 0;
  await page.route("**/api/projects/*/github-webhook", async route => {
    if (route.request().method() === "GET") {
      if (webhookSettingsGets++ === 0) {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "RAW_WEBHOOK_ERROR_SENTINEL" }) });
        return;
      }
    } else if (route.request().method() === "POST") {
      webhookRotationPosts++;
    }
    await route.continue();
  });
  let releaseClone;
  const cloneGate = new Promise(resolve => { releaseClone = resolve; });
  let cloneRequests = 0;
  await page.route("**/api/projects", async route => {
    if (route.request().method() === "POST") {
      cloneRequests++;
      await cloneGate;
    }
    await route.continue();
  });
  const createResponse = page.waitForResponse(response => response.url().endsWith("/api/projects") && response.request().method() === "POST");
  await repository.press("Enter");
  await page.getByRole("status").filter({ hasText: "Cloning repository" }).waitFor();
  if (!await createButton.isDisabled()) throw new Error("clone submission still enabled during request");
  await page.keyboard.press("Escape");
  if (!await creation.isVisible() || !await creation.getByRole("button", { name: "Cancel" }).isDisabled()) throw new Error("Creation can be dismissed while cloning");
  await page.keyboard.press("Enter");
  releaseClone();
  const created = await createResponse;
  await page.unroute("**/api/projects");
  if (cloneRequests !== 1) throw new Error(`expected one clone, received ${cloneRequests}`);
  if (created.status() !== 201) throw new Error(`project creation returned ${created.status()}: ${await created.text()}\n${appOutput}`);
  const createdOutcome = await created.json();
  if (createdOutcome.code !== "project.created") throw new Error(`project creation returned ${JSON.stringify(createdOutcome)}`);
  const id = createdOutcome.data.id;
  await page.waitForURL(`**/dashboard/projects/${id}`);
  await creation.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: "Fixture site", exact: true }).waitFor();
  if (!(await page.title()).includes("Fixture site")) throw new Error("project detail lacks its own page title");
  await page.getByRole("heading", { name: "Branches and tags" }).waitFor({ timeout: 30000 });
  await currentSection(page, "Overview");
  await projectSection(page, "Webhooks");
  await page.getByRole("region", { name: "GitHub webhook", exact: true }).getByRole("alert").filter({ hasText: "Could not load GitHub webhook settings." }).waitFor();
  if (await page.getByRole("region", { name: "Gitea webhook", exact: true }).getByRole("alert").count()) {
    throw new Error("a GitHub settings failure incorrectly affected Gitea settings");
  }
  const dashboardURLBeforeRetry = page.url();
  const githubWebhook = page.getByRole("region", { name: "GitHub webhook", exact: true });
  await githubWebhook.getByRole("button", { name: "Retry loading settings" }).click();
  await githubWebhook.getByRole("button", { name: "Set up webhook", exact: true }).waitFor();
  if (await page.getByRole("alert").count()) throw new Error("the webhook settings load error remained after a successful retry");
  if (webhookSettingsGets !== 2) throw new Error(`webhook settings were requested ${webhookSettingsGets} times, expected one retry after the failed load`);
  if (webhookRotationPosts !== 0) throw new Error("retrying settings unexpectedly rotated the webhook secret");
  if (page.url() !== dashboardURLBeforeRetry) throw new Error("retrying webhook settings navigated away from the dashboard");
  if ((await page.locator("body").innerText()).includes("RAW_WEBHOOK_ERROR_SENTINEL")) throw new Error("raw webhook error response was shown in the dashboard");
  await page.unroute("**/api/projects/*/github-webhook");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Fixture site", exact: true }).waitFor();
  await currentSection(page, "Webhooks");
  await projectSection(page, "History");
  await page.getByText("No deployment activity yet.", { exact: true }).waitFor();
  await page.goBack();
  await currentSection(page, "Webhooks");
  await page.goForward();
  await currentSection(page, "History");
  await projectSection(page, "Overview");
  await assertProjectSections(page);
  await page.getByText("No deployments for this project yet.", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Add a deployment" }).press("Enter");
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "New deployment");
  await assertProjectLayout(page);
  const projectRefresh = page.waitForResponse(response => response.url().endsWith(`/api/projects/${id}/refresh`));
  await page.getByRole("button", { name: "Refresh project branches and tags" }).press("Enter");
  if ((await projectRefresh).status() !== 200) throw new Error("project detail refresh failed");
  const cachedReferences = page.getByRole("region", { name: "Branches and tags", exact: true });
  const featureRef = cachedReferences.getByText("feature/search", { exact: true });
  await featureRef.waitFor();
  await page.getByText("v1.0", { exact: true }).waitFor();

  milestone("cache-clear failure and partial-success feedback");
  await projectSection(page, "Settings");
  await assertCacheClearFailureFeedback(page, id);
  milestone("configure LFS");
  await page.getByLabel("LFS server URL").waitFor();
  await page.getByText(/all deployments.*does not publish/i).waitFor();
  const initialLfsSettings = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/lfs`)).json()).data, id);
  if (!Array.isArray(initialLfsSettings.settings.objectOrigins) || initialLfsSettings.settings.objectOrigins.length !== 0) throw new Error(`unconfigured LFS settings had an inconsistent shape: ${JSON.stringify(initialLfsSettings)}`);
  await page.getByLabel("LFS server URL").fill(`${fixtureURL}/info/lfs`);
  await page.getByLabel("Object download origins").fill(fixtureOrigin);
  await page.getByLabel("Allow downloads from internal network addresses").check();
  await page.getByLabel("I independently verified the internal destinations and intend to allow them.").check();
  await page.getByLabel("Object download origins").fill(`${fixtureOrigin}\nhttps://other.example`);
  const verifiedInternal = page.getByLabel("I independently verified the internal destinations and intend to allow them.");
  if (await verifiedInternal.isChecked()) throw new Error("new LFS destinations inherited a prior verification");
  await page.getByLabel("Object download origins").fill(fixtureOrigin);
  await verifiedInternal.press("Space");
  const saveLfs = page.getByRole("button", { name: "Save LFS settings" });
  await saveLfs.press("Enter");
  await page.getByRole("dialog").waitFor();
  await page.goBack();
  await currentSection(page, "Overview");
  await page.goForward();
  await currentSection(page, "Settings");
  if (await page.getByRole("dialog").count() || await verifiedInternal.isChecked()) {
    throw new Error("Returning to Settings restored a stale LFS confirmation");
  }
  const longServer = `${fixtureURL}/${"long-path".repeat(30)}/info/lfs`;
  const longOrigin = `https://${"objects.".repeat(16)}example.org`;
  const allowInternal = page.getByLabel("Allow downloads from internal network addresses");
  await reviewChange(saveLfs, ["Fixture site", longServer, longOrigin, "Allowed", "independently verified"], async () => {
    await page.getByLabel("LFS server URL").fill(longServer);
    await page.getByLabel("Object download origins").fill(`${fixtureOrigin}\n${longOrigin}`);
    await allowInternal.check();
    await verifiedInternal.check();
  });
  async function prepareLfsSave() {
    await page.getByLabel("LFS server URL").fill(`${fixtureURL}/info/lfs`);
    await page.getByLabel("Object download origins").fill(fixtureOrigin);
    await allowInternal.check();
    await verifiedInternal.check();
  }
  await prepareLfsSave();
  if (await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/lfs`)).json()).data.settings.endpoint, id)) throw new Error("dismissing LFS approval saved the endpoint");
  await interruptChange(saveLfs, "Save LFS settings", `/api/projects/${id}/lfs`, "The request could not be completed");
  // Wait for the authoritative settings refresh before reviewing a new draft.
  await page.getByRole("checkbox", { name: "Allow downloads from internal network addresses", checked: false }).waitFor();
  await prepareLfsSave();
  await confirmChange(saveLfs, "Save LFS settings");
  await page.getByText("LFS settings saved.").waitFor();
  const configuredLfsSettings = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/lfs`)).json()).data, id);
  if (JSON.stringify(configuredLfsSettings.settings.objectOrigins) !== JSON.stringify([fixtureOrigin])) throw new Error(`configured LFS destinations were not rendered consistently: ${JSON.stringify(configuredLfsSettings.settings)}`);

  milestone("ordinary repository LFS settings and stale response protection");
  await page.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: "Projects", exact: true }).click();
  const searchProjects = page.getByLabel("Search projects");
  await searchProjects.fill("Fixture");
  await addProject.press("Enter");
  await creation.getByRole("button", { name: "Cancel" }).press("Enter");
  if (await searchProjects.inputValue() !== "Fixture") throw new Error("Cancel cleared project search");
  await addProject.press("Enter");
  await page.getByLabel("Project name").fill("Ordinary fixture site");
  await page.getByLabel("Repository URL").fill(`${fixtureOrigin}/ordinary.git`);
  const ordinaryCreateResponse = page.waitForResponse(response => response.url().endsWith("/api/projects") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Add repository" }).click();
  const ordinaryCreated = await ordinaryCreateResponse;
  if (ordinaryCreated.status() !== 201) throw new Error(`ordinary project creation returned ${ordinaryCreated.status()}: ${await ordinaryCreated.text()}`);
  const ordinaryOutcome = await ordinaryCreated.json();
  if (ordinaryOutcome.code !== "project.created") throw new Error(`ordinary project creation returned ${JSON.stringify(ordinaryOutcome)}`);
  const ordinaryProject = ordinaryOutcome.data;
  await page.waitForURL(`**/dashboard/projects/${ordinaryProject.id}`);
  await projectSection(page, "Settings");
  const ordinaryRefsOutcome = await page.evaluate(async projectID => (await (await fetch(`/api/projects/${projectID}/refs`)).json()), ordinaryProject.id);
  if (ordinaryRefsOutcome.code !== "project.refs_listed") throw new Error(`cached refs returned ${JSON.stringify(ordinaryRefsOutcome)}`);
  const ordinaryRefs = ordinaryRefsOutcome.data;
  if (!ordinaryRefs.some(ref => ref.kind === "branch" && ref.name === "main")) throw new Error("ordinary fixture repository did not have a main branch");
  await page.getByLabel("LFS server URL").waitFor();
  const ordinarySettings = await page.evaluate(async projectID => (await (await fetch(`/api/projects/${projectID}/lfs`)).json()).data, ordinaryProject.id);
  if (!Array.isArray(ordinarySettings.settings.objectOrigins) || ordinarySettings.settings.objectOrigins.length !== 0) throw new Error(`ordinary repository LFS settings had an inconsistent shape: ${JSON.stringify(ordinarySettings)}`);
  if (await page.getByLabel("LFS server URL").inputValue() !== "" || await page.getByLabel("Object download origins").inputValue() !== "") throw new Error("ordinary repository displayed unexpected LFS destinations");

  let releaseLfsResponse;
  const delayedLfsResponse = new Promise(resolveResponse => { releaseLfsResponse = resolveResponse; });
  let interceptedLfsResponse;
  const lfsResponseIntercepted = new Promise(resolveIntercepted => { interceptedLfsResponse = resolveIntercepted; });
  await page.route(`**/api/projects/${id}/lfs`, async route => {
    if (route.request().method() === "GET") {
      interceptedLfsResponse(route);
      await delayedLfsResponse;
      return;
    }
    await route.continue();
  });
  await openProjectSettings(page, id, "Fixture site");
  const heldLfsResponse = await lfsResponseIntercepted;
  await openProjectSettings(page, ordinaryProject.id, "Ordinary fixture site");
  await page.getByLabel("LFS server URL").waitFor();
  if (await page.getByLabel("LFS server URL").inputValue() !== "" || await page.getByLabel("Object download origins").inputValue() !== "") throw new Error("switching to an ordinary repository showed another project's LFS settings");
  releaseLfsResponse();
  await heldLfsResponse.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ code: "lfs.settings_loaded", message: "LFS settings loaded.", data: { settings: { endpoint: "https://stale.example/lfs", objectOrigins: ["https://stale.example"], allowInternal: false }, suggestedEndpoint: "https://stale.example/lfs" } }) });
  await page.waitForTimeout(100);
  if (await page.getByLabel("LFS server URL").inputValue() !== "" || await page.getByLabel("Object download origins").inputValue() !== "") throw new Error("a delayed prior-project response overwrote the selected project's LFS form");
  await page.unroute(`**/api/projects/${id}/lfs`);
  await openProjectSettings(page, id, "Fixture site");
  await page.getByLabel("LFS server URL").waitFor();
  let releaseLfsSave;
  const delayedLfsSave = new Promise(resolveSave => { releaseLfsSave = resolveSave; });
  let interceptedLfsSave;
  const lfsSaveIntercepted = new Promise(resolveIntercepted => { interceptedLfsSave = resolveIntercepted; });
  await page.route(`**/api/projects/${id}/lfs`, async route => {
    if (route.request().method() === "POST") {
      interceptedLfsSave(route);
      await delayedLfsSave;
      return;
    }
    await route.continue();
  });
  await page.getByLabel("LFS server URL").fill(`${fixtureOrigin}/info/lfs`);
  await page.getByLabel("Object download origins").fill(fixtureOrigin);
  await page.getByLabel("I independently verified the internal destinations and intend to allow them.").check();
  await confirmChange(saveLfs, "Save LFS settings");
  const heldLfsSave = await lfsSaveIntercepted;
  await openProjectSettings(page, ordinaryProject.id, "Ordinary fixture site");
  releaseLfsSave();
  await heldLfsSave.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ code: "lfs.settings_saved", message: "LFS settings saved.", data: null }) });
  await page.waitForTimeout(100);
  if (await page.getByLabel("LFS server URL").inputValue() !== "" || await page.getByLabel("Object download origins").inputValue() !== "") throw new Error("a completed save for another project overwrote the selected project's LFS form");
  if (await page.getByText("LFS settings saved.", { exact: true }).count()) throw new Error("a completed save for another project showed a stale success notice");
  await page.unroute(`**/api/projects/${id}/lfs`);
  await openProjectSettings(page, id, "Fixture site");
  await page.getByLabel("LFS server URL").waitFor();

  if (process.env.PROJECT_OUTCOMES_ONLY === "true") {
    milestone("exercise project outcome operations against the combined binary");
    await projectSection(page, "Overview");
    const cachedRefsBeforeFailure = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/refs`)).json()).data, id);
    const fetchTime = await page.locator("time[datetime]").first().getAttribute("datetime");
    if (await httpsRequestStatus("127.0.0.1", 18441, "/__fixture/fail", "POST") !== 204) throw new Error("could not make the Git server unavailable for the focused refresh failure");
    const failedRefreshResponse = page.waitForResponse(response => response.url().endsWith(`/api/projects/${id}/refresh`));
    await page.getByRole("button", { name: "Refresh project branches and tags" }).click();
    const failedRefresh = await failedRefreshResponse;
    const failedRefreshOutcome = await failedRefresh.json();
    if (failedRefresh.status() !== 502 || failedRefreshOutcome.code !== "operation.upstream_failed") throw new Error(`upstream refresh failure returned ${JSON.stringify(failedRefreshOutcome)}`);
    const refsAfterFailure = await page.evaluate(async projectID => (await (await fetch(`/api/projects/${projectID}/refs`)).json()).data, id);
    if (JSON.stringify(refsAfterFailure) !== JSON.stringify(cachedRefsBeforeFailure)) throw new Error("failed refresh changed cached refs");
    await page.getByRole("alert").filter({ hasText: "Your current branches and tags are still shown" }).first().waitFor();
    await featureRef.waitFor();
    await cachedReferences.getByText("v1.0", { exact: true }).waitFor();
    if (await page.locator("time[datetime]").first().getAttribute("datetime") !== fetchTime) throw new Error("failed refresh replaced the displayed last successful fetch");
    await clearFromStorage(page, id, ordinaryProject.id);
    const projectAfterCacheClear = await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id), id);
    if (projectAfterCacheClear.gitCacheBytes !== 0 || projectAfterCacheClear.lfsCacheBytes !== 0) throw new Error(`cache sizes were not cleared: ${JSON.stringify(projectAfterCacheClear)}`);
    const refsAfterCacheClear = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/refs`)).json()).data, id);
    if (!refsAfterCacheClear.some(ref => ref.kind === "branch" && ref.name === "main")) throw new Error("cache clearing removed the cached-ref metadata");
    const projectDeleteURL = `**/api/projects/${id}/delete`;
    let cleanupData = { operationAccepted: true };
    await page.route(projectDeleteURL, route => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify(outcome("operation.cleanup_pending", "Cleanup is pending.", cleanupData))
    }));
    for (const data of [
      { operationAccepted: true },
      { operationAccepted: false, recoveryRequired: true }
    ]) {
      cleanupData = data;
      await page.getByRole("button", { name: "Delete project", exact: true }).click();
      const rejectedDelete = page.waitForResponse(response => response.url().endsWith(`/api/projects/${id}/delete`));
      await page.getByRole("button", { name: "Confirm delete", exact: true }).click();
      if ((await rejectedDelete).status() !== 503) throw new Error("cleanup-pending payload fixture did not run");
      await page.getByRole("alert").filter({ hasText: "Could not confirm whether project deletion was accepted." }).waitFor();
      if ((await page.locator("body").innerText()).includes("Project deletion was accepted")) throw new Error("cleanup-pending without both recovery flags claimed project deletion acceptance");
    }
    cleanupData = { operationAccepted: true, recoveryRequired: true };
    await page.getByRole("button", { name: "Delete project", exact: true }).click();
    const acceptedCleanup = page.waitForResponse(response => response.url().endsWith(`/api/projects/${id}/delete`));
    await page.getByRole("button", { name: "Confirm delete", exact: true }).click();
    if ((await acceptedCleanup).status() !== 503) throw new Error("verified cleanup-pending fixture did not run");
    await page.getByRole("alert").filter({ hasText: "Project deletion was accepted, but cache cleanup is still pending." }).filter({ hasText: "Fixture site" }).waitFor();
    if (await page.getByRole("button", { name: "Delete project", exact: true, disabled: false }).count()) throw new Error("accepted deletion was offered again while cleanup was pending");
    await page.unroute(projectDeleteURL);
    console.log("combined-binary project outcome browser slice passed: project create, cached refs, refresh, cache clearing, and verified cleanup acceptance");
  } else if (process.env.REPOSITORY_OUTCOMES_ONLY === "true") {
    milestone("exercise repository-key and SSH-host SDK operations against the combined binary");
    await page.goto(`https://${appListen}/dashboard/keys`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Generate key" }).click();
    await page.getByLabel("Key name").fill("Repository outcomes browser key");
    await page.getByRole("button", { name: "Create Ed25519 key" }).click();
    await page.getByText("Repository outcomes browser key", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Remove key" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove key" }).click();
    await page.getByText("No repository keys yet.", { exact: true }).waitFor();
    await page.goto(`https://${appListen}/dashboard/ssh-hosts`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "SSH host keys" }).waitFor();
    await page.getByText("No SSH host warnings.", { exact: true }).waitFor();
    console.log("combined-binary repository outcome browser slice passed: key list/create/delete, SSH-host list, and LFS settings load/save");
  } else {
  const cacheRecreationPath = `/api/projects/${id}/cache/recreate`;
  const unauthenticatedCacheRecreation = await httpsRequestStatus("127.0.0.1", 18440, cacheRecreationPath, "POST", JSON.stringify({ confirm: true }), { Origin: `https://${appListen}`, "Content-Type": "application/json" });
  if (unauthenticatedCacheRecreation !== 401) throw new Error(`unauthenticated cache recreation returned ${unauthenticatedCacheRecreation}`);
  const crossOriginCacheRecreation = await httpsRequestStatus("127.0.0.1", 18440, cacheRecreationPath, "POST", JSON.stringify({ confirm: true }), { Cookie: `__Host-deploy-manager-session=${sessionCookie}`, Origin: "https://attacker.example", "Content-Type": "application/json" });
  if (crossOriginCacheRecreation !== 403) throw new Error(`cross-origin cache recreation returned ${crossOriginCacheRecreation}`);
  const giteaSettingsPath = `/api/projects/${id}/gitea-webhook`;
  for (const method of ["GET", "POST"]) {
    const unauthenticatedStatus = await httpsRequestStatus("127.0.0.1", 18440, giteaSettingsPath, method, method === "POST" ? JSON.stringify({ rotate: true }) : "", { Origin: `https://${appListen}`, "Content-Type": "application/json" });
    if (unauthenticatedStatus !== 401) throw new Error(`unauthenticated Gitea setup ${method} returned ${unauthenticatedStatus}`);
  }
  const crossOriginGitea = await httpsRequestStatus("127.0.0.1", 18440, giteaSettingsPath, "POST", JSON.stringify({ rotate: true }), { Cookie: `__Host-deploy-manager-session=${sessionCookie}`, Origin: "https://attacker.example", "Content-Type": "application/json" });
  if (crossOriginGitea !== 403) throw new Error(`cross-origin Gitea rotation returned ${crossOriginGitea}`);
  milestone("configure and rotate Gitea webhook");
  await projectSection(page, "Webhooks");
  const giteaWebhook = page.getByRole("region", { name: "Gitea webhook", exact: true });
  const hookButton = name => giteaWebhook.getByRole("button", { name, exact: true });
  await githubWebhook.getByText(`https://${appListen}/webhooks/github/${id}`, { exact: true }).waitFor();
  await giteaWebhook.getByText(`https://${appListen}/webhooks/gitea/${id}`, { exact: true }).waitFor();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) {
      if (window.denyCopy) throw new Error("Clipboard unavailable");
      window.lastCopy = text;
    } } });
  });
  await hookButton("Copy URL").press("Enter");
  if (await page.evaluate(() => window.lastCopy) !== `https://${appListen}/webhooks/gitea/${id}`) throw new Error("Wrong webhook URL copied");
  const webhookWarning = ["Fixture site", "Gitea", "another tab", "invalidates", "Update"];
  let giteaWrites = 0;
  const countGiteaWrites = request => {
    if (request.url().endsWith(giteaSettingsPath) && request.method() === "POST") giteaWrites++;
  };
  page.on("request", countGiteaWrites);
  await reviewChange(hookButton("Set up webhook"), webhookWarning);
  await giteaWebhook.getByText("Not configured", { exact: true }).waitFor();
  if (giteaWrites) throw new Error("Cancelled setup submitted a change");
  await hookButton("Set up webhook").press("Enter");
  await page.getByRole("dialog").getByRole("button", { name: "Create secret" }).evaluate(button => {
    button.click();
    button.click();
  });
  async function copyMaskedSecret() {
    await hookButton("Reveal secret").waitFor();
    await hookButton("Copy secret").press("Enter");
    const value = await page.evaluate(() => window.lastCopy);
    if (!value || value.startsWith("https:") || (await page.content()).includes(value)) throw new Error("Secret not copied securely");
    return value;
  }
  const firstGiteaSecret = await copyMaskedSecret();
  page.off("request", countGiteaWrites);
  if (giteaWrites !== 1) throw new Error(`Expected one secret creation, got ${giteaWrites}`);
  await githubWebhook.getByRole("button", { name: "Set up webhook" }).waitFor();
  await page.evaluate(() => window.denyCopy = true);
  await hookButton("Copy secret").click();
  await giteaWebhook.getByText(/Copy was unavailable/i).waitFor();
  await page.evaluate(() => window.denyCopy = false);
  await page.getByRole("button", { name: "Switch to dark theme" }).press("Enter");
  await page.setViewportSize({ width: 360, height: 780 });
  await hookButton("Reveal secret").press("Enter");
  if (!(await giteaWebhook.innerText()).includes(firstGiteaSecret)) throw new Error("Manual secret copy unavailable");
  await assertFitsViewport(page, "Webhook settings", giteaWebhook);
  await hookButton("Hide secret").press("Enter");
  if ((await page.content()).includes(firstGiteaSecret)) throw new Error("Hidden secret left in document");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "Switch to light theme" }).press("Enter");
  milestone("synchronize webhook settings in a second dashboard tab");
  const secondTab = await context.newPage();
  let secondTabWebhookReads = 0;
  const secondTabSockets = [];
  await secondTab.routeWebSocket(/\/api\/events$/, route => {
    secondTabSockets.push(route);
    route.connectToServer();
  });
  secondTab.on("request", request => {
    if (request.url().endsWith(giteaSettingsPath) && request.method() === "GET") secondTabWebhookReads++;
  });
  await secondTab.goto(`https://${appListen}/dashboard/projects/${id}?tab=webhooks`, { waitUntil: "domcontentloaded" });
  await secondTab.getByRole("heading", { name: "Fixture site", exact: true }).waitFor();
  const secondGiteaWebhook = secondTab.getByRole("region", { name: "Gitea webhook", exact: true });
  await secondGiteaWebhook.getByRole("button", { name: "Rotate secret", exact: true }).waitFor();
  const readsBeforeRecovery = secondTabWebhookReads;
  await secondTabSockets[0].close({ code: 1011, reason: "test interrupted connection" });
  await waitFor(() => secondTabSockets.length > 1, "second-tab WebSocket reconnect after interruption");
  await waitFor(() => secondTabWebhookReads > readsBeforeRecovery, "active settings refresh after reconnect");
  const initialSecondTabReads = secondTabWebhookReads;
  const giteaStatus = await page.evaluate(async path => await (await fetch(path)).json(), giteaSettingsPath);
  if (!giteaStatus.data.configured || "secret" in giteaStatus.data) throw new Error("Gitea settings did not hide its configured secret");
  async function sendGitea(secret, delivery) {
    const body = JSON.stringify({ ref: "refs/heads/browser-unmatched", after: "a".repeat(40), deleted: false });
    return httpsRequestStatus("127.0.0.1", 18440, `/webhooks/gitea/${id}`, "POST", body, { "Content-Type": "application/json", "X-Gitea-Delivery": delivery, "X-Gitea-Event": "push", "X-Gitea-Signature": createHmac("sha256", secret).update(body).digest("hex") });
  }
  await hookButton("Done").click();
  await hookButton("Reveal secret").waitFor({ state: "detached" });
  await reviewChange(hookButton("Rotate secret"), webhookWarning);
  if (await sendGitea(firstGiteaSecret, "browser-gitea-initial") !== 200) throw new Error("Cancelled rotation changed the Gitea secret");
  await interruptChange(hookButton("Rotate secret"), "Rotate secret", giteaSettingsPath, "Could not get a new webhook secret");
  if (await hookButton("Reveal secret").count()) throw new Error("Interrupted rotation exposed a secret");
  await confirmChange(hookButton("Rotate secret"), "Rotate secret");
  const rotatedGiteaSecret = await copyMaskedSecret();
  await waitFor(() => secondTabWebhookReads > initialSecondTabReads, "second-tab webhook settings refresh after rotation");
  if ((await secondTab.content()).includes(rotatedGiteaSecret) || await secondGiteaWebhook.getByRole("button", { name: "Reveal secret" }).count()) {
    throw new Error("webhook rotation secret was exposed in the second tab");
  }
  const secondGithub = secondTab.getByRole("region", { name: "GitHub webhook", exact: true });
  await githubWebhook.getByRole("button", { name: "Set up webhook" }).press("Enter");
  const staleSetup = page.getByRole("dialog");
  await staleSetup.waitFor();
  await confirmChange(secondGithub.getByRole("button", { name: "Set up webhook" }), "Create secret");
  await secondGithub.getByRole("button", { name: "Reveal secret" }).waitFor();
  const staleWarning = await staleSetup.innerText();
  if (!["GitHub", "another tab", "invalidates"].every(text => staleWarning.includes(text))) throw new Error("Stale setup lost the invalidation warning");
  await staleSetup.getByRole("button", { name: "Cancel" }).press("Enter");
  await githubWebhook.getByRole("button", { name: "Rotate secret" }).waitFor();
  if (await githubWebhook.getByRole("button", { name: "Reveal secret" }).count()) throw new Error("Another tab can reveal GitHub secret");
  await hookButton("Reveal secret").click();
  if (!(await giteaWebhook.innerText()).includes(rotatedGiteaSecret)) throw new Error("GitHub update replaced Gitea secret");
  // Return Chromium's foreground frame rate to the page driving the remaining actions.
  await secondTab.close();
  if (await sendGitea(firstGiteaSecret, "browser-gitea-old") !== 401) throw new Error("old Gitea secret still authenticated after rotation");
  if (await sendGitea(rotatedGiteaSecret, "browser-gitea-new") !== 200) throw new Error("rotated Gitea secret did not authenticate a push");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Fixture site", exact: true }).waitFor();
  await giteaWebhook.getByRole("button", { name: "Rotate secret", exact: true }).waitFor();
  if ((await page.content()).includes(rotatedGiteaSecret) || await hookButton("Reveal secret").count()) throw new Error("Gitea secret remained after dashboard reload");
  if (process.env.LIVE_UPDATES_ONLY === "true") {
    console.log("combined-binary live-update browser slice passed: socket recovery, second-tab webhook refresh, and secret isolation");
    throw focusedOutcomesComplete;
  }
  milestone("create branch deployment");
  await projectSection(page, "Overview");
  // A completion event may invalidate the initial read before its response arrives.
  const emptyJobs = { status: 200, contentType: "application/json", body: JSON.stringify({ code: "job.listed", message: "Jobs loaded.", data: [] }) };
  let showingEmptyHistory = true;
  let releaseJobHistory;
  const jobHistoryRequest = new Promise(resolveRequest => {
    page.route("**/api/deployments/*/jobs", async route => {
      if (route.request().method() === "GET" && releaseJobHistory) {
        const release = releaseJobHistory;
        releaseJobHistory = null;
        resolveRequest(route);
        await release;
        return;
      }
      if (showingEmptyHistory) return route.fulfill(emptyJobs);
      await route.continue();
    });
  });
  let finishJobHistory;
  releaseJobHistory = new Promise(resolveRelease => { finishJobHistory = resolveRelease; });
  await page.getByLabel("Deployment name").fill("Production site");
  const publicationRootResponse = await page.evaluate(async () => {
    const response = await fetch("/api/deployments/root");
    return { status: response.status, body: await response.json() };
  });
  if (publicationRootResponse.status !== 200 || publicationRootResponse.body.code !== "deployment.root_loaded" || publicationRootResponse.body.data.publicationRoot !== join(dir, "state.sqlite.publications")) throw new Error(`unexpected publication root outcome: ${JSON.stringify(publicationRootResponse)}`);
  const publishedPath = join(publicationRootResponse.body.data.publicationRoot, "production-site");
  await page.getByLabel("Publication folder").fill("../outside");
  await page.getByText("Enter a single folder name, not a path.").waitFor();
  await page.getByLabel("Publication folder").fill("production-site");
  const pathPreview = page.getByText(`Full path: ${publishedPath}`, { exact: true });
  await pathPreview.waitFor();
  await assertFitsViewport(page, "Desktop deployment creation", pathPreview);
  const picker = page.locator("form select");
  const createDeployment = page.getByRole("button", { name: "Create deployment" });
  await withMobileDark(page, async () => {
    await assertFitsViewport(page, "Mobile deployment creation", pathPreview);
    try { await page.locator('option[value="branch:feature/search"]').waitFor({ state: "attached" }); } catch {
      const options = await page.locator("form select").first().innerHTML();
      const cached = await page.evaluate(async projectID => (await (await fetch(`/api/projects/${projectID}/refs`)).json()).data, id);
      throw new Error(`deployment targets missing feature branch: ${options}; cached refs: ${JSON.stringify(cached)}`);
    }
    await picker.selectOption("commit");
    await page.getByLabel("Full commit ID").fill("abcdef");
    await page.getByText(/Enter all 40 hexadecimal/).waitFor();
    if (await createDeployment.isEnabled()) throw new Error("short commit ID enabled publication");
    await assertFitsViewport(page, "Commit validation");
  });
  await picker.selectOption("branch:feature/search");
  await page.getByText(/Creating a deployment queues publication/).waitFor();
  const deploymentResponse = page.waitForResponse(response => response.url().endsWith("/api/deployments") && response.request().method() === "POST");
  await createDeployment.press("Enter");
  const deploymentCreated = await deploymentResponse;
  if (deploymentCreated.status() !== 201) throw new Error(`deployment creation returned ${deploymentCreated.status()}: ${await deploymentCreated.text()}`);
  if (deploymentCreated.request().postDataJSON().publicationPath !== "production-site") throw new Error("dashboard did not submit the chosen publication folder");
  const createdDeployment = await deploymentCreated.json();
  if (createdDeployment.code !== "deployment.created" || createdDeployment.data.status !== "queued" || !createdDeployment.data.jobId) throw new Error(`deployment creation did not report queued acceptance: ${JSON.stringify(createdDeployment)}`);
  const deploymentID = createdDeployment.data.id;
  if (createdDeployment.data.publicationPath !== publishedPath) throw new Error(`creation returned a different publication path: ${JSON.stringify(createdDeployment)}`);
  await page.waitForURL(`**/dashboard/projects/${id}/deployments/${deploymentID}`);
  await page.getByRole("heading", { name: "Production site", exact: true }).waitFor();
  await page.getByText(`Publication path: ${publishedPath}`, { exact: true }).waitFor();
  const listedDeployment = await page.evaluate(async id => (await (await fetch("/api/deployments")).json()).data.find(item => item.id === id), deploymentID);
  if (listedDeployment?.publicationPath !== publishedPath) throw new Error(`deployment list returned a different publication path: ${JSON.stringify(listedDeployment)}`);
  if (await httpsRequestStatus("127.0.0.1", 18440, "/api/deployments", "GET") !== 401) throw new Error("deployment list was accessible without a session");
  if (await httpsRequestStatus("127.0.0.1", 18440, `/api/deployments/${deploymentID}/jobs`, "GET") !== 401) throw new Error("deployment history was accessible without a session");
  if (await httpsRequestStatus("127.0.0.1", 18440, `/api/deployments/${deploymentID}/deploy`, "POST", "{}", { Cookie: `__Host-deploy-manager-session=${sessionCookie}`, Origin: "https://attacker.example", "Content-Type": "application/json" }) !== 403) throw new Error("cross-origin deployment action was accepted");
  const delayedHistoryRoute = await jobHistoryRequest;
  const productionHistory = page.getByRole("region", { name: "Job history for Production site" });
  if (process.env.DEPLOYMENT_LIVE_ONLY !== "true") {
    await productionHistory.getByText("Loading history…", { exact: true }).waitFor();
    if (await productionHistory.getByText("No deployment history yet.", { exact: true }).count()) throw new Error("pending deployment history was shown as empty");
  }
  finishJobHistory();
  await delayedHistoryRoute.fulfill(emptyJobs);
  if (process.env.DEPLOYMENT_LIVE_ONLY !== "true") {
    await productionHistory.getByText("No deployment history yet.", { exact: true }).waitFor();
    if (await productionHistory.getByText("No deployment jobs recorded yet.", { exact: true }).count()) throw new Error("outdated deployment history empty message remained visible");
  }
  showingEmptyHistory = false;
  let failHistoryRoute;
  const failedHistoryRequest = new Promise(resolveRequest => { failHistoryRoute = resolveRequest; });
  if (process.env.DEPLOYMENT_LIVE_ONLY !== "true") {
    await page.route(`**/api/deployments/${deploymentID}/jobs`, async route => {
      await page.unroute(`**/api/deployments/${deploymentID}/jobs`);
      failHistoryRoute(route);
      await route.fulfill({ status: 500, contentType: "text/plain", body: "SENSITIVE JOB HISTORY ERROR" });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await failedHistoryRequest;
    await productionHistory.getByRole("alert").filter({ hasText: "Could not load deployment history" }).waitFor();
    if (await productionHistory.getByText("No deployment history yet.", { exact: true }).count()) throw new Error("failed history was shown as empty");
    if ((await productionHistory.innerText()).includes("SENSITIVE JOB HISTORY ERROR")) throw new Error("deployment history exposed an HTTP response body");
  }
  try {
  await waitFor(async () => {
      try {
        return (await readFile(join(publishedPath, "index.html"), "utf8")) === "<!doctype html><title>feature search</title>\n" && (await readFile(join(publishedPath, "asset.dat"), "utf8")) === "fixture hydrated LFS asset\n";
      } catch { return false; }
    }, "published deployment files");
  } catch (error) {
    if (error === focusedOutcomesComplete) throw error;
    const state = await page.evaluate(async id => ({ deployment: await (await fetch("/api/deployments")).text(), jobs: await (await fetch(`/api/deployments/${id}/jobs`)).text() }), deploymentID);
    throw new Error(`${error.message}; state: ${JSON.stringify(state)}`);
  }
  const completedOutcome = await page.evaluate(async id => {
    const [deployments, jobs] = await Promise.all([
      fetch("/api/deployments").then(response => response.json()),
      fetch(`/api/deployments/${id}/jobs`).then(response => response.json()).then(outcome => outcome.data)
    ]);
    return { deployment: deployments.data.find(item => item.id === id), job: jobs[0] };
  }, deploymentID);
  if (completedOutcome.deployment.liveCommit !== completedOutcome.job.commit || completedOutcome.job.status !== "succeeded") {
    throw new Error(`queue acceptance was confused with completed publication: ${JSON.stringify(completedOutcome)}`);
  }
  const safeFailure = await page.evaluate(async id => {
    const response = await fetch(`/api/deployments/${id}/target`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetKind: "branch", targetName: "not-cached" })
    });
    return { status: response.status, body: await response.json() };
  }, deploymentID);
  if (safeFailure.status !== 400 || safeFailure.body.code !== "git.target_unavailable" || safeFailure.body.data !== null ||
      /SENSITIVE|private|filesystem|repository path/i.test(safeFailure.body.message)) {
    throw new Error(`target failure was not a safe semantic outcome: ${JSON.stringify(safeFailure)}`);
  }
  if (process.env.DEPLOYMENT_OUTCOMES_ONLY) {
    console.log("combined-binary deployment acceptance, completion, and safe failure assertions passed");
    throw focusedOutcomesComplete;
  }
  const liveRelease = page.getByRole("region", { name: "Live release", exact: true });
  const latestAttempt = page.getByRole("region", { name: "Latest attempt", exact: true });
  await liveRelease.getByText("Live", { exact: true }).waitFor();
  await liveRelease.getByText(completedOutcome.job.commit).waitFor();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Production site", exact: true }).waitFor();
  await page.getByRole("link", { name: "Fixture site", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${id}`);
  await page.getByText(`Publication path: ${publishedPath}`, { exact: true }).waitFor();
  await page.getByRole("link", { name: "Production site", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${id}/deployments/${deploymentID}`);
  await page.goto(`https://${appListen}/dashboard/projects/${id}/deployments/missing-deployment`, { waitUntil: "domcontentloaded" });
  await page.getByText(/Deployment not found/i).waitFor();
  if (await page.getByRole("button", { name: "Deploy", exact: true }).count()) throw new Error("missing deployment exposed publication actions");
  await page.goto(`https://${appListen}/dashboard/projects/${ordinaryProject.id}/deployments/${deploymentID}`, { waitUntil: "domcontentloaded" });
  await page.getByText(/Deployment not found/i).waitFor();
  if (await page.getByRole("button", { name: "Deploy", exact: true }).count()) throw new Error("another project's deployment exposed its actions");
  const socketsBeforeDeploymentViews = dashboardSockets.length;
  await page.goto(`https://${appListen}/dashboard/projects/${id}/deployments/${deploymentID}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Production site", exact: true }).waitFor();
  await page.getByRole("link", { name: "Fixture site", exact: true }).click();
  await page.getByRole("link", { name: "Production site", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${id}/deployments/${deploymentID}`);
  const firstDirectoryIdentity = (await stat(publishedPath)).ino;
  milestone("event-driven deployment history without healthy polling");
  const jobReads = [];
  let lastJobReadAt = Date.now();
  page.on("request", request => {
    if (request.method() === "GET" && request.url().endsWith(`/api/deployments/${deploymentID}/jobs`)) {
      jobReads.push(request);
      lastJobReadAt = Date.now();
    }
  });
  await waitFor(() => Date.now() - lastJobReadAt >= 2200, "2.2-second idle interval without job polling");
  jobReads.length = 0;
  const deploymentViewSockets = dashboardSockets.slice(socketsBeforeDeploymentViews);
  if (deploymentViewSockets.filter(socket => !socket.isClosed()).length !== 1) {
    throw new Error(`expected one shared live-update socket for deployment views, opened=${deploymentViewSockets.length}, active=${deploymentViewSockets.filter(socket => !socket.isClosed()).length}, status=${JSON.stringify(dashboardSocketStatus.slice(socketsBeforeDeploymentViews))}`);
  }
  const historyBeforeDeploy = await page.evaluate(async id =>
    (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data.map(job => job.id), deploymentID);
  const deployRequest = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/deploy`) && response.request().method() === "POST");
  await confirmPublication(page, publishedPath, /branch/i);
  const deployAccepted = await deployRequest;
  if (deployAccepted.status() !== 202) throw new Error(`deployment action returned ${deployAccepted.status()}`);
  await waitFor(() => jobReads.length > 0, "WebSocket-triggered job history refresh");
  const stableHistory = page.getByRole("region", { name: "Job history for Production site" });
  const historyItems = stableHistory.locator("li");
  await waitFor(async () => await historyItems.count() > historyBeforeDeploy.length, "new deployment job in visible history");
  const latestJob = historyItems.first();
  await latestJob.getByText(/Succeeded|No changes/, { exact: false }).waitFor();
  if (await latestJob.getByText(/Already live at this commit|Published successfully/).count()) throw new Error("history rendered log contents before the request");
  await latestJob.getByRole("button", { name: /View log/i }).press("Enter");
  await latestJob.getByText(/Already live at this commit|Published successfully/).waitFor();
  await latestJob.getByRole("button", { name: "Hide log" }).press("Space");
  await latestJob.getByRole("button", { name: "View log" }).waitFor();
  if (deploymentViewSockets.filter(socket => !socket.isClosed()).length !== 1) throw new Error("views opened more than one active live-update socket");
  if (process.env.DEPLOYMENT_LIVE_ONLY === "true") {
    console.log("combined-binary live deployment browser slice passed: shared socket, committed/terminal updates, and no healthy polling");
    throw focusedOutcomesComplete;
  }
  const mainCommit = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/refs`)).json()).data.find(ref => ref.kind === "branch" && ref.name === "main").commit, id);
  const featureCommit = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/refs`)).json()).data.find(ref => ref.kind === "branch" && ref.name === "feature/search").commit, id);
  milestone("open rollback history");
  await page.getByRole("button", { name: "Rollback", exact: true }).press("Enter");
  const history = page.getByRole("region", { name: "Rollback history for Production site" });
  await history.getByText("Page 1", { exact: true }).waitFor();
  let releaseStaleHistory;
  let interceptStaleHistory;
  const staleHistoryGate = new Promise(resolveGate => { releaseStaleHistory = resolveGate; });
  const staleHistoryIntercepted = new Promise(resolveRoute => { interceptStaleHistory = resolveRoute; });
  const historyURL = `**/api/deployments/${deploymentID}/history?*`;
  await page.route(historyURL, async route => {
    const query = new URL(route.request().url()).searchParams.get("search");
    if (query !== mainCommit && query !== "obsolete-navigation") return route.continue();
    interceptStaleHistory(route);
    await staleHistoryGate;
    try {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(outcome("deployment.history_loaded", "Commit history loaded.", { commits: [], page: 1, hasMore: false }))
      });
    } catch {
      // The newer query or navigation may already have aborted this request.
    }
  });
  await history.getByLabel("Search commits").fill(mainCommit);
  await history.getByRole("button", { name: "Search", exact: true }).click();
  await staleHistoryIntercepted;
  const historySearch = history.getByLabel("Search commits");
  await historySearch.evaluate(input => { input.disabled = false; });
  await historySearch.fill(featureCommit);
  const currentHistoryResponse = page.waitForResponse(response =>
    response.url().includes(`/api/deployments/${deploymentID}/history?`) &&
    new URL(response.url()).searchParams.get("search") === featureCommit
  );
  await history.locator("form").evaluate(form => form.requestSubmit());
  if ((await currentHistoryResponse).status() !== 200) throw new Error("replacement rollback history search failed");
  await history.getByText(`Results for “${featureCommit}”`, { exact: true }).waitFor();
  releaseStaleHistory();
  await page.waitForTimeout(100);
  if (!(await history.getByText(`Results for “${featureCommit}”`, { exact: true }).count())) throw new Error("an obsolete rollback-history result replaced the current query");
  await page.unroute(historyURL);
  let releaseNavigationHistory;
  let interceptNavigationHistory;
  const navigationHistoryGate = new Promise(resolveGate => { releaseNavigationHistory = resolveGate; });
  const navigationHistoryIntercepted = new Promise(resolveRoute => { interceptNavigationHistory = resolveRoute; });
  await page.route(historyURL, async route => {
    if (new URL(route.request().url()).searchParams.get("search") !== "obsolete-navigation") return route.continue();
    interceptNavigationHistory(route);
    await navigationHistoryGate;
    try {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(outcome("deployment.history_loaded", "Commit history loaded.", { commits: [], page: 1, hasMore: false }))
      });
    } catch {
      // Navigation aborts the obsolete history request.
    }
  });
  await historySearch.evaluate(input => { input.disabled = false; });
  await historySearch.fill("obsolete-navigation");
  await history.locator("form").evaluate(form => form.requestSubmit());
  await navigationHistoryIntercepted;
  await page.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: "Projects", exact: true }).click();
  await page.waitForURL("**/dashboard/projects");
  releaseNavigationHistory();
  await page.waitForTimeout(100);
  if (await page.getByRole("region", { name: "Rollback history for Production site" }).count()) throw new Error("rollback history remained mounted after navigation");
  await page.unroute(historyURL);
  await page.goto(`https://${appListen}/dashboard/projects/${id}/deployments/${deploymentID}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Rollback", exact: true }).click();
  const reloadedHistory = page.getByRole("region", { name: "Rollback history for Production site" });
  await reloadedHistory.getByText("Page 1", { exact: true }).waitFor();
  for (const [commit, title] of [[mainCommit, "main"], [featureCommit, "feature search"]]) {
    milestone(`search rollback history: ${title}`);
    await history.getByLabel("Search commits").fill(commit);
    const searched = page.waitForResponse(response => response.url().includes(`/api/deployments/${deploymentID}/history?`));
    await history.getByRole("button", { name: "Search", exact: true }).click();
    if ((await searched).status() !== 200) throw new Error("rollback history search failed");
    milestone(`select rollback commit: ${title}`);
    const chooseCommit = history.getByRole("button", { name: `Roll back to ${commit.slice(0, 12)}`, exact: true });
    const desktop = page.viewportSize();
    await page.getByRole("button", { name: "Switch to dark theme" }).click();
    await page.setViewportSize({ width: 360, height: 740 });
    await chooseCommit.press("Enter");
    const review = page.getByRole("dialog", { name: /Roll back/ });
    await review.getByText(commit, { exact: true }).waitFor();
    if (!await review.evaluate(node => node.matches(":modal") && node.contains(document.activeElement))) throw new Error("rollback review did not receive modal focus");
    await assertFitsViewport(page, "Rollback review", review);
    await history.getByRole("radio", { name: /Temporary rollback/ }).waitFor();
    // Cancellation must not publish; the next confirmation uses the full ID.
    await page.keyboard.press("Escape");
    await review.waitFor({ state: "detached" });
    await waitFor(() => chooseCommit.evaluateAll(buttons => buttons.includes(document.activeElement)), "rollback focus restoration");
    await chooseCommit.press("Enter");
    await review.waitFor();
    await page.setViewportSize(desktop);
    if (title === "main") {
      const rollbackURL = `**/api/deployments/${deploymentID}/rollback`;
      for (const [label, body] of [["malformed JSON", "{RAW_ROLLBACK_ERROR"], ["null response", "null"], ["missing job ID", "{}"], ["non-string job ID", '{"jobId":42}'], ["blank job ID", '{"jobId":"   "}']]) {
        milestone(`reject rollback acceptance: ${label}`);
        await page.route(rollbackURL, route => route.fulfill({ status: 202, contentType: "application/json", body }));
        try {
          const [invalidResponse] = await Promise.all([
            page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/rollback`)),
            review.getByRole("button", { name: "Confirm temporary rollback", exact: true }).click()
          ]);
          if (invalidResponse.status() !== 202) throw new Error("invalid rollback acceptance fixture did not run");
          const rollbackAlert = history.getByRole("alert");
          await rollbackAlert.waitFor();
          if (!(await rollbackAlert.innerText()).includes("Could not confirm")) throw new Error(`${label} did not show an uncertain rollback outcome`);
          if (await history.getByRole("status").filter({ hasText: /Rollback to .* queued/ }).count()) throw new Error(`${label} incorrectly showed rollback queued`);
          if (await history.getByRole("button", { name: "Confirm temporary rollback", exact: true }).isDisabled()) throw new Error(`${label} left rollback controls disabled`);
          if ((await history.innerText()).includes("RAW_ROLLBACK_ERROR")) throw new Error("rollback exposed a malformed HTTP response body");
        } finally {
          await page.unroute(rollbackURL);
        }
      }
    }
    const rollbackResponse = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/rollback`));
    milestone(`confirm rollback: ${title}`);
    await history.getByRole("button", { name: "Confirm temporary rollback", exact: true }).click();
    const accepted = await rollbackResponse;
    if (accepted.status() !== 202 || accepted.request().postDataJSON().commit !== commit) throw new Error("rollback did not use the full selected commit ID");
    // Headers alone do not prove that the browser completed this request.
    // Keep the response body/job assertion bounded to catch unread responses.
    const rollbackJob = (await withDeadline(accepted.json(), "rollback acceptance response body")).data;
    await waitFor(async () => {
      const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, deploymentID);
      return jobs.find(job => job.id === rollbackJob.jobId)?.status === "succeeded";
    }, "recorded rollback completion");
    await waitFor(async () => (await readFile(join(publishedPath, "index.html"), "utf8")) === `<!doctype html><title>${title}</title>\n`, "dashboard rollback publication");
    if (title === "feature search" && (await readFile(join(publishedPath, "asset.dat"), "utf8")) !== "fixture hydrated LFS asset\n") throw new Error("rollback did not recreate LFS content");
    const state = await page.evaluate(async id => (await (await fetch("/api/deployments")).json()).data.find(item => item.id === id), deploymentID);
    if (state.targetKind !== "branch" || state.targetName !== "feature/search" || state.liveCommit !== commit) throw new Error("temporary rollback changed the branch target");
    await page.getByRole("button", { name: "Switch to light theme" }).click();
  }
  milestone("confirm permanent rollback behavior");
  await history.getByLabel("Search commits").fill("");
  const fullHistory = page.waitForResponse(response => response.url().includes(`/api/deployments/${deploymentID}/history?`));
  await history.getByRole("button", { name: "Search", exact: true }).press("Enter");
  if ((await fullHistory).status() !== 200) throw new Error("could not reload rollback history");
  await history.getByRole("button", { name: `Roll back to ${mainCommit.slice(0, 12)}`, exact: true }).click();
  await history.getByRole("radio", { name: /Permanent rollback/ }).check();
  await history.getByText(/The pause remains even if the rollback fails/).waitFor();
  const permanentResponse = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/rollback`));
  await history.getByRole("button", { name: "Confirm permanent rollback", exact: true }).click();
  const permanent = await permanentResponse;
  const permanentRequest = permanent.request().postDataJSON();
  if (permanent.status() !== 202 || permanentRequest.commit !== mainCommit || permanentRequest.permanent !== true) {
    throw new Error("permanent rollback did not send the selected commit and pause choice");
  }
  const permanentJob = (await withDeadline(permanent.json(), "permanent rollback acceptance response body")).data;
  await waitFor(async () => {
    const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, deploymentID);
    return jobs.find(job => job.id === permanentJob.jobId)?.status === "succeeded";
  }, "permanent rollback completion");
  const permanentlyPaused = await page.evaluate(async id => (await (await fetch("/api/deployments")).json()).data.find(item => item.id === id), deploymentID);
  if (!permanentlyPaused.automationPaused || permanentlyPaused.targetKind !== "branch" || permanentlyPaused.targetName !== "feature/search" || permanentlyPaused.liveCommit !== mainCommit) {
    throw new Error("permanent rollback changed its branch target or failed to pause automation");
  }
  milestone("resume after permanent rollback");
  const resumeResponse = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/resume`));
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  const permanentResume = await resumeResponse;
  if (permanentResume.status() !== 202) throw new Error("could not resume after permanent rollback");
  const resumedJob = (await permanentResume.json()).data;
  await waitFor(async () => {
    const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, deploymentID);
    return jobs.find(job => job.id === resumedJob.jobId)?.status === "succeeded";
  }, "deployment after permanent rollback resume");
  milestone("change branch target and deploy no-op");
  await liveRelease.getByText(featureCommit).waitFor();
  await page.getByRole("button", { name: "Rollback", exact: true }).click();
  await page.getByLabel("Target for Production site").selectOption("branch:main");
  await page.getByText(/Changing the target queues a one-off publication/).waitFor();
  await page.getByText("From: branch:feature/search", { exact: true }).waitFor();
  await page.getByText("To: branch:main", { exact: true }).waitFor();
  await assertFitsViewport(page, "Desktop target change");
  await withMobileDark(page, async () => {
    await assertFitsViewport(page, "Mobile target change", liveRelease);
    await assertFitsViewport(page, "Live commit", liveRelease.getByText(featureCommit));
  });
  const targetUpdate = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/target`));
  await page.getByRole("button", { name: "Change target" }).press("Enter");
  if ((await targetUpdate).status() !== 202) throw new Error("changing the deployment branch did not queue publication");
  await waitFor(async () => {
    try { return (await readFile(join(publishedPath, "index.html"), "utf8")) === "<!doctype html><title>main</title>\n"; } catch { return false; }
  }, "replacement publication files");
  // The filesystem switches before the dashboard refreshes the deployment.
  // Wait for that refresh so it cannot invalidate the next Deploy review.
  await liveRelease.getByText(mainCommit).waitFor();
  if ((await stat(publishedPath)).ino === firstDirectoryIdentity) throw new Error("replacement did not switch the live directory");
  const productionCard = page.getByRole("main");
  const beforeUnchanged = (await stat(publishedPath)).ino;
  await confirmPublication(page, publishedPath, /unchanged/i);
  await waitForNoopHistory(page, deploymentID, productionCard);
  await latestAttempt.getByText("No changes", { exact: true }).waitFor();
  if ((await stat(publishedPath)).ino !== beforeUnchanged) throw new Error("ordinary Deploy recreated unchanged files");
  const unchangedOverview = await page.context().newPage();
  await unchangedOverview.goto(`https://${appListen}/dashboard/projects`);
  for (const name of ["Grid view", "List view"]) {
    await unchangedOverview.getByRole("button", { name }).click();
    await unchangedOverview.getByText("Latest: No changes", { exact: true }).first().waitFor();
    await unchangedOverview.getByText(mainCommit.slice(0, 7), { exact: true }).first().waitFor();
  }
  const lastJob = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data[0], deploymentID);
  await unchangedOverview.getByRole("link", { name: "View log", exact: true }).click();
  await unchangedOverview.waitForURL(`**/dashboard/projects/${id}/deployments/${deploymentID}?job=${lastJob.id}`);
  await unchangedOverview.locator("pre").filter({ hasText: lastJob.log }).waitFor();
  await unchangedOverview.close();

  await productionCard.getByText("Automatic deployment enabled", { exact: true }).waitFor();
  milestone("pause failure: intercept request");
  const pauseFailureGate = new Promise(resolveGate => { releasePauseFailure = resolveGate; });
  const pauseURL = `**/api/deployments/${deploymentID}/pause`;
  await page.route(pauseURL, async route => {
    milestone("pause failure: request intercepted");
    await pauseFailureGate;
    await route.fulfill({ status: 500, contentType: "text/plain", body: "SENSITIVE PAUSE ERROR" });
  });
  const rejectedPause = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/pause`));
  milestone("pause failure: click Pause");
  await productionCard.getByRole("button", { name: "Pause", exact: true }).click();
  milestone("pause failure: assert disabled and release request");
  if (!(await productionCard.getByRole("button", { name: "Pause", exact: true }).isDisabled())) throw new Error("Pause stayed enabled during its request");
  releasePauseFailure();
  if ((await rejectedPause).status() !== 500) throw new Error("Pause failure fixture did not run");
  await page.getByRole("alert").waitFor();
  await productionCard.getByText("Automatic deployment enabled", { exact: true }).waitFor();
  if ((await page.locator("body").innerText()).includes("SENSITIVE PAUSE ERROR")) throw new Error("Pause exposed an HTTP response body");
  await page.unroute(pauseURL);
  milestone("pause, reload, manual deploy, resume");
  const pausedResponse = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/pause`));
  await productionCard.getByRole("button", { name: "Pause", exact: true }).click();
  const paused = await pausedResponse;
  if (!paused.ok() || (await paused.json()).data.automationPaused !== true) throw new Error("Pause did not persist automation state");
  await productionCard.getByText("Automatic deployment paused", { exact: true }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "Production site", exact: true }).waitFor();
  await productionCard.getByText("Automatic deployment paused", { exact: true }).waitFor();
  const wide = page.viewportSize();
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await page.setViewportSize({ width: 360, height: 740 });
  const publishButton = page.getByRole("button", { name: "Deploy", exact: true });
  await publishButton.press("Enter");
  const publicationReview = page.getByRole("dialog");
  await publicationReview.waitFor();
  await assertModalDialog(publicationReview);
  await assertFitsViewport(page, "Deployment review", page.getByRole("dialog"));
  await page.keyboard.press("Escape");
  await publicationReview.waitFor({ state: "hidden" });
  if (!(await publishButton.evaluate(node => node === document.activeElement))) throw new Error("cancelled publication did not restore focus");
  await page.setViewportSize(wide);
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  const manualWhilePaused = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/deploy`));
  await confirmPublication(page, publishedPath, /paused/i);
  if ((await manualWhilePaused).status() !== 202) throw new Error("manual Deploy was blocked while paused");
  await waitForNoopHistory(page, deploymentID, productionCard);
  const stillPaused = await page.evaluate(async id => (await (await fetch("/api/deployments")).json()).data.find(item => item.id === id).automationPaused, deploymentID);
  if (!stillPaused) throw new Error("manual Deploy cleared automation pause");
  await page.getByRole("link", { name: "Fixture site", exact: true }).click();
  const productionLink = page.getByRole("link", { name: "Production site", exact: true });
  const productionRow = page.getByRole("listitem").filter({ has: productionLink });
  await productionRow.getByText(/paused/i).waitFor();
  await productionLink.press("Enter");
  await page.waitForURL(`**/dashboard/projects/${id}/deployments/${deploymentID}`);
  const resumedResponse = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/resume`));
  await productionCard.getByRole("button", { name: "Resume", exact: true }).click();
  const resumed = await resumedResponse;
  const resumeBody = (await resumed.json()).data;
  if (resumed.status() !== 202 || resumeBody.automationPaused !== false || !resumeBody.jobId || resumeBody.status !== "queued") throw new Error("Resume did not enable automation and queue deployment");
  await productionCard.getByText("Automatic deployment enabled", { exact: true }).waitFor();

  // Keep the reload matrix out of the live-update handshake burst above.
  await assertDashboardAlignment(page.context());
  if (process.env.LIFECYCLE_OUTCOMES_ONLY === "true") {
    milestone("move and delete the lifecycle deployment");
    const movedPath = join(publicationRootResponse.body.data.publicationRoot, "lifecycle-moved");
    await productionCard.getByRole("button", { name: /Move publication/i }).click();
    await productionCard.getByLabel(/Publication folder/i).fill("lifecycle-moved");
    await productionCard.getByRole("button", { name: /Review move/i }).click();
    const moveReview = productionCard.getByRole("dialog", { name: /move/i });
    await moveReview.waitFor();
    const moveResponse = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/move`));
    await moveReview.getByRole("button", { name: /Confirm move/i }).click();
    if ((await moveResponse).status() !== 200) throw new Error("publication move did not complete");
    await productionCard.getByText(`Publication path: ${movedPath}`, { exact: true }).waitFor();
    await productionCard.getByRole("button", { name: "Delete deployment", exact: true }).click();
    await productionCard.getByText(/Delete “Production site” and remove its published files/).waitFor();
    const deploymentDelete = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/delete`));
    await page.getByRole("dialog").getByRole("button", { name: "Delete deployment", exact: true }).click();
    if ((await deploymentDelete).status() !== 200) throw new Error("deployment deletion did not complete");
    await page.waitForURL(`**/dashboard/projects/${id}`);
    await waitFor(async () => {
      try {
        await stat(movedPath);
        return false;
      } catch (error) {
        if (error.code === "ENOENT") return true;
        throw error;
      }
    }, "moved publication cleanup after deletion");
    await projectSection(page, "Settings");
    await page.getByRole("button", { name: "Delete project", exact: true }).click();
    const projectDelete = page.waitForResponse(response => response.url().endsWith(`/api/projects/${id}/delete`));
    await page.getByRole("button", { name: "Confirm delete", exact: true }).click();
    if ((await projectDelete).status() !== 200) throw new Error("project deletion did not complete");
    console.log("combined-binary lifecycle browser slice passed: rollback history, stale-query/navigation suppression, pause/resume, publication move, and deployment/project deletion");
    throw focusedOutcomesComplete;
  }

  await page.getByRole("link", { name: "Fixture site", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${id}`);
  const initialTimestamp = await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id).lastFetched, id);
  const search = page.getByLabel("Search branches and tags");
  await search.fill("feature/search");
  await featureRef.waitFor();
  if (await page.getByText("v1.0", { exact: true }).count()) throw new Error("branch search left a non-matching tag visible");
  await search.fill("v1.0");
  await page.getByText("v1.0", { exact: true }).waitFor();
  if (await featureRef.count()) throw new Error("tag search left a non-matching branch visible");
  await search.fill("");

  milestone("create tag deployment and hard re-deploy");
  await page.getByLabel("Deployment name").fill("Tag release");
  await page.getByLabel("Publication folder").fill("tag-release");
  await page.locator("form select").selectOption("tag:v1.0");
  const tagDeploymentResponse = page.waitForResponse(response => response.url().endsWith("/api/deployments") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Create deployment" }).click();
  const tagCreated = await tagDeploymentResponse;
  if (tagCreated.status() !== 201) throw new Error(`tag deployment creation returned ${tagCreated.status()}: ${await tagCreated.text()}`);
  const tagDeployment = (await tagCreated.json()).data;
  await page.waitForURL(`**/dashboard/projects/${id}/deployments/${tagDeployment.id}`);
  const tagPath = join(publicationRootResponse.body.data.publicationRoot, "tag-release");
  if (tagDeployment.publicationPath !== tagPath) throw new Error(`tag deployment returned a different publication path: ${JSON.stringify(tagDeployment)}`);
  await waitFor(async () => {
    try { return (await readFile(join(tagPath, "index.html"), "utf8")) === "<!doctype html><title>feature search</title>\n"; } catch { return false; }
  }, "tag-target publication from the dashboard");
  const tagCard = page.getByRole("main");
  if (await tagCard.getByRole("button", { name: /^(Pause|Resume|Rollback)$/ }).count()) throw new Error("tag deployment showed branch-only automation controls");
  const tagIdentity = (await stat(tagPath)).ino;
  const hardRedeployResponse = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${tagDeployment.id}/hard-redeploy`));
  await confirmPublication(page, tagPath, /(?=.*tag)(?=.*unchanged)/is, "Hard re-deploy");
  const hardRedeploy = await hardRedeployResponse;
  if (hardRedeploy.status() !== 202) throw new Error("dashboard Hard re-deploy was not queued");
  const hardJob = (await hardRedeploy.json()).data.jobId;
  await waitFor(async () => {
    const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, tagDeployment.id);
    return jobs[0]?.id === hardJob && jobs[0].status === "succeeded" && (await stat(tagPath)).ino !== tagIdentity;
  }, "dashboard Hard re-deploy to recreate the tag publication");

  milestone("search mixed project destinations in grid and list views");
  const overview = await page.context().newPage();
  await overview.goto(`https://${appListen}/dashboard/projects`);
  const query = overview.getByRole("searchbox", { name: "Search projects" });
  await query.waitFor({ timeout: 5000 });
  await overview.keyboard.press("/");
  await overview.keyboard.type("main/");
  if (await query.inputValue() !== "main/") throw new Error("Project search shortcut failed");
  await overview.keyboard.press("Backspace");
  const filter = overview.getByLabel("Filter by status");
  await filter.selectOption({ label: "Live" });
  const destination = overview.getByRole("link", { name: "Production site", exact: true });
  await destination.waitFor();
  await overview.getByRole("button", { name: "List view" }).press("Enter");
  await overview.setViewportSize({ width: 360, height: 800 });
  await overview.getByRole("button", { name: "Switch to dark theme" }).click();
  await filter.selectOption({ label: "Paused" });
  await overview.getByText("No matching projects").waitFor();
  await overview.getByRole("button", { name: "Clear filters" }).click();
  await destination.waitFor();
  await assertFitsViewport(overview, "Projects");
  await overview.getByRole("button", { name: "Switch to light theme" }).click();
  await overview.getByRole("link", { name: "Tag release", exact: true }).press("Enter");
  await overview.waitForURL(`**/dashboard/projects/${id}/deployments/${tagDeployment.id}`);
  await overview.goto(`https://${appListen}/dashboard/projects`);
  await destination.waitFor();
  await filter.selectOption({ label: "Failed" });
  await overview.getByText("No matching projects").waitFor();

  await page.getByRole("link", { name: "Fixture site", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${id}`);
  await page.getByRole("button", { name: "Switch to dark theme" }).press("Enter");
  const tagLink = page.getByRole("link", { name: "Tag release", exact: true });
  const tagRow = page.getByRole("listitem").filter({ has: tagLink });
  await tagRow.getByText("Live", { exact: true }).waitFor();
  await productionRow.getByText("Live", { exact: true }).waitFor();
  const tagDetails = tagRow.locator("details").filter({ hasText: "Latest job" });
  const productionDetails = productionRow.locator("details").filter({ hasText: "Latest job" });
  async function assertDisclosure(tagOpen) {
    if (await tagDetails.evaluate(node => node.open) !== tagOpen || await productionDetails.evaluate(node => node.open))
      throw new Error(`Expected tag disclosure ${tagOpen ? "open" : "closed"} and production closed`);
  }
  await assertDisclosure(false);
  await tagRow.getByText("Latest job", { exact: true }).press("Enter");
  await tagRow.getByText(/succeeded/i).waitFor();
  await assertDisclosure(true);
  const tagLog = await tagDetails.getByRole("link", { name: "View log" }).getAttribute("href");
  if (tagLog !== `/dashboard/projects/${id}/deployments/${tagDeployment.id}?job=${hardJob}`)
    throw new Error("Tag summary linked to a different deployment attempt");
  for (const [row, link, destination, path, target, commit] of [
    [productionRow, productionLink, deploymentID, publishedPath, "main", mainCommit],
    [tagRow, tagLink, tagDeployment.id, tagPath, "v1.0", featureCommit]
  ]) {
    if (await link.getAttribute("href") !== `/dashboard/projects/${id}/deployments/${destination}`) throw new Error(`incorrect deployment link for ${target}`);
    const summary = await row.innerText();
    for (const value of [path, target, commit.slice(0, 7)]) {
      if (!summary.includes(value)) throw new Error(`missing ${value} from ${summary}`);
    }
  }
  milestone("project history across deployment destinations");
  async function checkHistoryLayout(label) {
    for (const theme of ["dark", "light"]) {
      if (theme === "light") await page.getByRole("button", { name: "Switch to light theme" }).press("Enter");
      for (const width of [1280, 360]) {
        await page.setViewportSize({ width, height: 800 });
        if (await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme) !== theme)
          throw new Error(`Wrong History theme at ${width}px`);
        await assertFitsViewport(page, label);
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  await checkPopulatedHistory();
  async function checkPopulatedHistory() {
    await page.route("**/api/activity?*", route => route.fulfill({ status: 503, body: "PRIVATE_HISTORY_ERROR" }), { times: 1 });
    await projectSection(page, "History");
    const retryHistory = page.getByRole("button", { name: "Retry", exact: true });
    await retryHistory.waitFor();
    await checkHistoryLayout("History failure");
    if ((await page.getByRole("main").innerText()).includes("PRIVATE_HISTORY_ERROR")) throw new Error("History disclosed a server error");
    await page.getByRole("button", { name: "Switch to dark theme" }).press("Enter");
    await retryHistory.press("Enter");
    const projectHistory = page.getByRole("list", { name: "Activity" });
    for (const [name, destination, commit] of [["Tag release", tagDeployment.id, featureCommit], ["Production site", deploymentID, mainCommit]]) {
      const link = projectHistory.getByRole("link", { name }).first();
      if (await link.getAttribute("href") !== `/dashboard/projects/${id}/deployments/${destination}`) throw new Error(`History lost the destination for ${name}`);
      const entry = await projectHistory.getByRole("listitem").filter({ hasText: name }).first().innerText();
      if (!entry.includes(`Live commit: ${commit}`)) throw new Error(`History lost the live release for ${name}`);
    }
    const historical = projectHistory.getByRole("listitem")
      .filter({ hasText: "Production site" }).filter({ hasText: `Job commit: ${featureCommit}` }).first();
    if (!(await historical.innerText()).includes(`Live commit: ${mainCommit}`))
      throw new Error("History confused the attempted commit with the current release");
    await historical.getByRole("button", { name: "View log" }).press("Enter");
    await projectHistory.locator("pre").waitFor();
    await checkHistoryLayout("Project job log");
    await projectHistory.getByRole("link", { name: "Production site" }).first().press("Enter");
    await page.waitForURL(`**/dashboard/projects/${id}/deployments/${deploymentID}`);
    await page.goBack();
    await currentSection(page, "History");
    await projectHistory.waitFor();
    await projectSection(page, "Overview");
  }
  await assertProjectLayout(page);
  milestone("refresh success and failure retention");
  const refreshButton = page.getByRole("button", { name: "Refresh branches and tags", exact: true });
  const refreshResponse = page.waitForResponse(response => response.url().endsWith(`/api/projects/${id}/refresh`));
  await refreshButton.click();
  const refreshed = await refreshResponse;
  if (refreshed.status() !== 200 || (await refreshed.json()).code !== "project.refreshed") throw new Error(`successful refresh did not return project.refreshed (${refreshed.status()})`);
  await featureRef.waitFor();
  const refreshedTimestamp = await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id).lastFetched, id);
  if (!refreshedTimestamp || refreshedTimestamp === initialTimestamp) throw new Error("successful refresh did not update the last-fetch timestamp");

  await page.route("**/api/projects", async route => {
    if (route.request().method() === "GET" && new URL(route.request().url()).pathname === "/api/projects") {
      await route.fulfill({ status: 500, contentType: "text/plain", body: "SENSITIVE INTERNAL RESPONSE DETAIL" });
      return;
    }
    await route.continue();
  });
  const failedReload = page.waitForResponse(response => response.url().endsWith("/api/projects") && response.request().method() === "GET" && response.status() === 500);
  const refreshWithFailedListReload = page.waitForResponse(response => response.url().endsWith(`/api/projects/${id}/refresh`));
  await page.getByRole("button", { name: "Refresh branches and tags", exact: true }).click();
  const refreshedBeforeReloadFailure = await refreshWithFailedListReload;
  if (refreshedBeforeReloadFailure.status() !== 200) throw new Error(`refresh before failed list reload returned ${refreshedBeforeReloadFailure.status()}`);
  await failedReload;
  await page.locator('[role="alert"]').filter({ hasText: "The request could not be completed. Try again." }).first().waitFor({ timeout: 5000 });
  if (await page.getByText(/Your current branches and tags are still shown/).count()) throw new Error("successful target refresh incorrectly showed a refresh-failure warning");
  await page.getByText("Fixture site", { exact: true }).waitFor();
  await featureRef.waitFor();
  if ((await page.locator("body").innerText()).includes("SENSITIVE INTERNAL RESPONSE DETAIL")) throw new Error("dashboard exposed an HTTP response body");
  await page.unroute("**/api/projects");
  const timestampAfterReloadFailure = await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id).lastFetched, id);
  if (!timestampAfterReloadFailure || timestampAfterReloadFailure === refreshedTimestamp) throw new Error("server did not record the successful refresh before the failed list reload");

  const failFixture = await httpsRequestStatus("127.0.0.1", 18441, "/__fixture/fail", "POST");
  if (failFixture !== 204) throw new Error(`fixture fail control returned ${failFixture}`);
  const cachedRefs = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/refs`)).json()).data, id);
  const failedRefreshResponse = page.waitForResponse(response => response.url().endsWith(`/api/projects/${id}/refresh`));
  await page.getByRole("button", { name: "Refresh branches and tags", exact: true }).click();
  const failedRefresh = await failedRefreshResponse;
  if (failedRefresh.status() !== 502 || (await failedRefresh.json()).code !== "operation.upstream_failed") throw new Error(`failed refresh did not return an actionable upstream outcome (${failedRefresh.status()})`);
  await page.getByText(/Your current branches and tags are still shown/).first().waitFor();
  const retainedRefs = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/refs`)).json()).data, id);
  if (JSON.stringify(retainedRefs) !== JSON.stringify(cachedRefs)) throw new Error("failed refresh changed the cached refs");
  const failedTimestamp = await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id).lastFetched, id);
  if (failedTimestamp !== timestampAfterReloadFailure) throw new Error("failed refresh changed last successful fetch time");

  milestone("failed branch deploy preserves the live release across reconnect");
  await page.getByRole("link", { name: "Production site", exact: true }).click();
  await liveRelease.getByText(mainCommit).waitFor();
  const observer = await context.newPage();
  const connections = [];
  let dropEvents = false;
  await observer.routeWebSocket(/\/api\/events$/, route => {
    connections.push(route);
    const server = route.connectToServer();
    server.onMessage(message => { if (!dropEvents) route.send(message); });
  });
  await observer.goto(page.url(), { waitUntil: "domcontentloaded" });
  const observedLive = observer.getByRole("region", { name: "Live release", exact: true });
  const observedAttempt = observer.getByRole("region", { name: "Latest attempt", exact: true });
  await observedLive.getByText(mainCommit).waitFor();
  await observedAttempt.getByText("No changes", { exact: true }).waitFor();
  await waitFor(() => connections.length > 0, "observer connection");
  dropEvents = true;
  await confirmPublication(page, publishedPath, /branch/i);
  await latestAttempt.getByText("Failed", { exact: true }).waitFor();
  await liveRelease.getByText(mainCommit).waitFor();
  await overview.bringToFront();
  await destination.waitFor();
  await overview.getByText(new RegExp(mainCommit.slice(0, 7))).first().waitFor();
  await filter.selectOption({ label: "Live" });
  await destination.waitFor();
  await overview.close();
  if (await observedAttempt.getByText("Failed", { exact: true }).count()) throw new Error("observer did not miss the failed attempt");
  const disconnectedCount = connections.length;
  dropEvents = false;
  await connections.at(-1).close({ code: 1011, reason: "missed deployment update" });
  await waitFor(() => connections.length > disconnectedCount, "deployment overview reconnect");
  await observedAttempt.getByText("Failed", { exact: true }).waitFor();
  await observedLive.getByText(mainCommit).waitFor();
  await observer.close();

  milestone("failed permanent rollback preserves live files and pause after reload");
  // The UI confirmation was exercised above. Queue against the offline fixture
  // independently so the reload must recover the failed job without local state.
  const failedRollbackId = await page.evaluate(async ({ deploymentID, mainCommit }) => {
    const response = await fetch(`/api/deployments/${deploymentID}/rollback`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commit: mainCommit, permanent: true })
    });
    if (response.status !== 202) throw new Error(`rollback request returned ${response.status}`);
    return (await response.json()).data.jobId;
  }, { deploymentID, mainCommit });
  await waitFor(async () => {
    const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, deploymentID);
    return jobs[0]?.id === failedRollbackId && jobs[0].status === "failed";
  }, "rollback failure while upstream offline");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByText("Automatic deployment paused", { exact: true }).waitFor();
  await liveRelease.getByText(mainCommit).waitFor();
  await latestJob.getByText("Failed", { exact: true }).waitFor();
  await latestJob.getByRole("button", { name: "View log" }).click();
  await latestJob.locator("pre").filter({ hasText: /current live files were kept/i }).waitFor();

  milestone("create SSH key, approve host, create SSH project");
  await page.getByRole("link", { name: "Repository keys", exact: true }).click();
  await page.waitForURL("**/dashboard/keys");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Repository keys" }).waitFor();
  if (await page.getByRole("heading", { name: "Add a repository" }).count()) throw new Error("key management remains on the project list");
  await page.getByRole("button", { name: "Generate key" }).click();
  await page.getByLabel("Key name").fill("SSH browser key");
  await page.getByRole("button", { name: "Create Ed25519 key" }).click();
  await page.getByText("SSH browser key", { exact: true }).waitFor();
  const generatedKey = page.locator("li").filter({ hasText: "SSH browser key" });
  await generatedKey.getByText("0 projects", { exact: true }).waitFor();
  if (!(await generatedKey.locator("code").innerText()).startsWith("ssh-ed25519 ") || !(await generatedKey.getByText(/SHA256:/).count())) throw new Error("public key or fingerprint is missing from the key page");
  const sshKeyId = await page.evaluate(async () => (await (await fetch("/api/repository-keys")).json()).data.find(key => key.name === "SSH browser key").id);
  const importedPrivateKey = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  await page.getByRole("button", { name: "Import key" }).click();
  await page.getByLabel("Name for imported key").fill("Imported browser key");
  await page.getByLabel("Private key").fill(importedPrivateKey);
  await page.getByRole("button", { name: "Import private key" }).click();
  await page.getByText("Imported browser key", { exact: true }).waitFor();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByText("Imported browser key", { exact: true }).waitFor();
  if ((await page.locator("body").innerText()).includes(importedPrivateKey) || (await page.content()).includes(importedPrivateKey)) throw new Error("private key material was displayed after import");
  const importedKey = page.locator("li").filter({ hasText: "Imported browser key" });
  await importedKey.getByRole("button", { name: "Remove key" }).click();
  await page.getByRole("dialog").getByText("Imported browser key").waitFor();
  await page.keyboard.press("Escape");
  await importedKey.getByRole("button", { name: "Remove key" }).press("Enter");
  await page.getByRole("dialog").getByRole("button", { name: "Remove key" }).click();
  await page.getByText("Imported browser key", { exact: true }).waitFor({ state: "detached" });
  trace("SSH key create/import/remove complete");
  await page.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: "Projects", exact: true }).click();
  await page.waitForURL("**/dashboard/projects");
  await addProject.press("Enter");
  await page.getByLabel("Project name").fill("SSH fixture site");
  await page.getByLabel("Repository URL").fill("ssh://git@127.0.0.1:18442/repo.git");
  await page.getByLabel("SSH key").selectOption(sshKeyId);
  const blockedCreateResponse = page.waitForResponse(response => response.url().endsWith("/api/projects") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Add repository" }).click();
  const blockedCreate = await blockedCreateResponse;
  if (blockedCreate.status() !== 409) throw new Error(`unknown SSH host was not blocked (${blockedCreate.status()})`);
  trace("unapproved SSH project creation blocked");
  let implicitRetries = 0;
  const countRetries = request => {
    if (request.method() === "POST" && request.url().endsWith("/api/projects")) implicitRetries++;
  };
  page.on("request", countRetries);
  await page.getByRole("dialog", { name: "Verify this SSH host" }).getByRole("button", { name: "Cancel", exact: true }).click();
  await creation.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("link", { name: "SSH hosts", exact: true }).click();
  await page.waitForURL("**/dashboard/ssh-hosts");
  let failHostRead;
  const pendingHostRead = new Promise(resolve => { failHostRead = resolve; });
  await page.route("**/api/ssh-hosts", async route => {
    await pendingHostRead;
    await route.fulfill({ status: 500, contentType: "text/plain", body: "PRIVATE HOST FAILURE" });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  const hostTrust = page.getByRole("main").filter({ has: page.getByRole("heading", { name: "SSH host keys" }) });
  try {
    await hostTrust.getByText(/Loading SSH/).waitFor();
  } finally {
    failHostRead();
  }
  await hostTrust.getByRole("alert").waitFor();
  if (await hostTrust.getByText(/PRIVATE HOST FAILURE|No SSH host warnings/).count()) throw new Error("failed host list exposed raw error or false empty state");
  await page.unroute("**/api/ssh-hosts");
  await page.reload({ waitUntil: "domcontentloaded" });
  await hostTrust.getByText(/SHA256:/).waitFor();
  if (!(await hostTrust.getByText(/Verify this fingerprint independently before approving it/).count())) throw new Error("host approval lacks independent verification warning");
  if (!(await hostTrust.getByText(/127\.0\.0\.1:18442/).count())) throw new Error("host warning lost host and port");
  await hostTrust.getByText("Unknown", { exact: true }).waitFor();
  const fingerprint = await hostTrust.getByText(/SHA256:/).innerText();
  const hostViewport = page.viewportSize();
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await page.setViewportSize({ width: 360, height: 740 });
  const reviewKey = hostTrust.getByRole("button", { name: "Review fingerprint" });
  await reviewKey.press("Enter");
  const trustDialog = page.getByRole("dialog", { name: "Approve SSH host key?" });
  const confirmKey = trustDialog.getByRole("button", { name: "Approve verified host key" });
  await assertModalDialog(trustDialog);
  await trustDialog.getByText(fingerprint, { exact: true }).waitFor();
  await assertFitsViewport(page, "Host review", page.getByRole("dialog"));
  if (await confirmKey.isEnabled()) throw new Error("approval enabled without independent verification");
  await page.keyboard.press("Escape");
  await hostTrust.getByText(/SHA256:/).waitFor();
  trace("SSH host approval cancellation verified");
  await page.setViewportSize(hostViewport);
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  // Simulate an outdated read, but submit it to the real server for rejection.
  const staleFingerprint = "SHA256:outdated-observation";
  await page.route("**/api/ssh-hosts", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.data[0].fingerprint = staleFingerprint;
    json.data[0].warning = "SSH host key changed; verify the new fingerprint independently before approval";
    await route.fulfill({ response, json });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await hostTrust.getByText("Changed", { exact: true }).waitFor();
  await reviewKey.click();
  await trustDialog.getByText(staleFingerprint, { exact: true }).waitFor();
  await page.unroute("**/api/ssh-hosts");
  await trustDialog.getByRole("checkbox").check();
  const staleApproval = page.waitForResponse(response => response.url().endsWith("/api/ssh-hosts/approve"));
  await confirmKey.click();
  if ((await staleApproval).status() !== 409) throw new Error("stale SSH approval not rejected");
  await trustDialog.waitFor({ state: "hidden" });
  await hostTrust.getByText(fingerprint, { exact: true }).waitFor();
  await reviewKey.click();
  if (await confirmKey.isEnabled()) throw new Error("verification carried over to replacement fingerprint");
  await trustDialog.getByRole("checkbox").check();
  await confirmKey.click();
  await hostTrust.getByText("No SSH host warnings.").waitFor();
  trace("SSH host approval confirmed");
  await hostTrust.getByText("Trusted", { exact: true }).waitFor();
  await hostTrust.getByRole("button", { name: "Revoke approval" }).click();
  const revokeDialog = page.getByRole("dialog", { name: "Revoke SSH host approval?" });
  await revokeDialog.getByText(fingerprint, { exact: true }).waitFor();
  await revokeDialog.getByRole("button", { name: "Revoke approval" }).click();
  await hostTrust.getByText("Revoked", { exact: true }).waitFor();
  await page.reload({ waitUntil: "domcontentloaded" });
  await hostTrust.getByText("Revoked", { exact: true }).waitFor();
  await reviewKey.click();
  await trustDialog.getByRole("checkbox").check();
  await confirmKey.click();
  await hostTrust.getByText("Trusted", { exact: true }).waitFor();
  page.off("request", countRetries);
  if (implicitRetries) throw new Error("host approval silently retried project creation");
  await page.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: "Projects", exact: true }).click();
  await page.waitForURL("**/dashboard/projects");
  await addProject.press("Enter");
  await page.getByLabel("Project name").fill("SSH fixture site");
  await page.getByLabel("Repository URL").fill("ssh://git@127.0.0.1:18442/repo.git");
  await page.getByLabel("SSH key").selectOption(sshKeyId);
  const sshCreateResponse = page.waitForResponse(response => response.url().endsWith("/api/projects") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Add repository" }).click();
  const sshCreated = await sshCreateResponse;
  if (sshCreated.status() !== 201) throw new Error(`approved SSH project creation returned ${sshCreated.status()}: ${await sshCreated.text()}`);
  const sshCreateOutcome = await sshCreated.json();
  if (sshCreateOutcome.code !== "project.created") throw new Error(`SSH project creation returned ${JSON.stringify(sshCreateOutcome)}`);
  const sshProject = sshCreateOutcome.data;
  trace(`SSH project creation completed (${sshCreated.status()})`);
  await page.waitForURL(`**/dashboard/projects/${sshProject.id}`);
  const sshRefs = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/refs`)).json()).data, sshProject.id);
  if (!sshRefs.some(ref => ref.kind === "branch" && ref.name === "main")) throw new Error("approved SSH project did not cache its branch");
  // Project detail can also request keys during navigation. Keep the outage
  // in place until the key list has reported it and the user can retry.
  await page.route("**/api/repository-keys", async route => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 500, contentType: "text/plain", body: "SENSITIVE KEY LIST FAILURE" });
      return;
    }
    await route.continue();
  });
  await page.getByRole("link", { name: "Repository keys", exact: true }).click();
  await page.waitForURL("**/dashboard/keys");
  await page.getByRole("alert").filter({ hasText: "Could not load repository keys." }).waitFor();
  if (await page.getByText("No repository keys yet.", { exact: true }).count()) {
    throw new Error("a failed repository-key listing was shown as a successful empty state");
  }
  if ((await page.locator("body").innerText()).includes("SENSITIVE KEY LIST FAILURE")) {
    throw new Error("the repository-key listing exposed the raw HTTP failure body");
  }
  await page.unroute("**/api/repository-keys");
  // Return a snapshot from just before assignment; deletion must still be rejected by Go.
  await page.route("**/api/repository-keys", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.data.find(key => key.id === sshKeyId).projectCount = 0;
    await route.fulfill({ response, json });
  }, { times: 1 });
  await page.getByRole("button", { name: "Retry" }).click();
  const assignedKey = page.locator("li").filter({ hasText: "SSH browser key" });
  await assignedKey.getByRole("button", { name: "Remove key" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove key" }).click();
  await page.getByRole("alert").filter({ hasText: "This key is assigned to a project." }).waitFor();
  await assignedKey.getByText("1 project", { exact: true }).waitFor();
  if (!await assignedKey.getByRole("button", { name: "Remove key" }).isDisabled()) throw new Error("assigned key removal enabled");
  await page.getByRole("button", { name: "Generate key" }).click();
  await page.getByLabel("Key name").fill("Replacement SSH key");
  await page.getByRole("button", { name: "Create Ed25519 key" }).click();
  await page.getByText("Replacement SSH key", { exact: true }).waitFor();
  await page.locator("li").filter({ hasText: "Replacement SSH key" }).getByText("0 projects", { exact: true }).waitFor();
  const replacementKeyId = await page.evaluate(async () => (await (await fetch("/api/repository-keys")).json()).data.find(key => key.name === "Replacement SSH key").id);
  await page.goto(`https://${appListen}/dashboard/projects/${sshProject.id}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "SSH fixture site", exact: true }).waitFor();
  const lastFetchBeforeAssignment = await page.locator("time[datetime]").first().getAttribute("datetime");
  await projectSection(page, "Settings");
  await page.getByLabel("SSH key").selectOption(replacementKeyId);
  const assignKeyResponse = page.waitForResponse(response => response.url().endsWith(`/api/projects/${sshProject.id}/key`));
  const assignKeyRequest = page.waitForRequest(request => request.url().endsWith(`/api/projects/${sshProject.id}/key`));
  await page.getByRole("button", { name: "Change SSH key" }).click();
  const assignedKeyOutcome = await assignKeyResponse;
  const assignedKeyRequest = await assignKeyRequest;
  if (assignedKeyRequest.postDataJSON()?.keyId !== replacementKeyId) throw new Error("project key assignment submitted a stale key selection");
  if (assignedKeyOutcome.status() !== 200 || (await assignedKeyOutcome.json()).code !== "project.key_assigned") throw new Error(`SSH key assignment returned an unexpected outcome (${assignedKeyOutcome.status()})`);
  await waitFor(async () => {
    return await page.evaluate(async ({ id, keyId }) => {
      const response = await fetch("/api/projects");
      const outcome = await response.json();
      return response.status === 200 && outcome.data?.find(project => project.id === id)?.keyId === keyId;
    }, { id: sshProject.id, keyId: replacementKeyId });
  }, "project key assignment");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByLabel("SSH key").locator("option:checked").filter({ hasText: "Replacement SSH key" }).waitFor({ state: "attached" });
  await projectSection(page, "Overview");
  if (await page.locator("time[datetime]").first().getAttribute("datetime") !== lastFetchBeforeAssignment) throw new Error("changing the repository key implied a successful fetch");
  await page.getByRole("link", { name: "Repository keys", exact: true }).click();
  await page.waitForURL("**/dashboard/keys");
  await page.locator("li").filter({ hasText: "SSH browser key" }).getByText("0 projects", { exact: true }).waitFor();
  const replacementKey = page.locator("li").filter({ hasText: "Replacement SSH key" });
  await replacementKey.getByText("1 project", { exact: true }).waitFor();
  await replacementKey.getByRole("link", { name: "1 project", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects?keyId=${replacementKeyId}`);
  await page.getByText("Showing projects using Replacement SSH key").waitFor();
  await page.getByRole("link", { name: "SSH fixture site", exact: true }).waitFor();
  const filteredProjects = await page.evaluate(async keyId => (await (await fetch(`/api/projects?keyId=${encodeURIComponent(keyId)}`)).json()).data, replacementKeyId);
  if (filteredProjects.length !== 1 || filteredProjects[0].id !== sshProject.id) throw new Error("server-side key project filter returned unrelated projects");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForURL(`**/dashboard/projects?keyId=${replacementKeyId}`);
  await page.getByText("Showing projects using Replacement SSH key").waitFor();
  await page.getByRole("link", { name: "Repository keys", exact: true }).click();
  await page.waitForURL("**/dashboard/keys");
  let releaseStaleProjectList;
  let interceptStaleProjectList;
  const delayedStaleProjectList = new Promise(resolveRelease => { releaseStaleProjectList = resolveRelease; });
  const staleProjectListIntercepted = new Promise(resolveIntercepted => { interceptStaleProjectList = resolveIntercepted; });
  let holdStaleProjectList = true;
  await page.route("**/api/projects?keyId=*", async route => {
    if (holdStaleProjectList && new URL(route.request().url()).searchParams.get("keyId") === replacementKeyId) {
      holdStaleProjectList = false;
      interceptStaleProjectList(route);
      await delayedStaleProjectList;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ code: "project.listed", message: "Projects loaded.", data: [{ ...sshProject, id: "stale-filter-project", name: "Stale filtered project" }] })
      });
      return;
    }
    await route.continue();
  });
  await page.locator("li").filter({ hasText: "Replacement SSH key" }).getByRole("link", { name: "1 project", exact: true }).click();
  await withDeadline(staleProjectListIntercepted, "filtered project list interception");
  await page.getByRole("link", { name: "Clear key filter" }).click();
  await page.waitForURL("**/dashboard/projects");
  await page.getByRole("heading", { name: "Your projects", exact: true }).waitFor();
  await page.getByRole("link", { name: "SSH fixture site", exact: true }).waitFor();
  const staleProjectListResponse = page.waitForResponse(response =>
    response.url().includes(`/api/projects?keyId=${encodeURIComponent(replacementKeyId)}`)
  );
  releaseStaleProjectList();
  await staleProjectListResponse;
  await page.waitForTimeout(100);
  if (await page.getByRole("link", { name: "Stale filtered project", exact: true }).count()) {
    throw new Error("a delayed filtered-project response overwrote the current unfiltered project list");
  }
  if (await page.getByText("Showing projects using Replacement SSH key").count()) {
    throw new Error("a delayed filtered-project response restored a stale key label after clearing the filter");
  }
  await page.unroute("**/api/projects?keyId=*");
  if (process.env.PROJECT_KEY_FILTER_RACE_ONLY === "true") {
    console.log("delayed key-filter navigation regression passed");
    throw focusedOutcomesComplete;
  }
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForURL("**/dashboard/projects");
  await page.getByRole("heading", { name: "Your projects", exact: true }).waitFor();
  await page.goto(`https://${appListen}/dashboard/projects/${sshProject.id}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "SSH fixture site", exact: true }).waitFor();
  await projectSection(page, "Settings");
  await page.getByLabel("SSH key").selectOption(sshKeyId);
  const restoreKeyResponse = page.waitForResponse(response => response.url().endsWith(`/api/projects/${sshProject.id}/key`));
  await page.getByRole("button", { name: "Change SSH key" }).click();
  const restoredKeyOutcome = await restoreKeyResponse;
  if (restoredKeyOutcome.status() !== 200 || (await restoredKeyOutcome.json()).code !== "project.key_assigned") throw new Error(`restoring SSH key returned an unexpected outcome (${restoredKeyOutcome.status()})`);
  await waitFor(async () => (await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id)?.keyId, sshProject.id)) === sshKeyId, "restored project key assignment");
  trace("initial SSH key replacement/restoration complete");
  let releaseKeyAssignment;
  let interceptedKeyAssignment;
  let releaseProjectRefresh;
  let interceptedProjectRefresh;
  let holdProjectRefresh = false;
  const delayedKeyAssignment = new Promise(resolveAssignment => { releaseKeyAssignment = resolveAssignment; });
  const keyAssignmentIntercepted = new Promise(resolveIntercepted => { interceptedKeyAssignment = resolveIntercepted; });
  const projectRefreshIntercepted = new Promise(resolveIntercepted => { interceptedProjectRefresh = resolveIntercepted; });
  const delayedProjectRefresh = new Promise(resolveRefresh => { releaseProjectRefresh = resolveRefresh; });
  await page.route("**/api/projects", async route => {
    if (route.request().method() === "GET" && holdProjectRefresh) {
      holdProjectRefresh = false;
      interceptedProjectRefresh(route);
      await delayedProjectRefresh;
      return route.continue();
    }
    await route.continue();
  });
  await page.route(`**/api/projects/${sshProject.id}/key`, async route => {
    if (route.request().method() === "POST") {
      interceptedKeyAssignment(route);
      await delayedKeyAssignment;
      holdProjectRefresh = true;
      return route.continue();
    }
    await route.continue();
  });
  await page.getByLabel("SSH key").selectOption(replacementKeyId);
  const racedKeyResponse = page.waitForResponse(response =>
    response.url().endsWith(`/api/projects/${sshProject.id}/key`) && response.request().method() === "POST"
  );
  await page.getByRole("button", { name: "Change SSH key" }).click();
  await withDeadline(keyAssignmentIntercepted, "key assignment request interception", 2500);
  await page.getByLabel("SSH key").selectOption(sshKeyId);
  releaseKeyAssignment();
  const racedKeyOutcome = await withDeadline(racedKeyResponse, "held key assignment response", 2500);
  if (racedKeyOutcome.status() !== 200) throw new Error(`held key assignment returned ${racedKeyOutcome.status()}`);
  await withDeadline(projectRefreshIntercepted, "post-assignment project refresh", 2500);
  const selectedAfterKeyResponse = await page.getByLabel("SSH key").inputValue();
  const keyChangeButton = page.getByRole("button", { name: "Change SSH key" });
  const keyChangeEnabledAfterResponse = await keyChangeButton.isEnabled();
  const projectRefreshResponse = page.waitForResponse(response =>
    response.url().endsWith("/api/projects") && response.request().method() === "GET"
  );
  releaseProjectRefresh();
  await withDeadline(projectRefreshResponse, "post-assignment project refresh response", 2500);
  await page.evaluate(() => new Promise(resolveFrame => requestAnimationFrame(() => requestAnimationFrame(resolveFrame))));
  if (selectedAfterKeyResponse !== sshKeyId) throw new Error("a completed key assignment overwrote a newer selection");
  if (!keyChangeEnabledAfterResponse) throw new Error("the newer repository-key selection became unavailable");
  if (await page.getByLabel("SSH key").inputValue() !== sshKeyId) {
    throw new Error("a later project refresh overwrote a newer unsaved selection after its dirty marker was cleared");
  }
  await page.unroute("**/api/projects");
  await page.unroute(`**/api/projects/${sshProject.id}/key`);
  const finalKeyResponse = page.waitForResponse(response =>
    response.url().endsWith(`/api/projects/${sshProject.id}/key`) && response.request().method() === "POST"
  );
  await keyChangeButton.click();
  if ((await withDeadline(finalKeyResponse, "newer key assignment response", 2500)).status() !== 200) throw new Error("the newer repository-key selection could not be assigned");
  await waitFor(async () => (await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id)?.keyId, sshProject.id)) === sshKeyId, "newer project key assignment");
  trace("held-response SSH key selection regression passed");
  if (process.env.PROJECT_KEY_ASSIGNMENT_RACE_ONLY === "true") {
    console.log("held-response project key assignment regression passed");
    throw focusedOutcomesComplete;
  }
  milestone("configure private LFS and publish SSH deployment");
  let oldProjectHistoryPolls = 0;
  await page.route(`**/api/deployments/${deploymentID}/jobs`, async route => {
    if (route.request().method() === "GET") oldProjectHistoryPolls++;
    await route.continue();
  });
  await page.getByRole("heading", { name: "SSH fixture site", exact: true }).waitFor();
  await page.getByLabel("LFS server URL").waitFor();
  const sshEmptyLfs = await page.evaluate(async id => (await (await fetch(`/api/projects/${id}/lfs`)).json()).data, sshProject.id);
  if (!Array.isArray(sshEmptyLfs.settings.objectOrigins) || sshEmptyLfs.settings.objectOrigins.length !== 0) throw new Error(`ordinary SSH repository LFS settings had an inconsistent shape: ${JSON.stringify(sshEmptyLfs)}`);
  if (await page.getByLabel("LFS server URL").inputValue() !== "" || await page.getByLabel("Object download origins").inputValue() !== "") throw new Error("unconfigured project displayed unexpected LFS destinations");
  await projectSection(page, "Overview");
  await page.getByText("No deployments for this project yet.", { exact: true }).waitFor();
  const oldProjectPollBaseline = oldProjectHistoryPolls;
  await new Promise(resolveWait => setTimeout(resolveWait, 2200));
  if (oldProjectHistoryPolls !== oldProjectPollBaseline) throw new Error("deployment history polling continued after switching projects");
  await page.unroute(`**/api/deployments/${deploymentID}/jobs`);
  await projectSection(page, "Settings");
  await page.getByLabel("LFS server URL").fill(`${fixtureOrigin}/private-lfs`);
  await page.getByLabel("Object download origins").fill(fixtureOrigin);
  await page.getByLabel("Allow downloads from internal network addresses").check();
  await page.getByLabel("I independently verified the internal destinations and intend to allow them.").check();
  await confirmChange(page.getByRole("button", { name: "Save LFS settings" }), "Save LFS settings");
  await page.getByText("LFS settings saved.").waitFor();
  await projectSection(page, "Overview");
  const sshCommit = sshRefs.find(ref => ref.kind === "branch" && ref.name === "main").commit;
  const sshDeployment = await page.evaluate(async ({ projectID, commit }) => {
    const response = await fetch("/api/deployments", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectID, name: "SSH published site", commit }) });
    return { status: response.status, body: (await response.json().catch(() => null))?.data };
  }, { projectID: sshProject.id, commit: sshCommit });
  if (sshDeployment.status !== 201) throw new Error(`SSH publication was not accepted (${sshDeployment.status})`);
  const sshPublishedPath = join(publicationRootResponse.body.data.publicationRoot, sshDeployment.body.id);
  if (sshDeployment.body.publicationPath !== sshPublishedPath) throw new Error(`legacy deployment did not retain its ID-based publication path: ${JSON.stringify(sshDeployment)}`);
  await waitFor(async () => {
    try {
      return (await readFile(join(sshPublishedPath, "index.html"), "utf8")) === "SSH fixture site\n" && (await readFile(join(sshPublishedPath, "asset.dat"), "utf8")) === "fixture hydrated LFS asset\n";
    } catch { return false; }
  }, "SSH cached-object publication");
  // Files can be visible just before the publication transaction commits.
  let privateJobLog;
  await waitFor(async () => {
    privateJobLog = await page.evaluate(async id => await (await fetch(`/api/deployments/${id}/jobs`)).text(), sshDeployment.body.id);
    return JSON.parse(privateJobLog).data[0]?.status === "succeeded";
  }, "completed SSH publication log");
  for (const secret of ["ssh-fixture-private-lfs", "private-fixture-secret", "Bearer"]) {
    if (privateJobLog.includes(secret) || appOutput.includes(secret)) throw new Error(`private LFS secret reached an application or job log (${secret})`);
  }
  const listedLegacyDeployment = await page.evaluate(async id => (await (await fetch("/api/deployments")).json()).data.find(item => item.id === id), sshDeployment.body.id);
  if (listedLegacyDeployment?.publicationPath !== sshPublishedPath) throw new Error(`legacy deployment list path changed: ${JSON.stringify(listedLegacyDeployment)}`);
  milestone("deployment refs error recovers without hiding other errors");
  let failedDeploymentRefs = false;
  let refsUnavailable = true;
  await page.route(`**/api/projects/${sshProject.id}/refs`, async route => {
    // Keep the fault active through any concurrent live invalidations.
    if (refsUnavailable && route.request().frame().url().includes(`/deployments/${sshDeployment.body.id}`)) {
      failedDeploymentRefs = true;
      await route.fulfill({ status: 500, contentType: "text/plain", body: "SENSITIVE_REFS_FAILURE" });
    } else {
      await route.continue();
    }
  });
  await page.getByRole("link", { name: "SSH published site", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${sshProject.id}/deployments/${sshDeployment.body.id}`);
  const commitCard = page.getByRole("main");
  await commitCard.waitFor();
  await commitCard.getByRole("alert").filter({ hasText: "The request could not be completed. Try again." }).waitFor();
  refsUnavailable = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await commitCard.getByRole("alert").waitFor({ state: "detached", timeout: 10000 });
  if (!failedDeploymentRefs || (await commitCard.innerText()).includes("SENSITIVE_REFS_FAILURE")) throw new Error("deployment refs failure did not recover safely");
  await page.unroute(`**/api/projects/${sshProject.id}/refs`);
  await commitCard.getByText(`Target commit: ${sshCommit}`, { exact: true }).waitFor();
  await commitCard.getByText(`Live commit: ${sshCommit}`, { exact: true }).waitFor();
  await commitCard.getByText(`Publication path: ${sshPublishedPath}`, { exact: true }).waitFor();
  await assertActivity(page, sshProject.id, sshDeployment.body.id, JSON.parse(privateJobLog).data[0]);
  await commitCard.getByText(`Publication path: ${sshPublishedPath}`, { exact: true }).waitFor();
  milestone("move legacy publication into a readable folder");
  const movePath = `/api/deployments/${sshDeployment.body.id}/move`;
  const movedPath = join(publicationRootResponse.body.data.publicationRoot, "ssh-readable-site");
  const intermediatePath = join(publicationRootResponse.body.data.publicationRoot, "ssh-intermediate-site");
  const occupiedPath = join(publicationRootResponse.body.data.publicationRoot, "occupied-move-site");
  const originalIdentity = (await stat(sshPublishedPath)).ino;
  const originalContent = await readFile(join(sshPublishedPath, "index.html"), "utf8");
  const originalAsset = await readFile(join(sshPublishedPath, "asset.dat"), "utf8");
  if (await httpsRequestStatus("127.0.0.1", 18440, movePath, "POST", JSON.stringify({ publicationPath: "ssh-readable-site", confirm: true }), { Origin: `https://${appListen}`, "Content-Type": "application/json" }) !== 401) throw new Error("unauthenticated publication move was accepted");
  if (await httpsRequestStatus("127.0.0.1", 18440, movePath, "POST", JSON.stringify({ publicationPath: "ssh-readable-site", confirm: true }), { Cookie: `__Host-deploy-manager-session=${sessionCookie}`, Origin: "https://attacker.example", "Content-Type": "application/json" }) !== 403) throw new Error("cross-origin publication move was accepted");
  await mkdir(occupiedPath);
  await writeFile(join(occupiedPath, "keep.txt"), "not owned by deployment\n");
  const occupiedMove = await page.evaluate(async ([path, originalPath]) => {
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ publicationPath: "occupied-move-site", expectedPublicationPath: originalPath, confirm: true }) });
    return response.status;
  }, [movePath, sshPublishedPath]);
  if (occupiedMove !== 409) throw new Error(`moving into an occupied folder returned ${occupiedMove}, expected 409`);
  if ((await readFile(join(occupiedPath, "keep.txt"), "utf8")) !== "not owned by deployment\n" || (await stat(sshPublishedPath)).ino !== originalIdentity) throw new Error("failed move changed the existing publication or occupied destination");
  await commitCard.getByRole("button", { name: /Move publication/i }).click();
  await commitCard.getByLabel(/Publication folder/i).fill("ssh-readable-site");
  const moveReview = commitCard.getByRole("dialog", { name: /move/i });
  const reviewMove = commitCard.getByRole("button", { name: /Review move/i });
  await withMobileDark(page, async () => {
    await reviewMove.press("Enter");
    await moveReview.waitFor();
    await assertModalDialog(moveReview);
    await assertFitsViewport(page, "Mobile publication move", moveReview);
    await page.keyboard.press("Escape");
    await moveReview.waitFor({ state: "detached" });
    if (!await reviewMove.evaluate(node => node === document.activeElement)) throw new Error("Escape did not return focus to Review move");
  });
  await commitCard.getByRole("button", { name: /Review move/i }).click();
  await moveReview.waitFor();
  await assertFitsViewport(page, "Desktop publication move", moveReview);
  const warning = await moveReview.innerText();
  if (!warning.includes(sshPublishedPath) || !warning.includes(movedPath)) throw new Error(`move warning did not identify both old and new paths: ${warning}`);
  await moveReview.getByRole("button", { name: /Cancel/i }).click();
  if ((await stat(sshPublishedPath)).ino !== originalIdentity) throw new Error("cancelling publication move changed the live directory");
  await commitCard.getByRole("button", { name: /Review move/i }).click();
  // Another administrator moves the site while this confirmation still
  // displays the old root. The stale confirmation must not move it again.
  const concurrentMove = await page.evaluate(async ([path, originalPath]) => {
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ publicationPath: "ssh-intermediate-site", expectedPublicationPath: originalPath, confirm: true }) });
    return response.status;
  }, [movePath, sshPublishedPath]);
  if (concurrentMove !== 200) throw new Error(`concurrent move failed (${concurrentMove})`);
  await moveReview.waitFor({ state: "detached" });
  const staleConfirmation = await page.evaluate(async ([path, oldPath]) => {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicationPath: "ssh-readable-site", expectedPublicationPath: oldPath, confirm: true })
    });
    return response.status;
  }, [movePath, sshPublishedPath]);
  if (staleConfirmation !== 409 || (await stat(intermediatePath)).ino !== originalIdentity) throw new Error("stale confirmation moved the publication again");
  try { await stat(movedPath); throw new Error("stale confirmation created its proposed destination"); } catch (error) { if (error.code !== "ENOENT") throw error; }
  await page.reload();
  await commitCard.getByText(`Publication path: ${intermediatePath}`, { exact: true }).waitFor();
  await commitCard.getByRole("button", { name: /Move publication/i }).click();
  await commitCard.getByLabel(/Publication folder/i).fill("ssh-readable-site");
  await commitCard.getByRole("button", { name: /Review move/i }).click();
  const moveResponse = page.waitForResponse(response => response.url().endsWith(movePath) && response.request().method() === "POST");
  await moveReview.getByRole("button", { name: /Confirm move/i }).click();
  const moved = await moveResponse;
  if (moved.status() !== 200 || JSON.stringify(moved.request().postDataJSON()) !== JSON.stringify({ publicationPath: "ssh-readable-site", expectedPublicationPath: intermediatePath, confirm: true })) throw new Error(`dashboard did not confirm the chosen move (${moved.status()})`);
  await commitCard.getByText(`Publication path: ${movedPath}`, { exact: true }).waitFor();
  await waitFor(async () => {
    try { await stat(sshPublishedPath); return false; } catch (error) { if (error.code !== "ENOENT") throw error; }
    try { return (await stat(movedPath)).ino === originalIdentity && (await readFile(join(movedPath, "index.html"), "utf8")) === originalContent && (await readFile(join(movedPath, "asset.dat"), "utf8")) === originalAsset; } catch { return false; }
  }, "moved legacy publication and hydrated content");
  const movedDeployment = await page.evaluate(async id => (await (await fetch("/api/deployments")).json()).data.find(item => item.id === id), sshDeployment.body.id);
  if (movedDeployment?.publicationPath !== movedPath || movedDeployment.liveCommit !== sshCommit) throw new Error(`moved deployment lost its live release: ${JSON.stringify(movedDeployment)}`);
  await page.reload({ waitUntil: "domcontentloaded" });
  await commitCard.getByText(`Publication path: ${movedPath}`, { exact: true }).waitFor();
  const redeployMoved = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${sshDeployment.body.id}/hard-redeploy`));
  await confirmPublication(page, movedPath, /fixed/i, "Hard re-deploy");
  const redeployAccepted = await redeployMoved;
  if (redeployAccepted.status() !== 202) throw new Error(`hard re-deploy after move returned ${redeployAccepted.status()}`);
  const redeployJob = (await redeployAccepted.json()).data;
  await waitFor(async () => {
    const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, sshDeployment.body.id);
    return jobs.some(job => job.id === redeployJob.jobId && job.status === "succeeded") && (await stat(movedPath)).ino !== originalIdentity;
  }, "publication recreated at moved destination");
  if ((await readFile(join(movedPath, "index.html"), "utf8")) !== originalContent || (await readFile(join(movedPath, "asset.dat"), "utf8")) !== originalAsset) throw new Error("deployment after move changed published content");
  const identityBeforeNoOp = (await stat(movedPath)).ino;
  const noOpMove = await page.evaluate(async ([path, currentPath]) => {
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ publicationPath: "ssh-readable-site", expectedPublicationPath: currentPath, confirm: true }) });
    return response.status;
  }, [movePath, movedPath]);
  if (![200, 409].includes(noOpMove) || (await stat(movedPath)).ino !== identityBeforeNoOp || (await readFile(join(movedPath, "index.html"), "utf8")) !== originalContent) throw new Error(`same-destination move changed the publication (HTTP ${noOpMove})`);
  // The filesystem and jobs API can lead the deployment subscription. Start
  // the next review from the settled version so a late update cannot cancel it.
  await page.reload({ waitUntil: "domcontentloaded" });
  await commitCard.getByText(`Publication path: ${movedPath}`, { exact: true }).waitFor();
  await commitCard.getByRole("region", { name: "Latest attempt" }).getByText("Succeeded", { exact: true }).waitFor();
  let failedDeployAction = false;
  await page.route(`**/api/deployments/${sshDeployment.body.id}/deploy`, async route => {
    failedDeployAction = true;
    await route.fulfill({ status: 500, contentType: "text/plain", body: "SENSITIVE_DEPLOY_FAILURE" });
  });
  await confirmPublication(page, movedPath, /fixed/i);
  await commitCard.getByRole("alert").filter({ hasText: "Could not confirm whether this action was accepted." }).waitFor();
  const successfulRefsAfterAction = page.waitForResponse(response => response.url().endsWith(`/api/projects/${sshProject.id}/refs`) && response.ok());
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await successfulRefsAfterAction;
  await page.waitForTimeout(150);
  if (!failedDeployAction || !(await commitCard.getByRole("alert").count())) throw new Error("successful refs fetch hid an unrelated deploy error");
  await page.unroute(`**/api/deployments/${sshDeployment.body.id}/deploy`);
  if (await commitCard.getByRole("button", { name: /^(Pause|Resume|Rollback)$/ }).count()) throw new Error("commit deployment showed branch-only automation controls");
  milestone("deployment and project deletion confirmation");
  await page.getByRole("button", { name: "Delete deployment", exact: true }).click();
  await page.getByRole("dialog").getByText(movedPath).waitFor();
  await page.getByText(/Delete “SSH published site” and remove its published files/).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  if ((await readFile(join(movedPath, "index.html"), "utf8")) !== "SSH fixture site\n") throw new Error("cancelling deployment deletion changed its publication");
  await page.getByRole("link", { name: "SSH fixture site", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${sshProject.id}`);
  await projectSection(page, "Settings");
  await page.getByText(/Projects with deployments cannot be deleted/).waitFor();
  if (await page.getByRole("button", { name: "Delete project", disabled: false }).count()) throw new Error("project deletion was offered while a deployment existed");
  const blockedStatus = await page.evaluate(async id => (await fetch(`/api/projects/${id}/delete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true }) })).status, sshProject.id);
  if (blockedStatus !== 409) throw new Error(`expected a deployment blocker, got ${blockedStatus}`);
  await projectSection(page, "Overview");
  if (!(await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.some(project => project.id === id), sshProject.id))) throw new Error("blocked project deletion removed the project");
  await page.getByRole("link", { name: "SSH published site", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${sshProject.id}/deployments/${sshDeployment.body.id}`);
  await page.getByRole("button", { name: "Delete deployment", exact: true }).click();
  const deploymentDelete = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${sshDeployment.body.id}/delete`));
  await page.getByRole("dialog").getByRole("button", { name: "Delete deployment", exact: true }).click();
  const deletedDeployment = await deploymentDelete;
  if (deletedDeployment.status() !== 200) {
    const code = await deletedDeployment.json().then(body => body.code).catch(() => null);
    throw new Error(`confirmed deployment deletion returned ${deletedDeployment.status()} (${code ?? "no outcome code"})`);
  }
  await page.waitForURL(`**/dashboard/projects/${sshProject.id}`);
  await waitFor(async () => { try { await stat(movedPath); return false; } catch (error) { if (error.code === "ENOENT") return true; throw error; } }, "deleted moved publication files");
  if ((await readFile(join(occupiedPath, "keep.txt"), "utf8")) !== "not owned by deployment\n") throw new Error("deleting the moved deployment touched an unrelated occupied folder");
  await projectSection(page, "Settings");
  await page.getByRole("button", { name: "Delete project" }).click();
  await page.getByText(/Delete “SSH fixture site”/).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  if (!(await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.some(project => project.id === id), sshProject.id))) throw new Error("cancelling project deletion changed the project");
  await page.getByRole("button", { name: "Delete project" }).click();
  const projectDelete = page.waitForResponse(response => response.url().endsWith(`/api/projects/${sshProject.id}/delete`));
  const deleteStartedAt = Date.now();
  let deleteRequestSeen = false;
  const observeDeleteRequest = request => {
    if (request.url().endsWith(`/api/projects/${sshProject.id}/delete`)) {
      deleteRequestSeen = true;
      console.log(`[projects-browser +${Date.now() - suiteStartedAt}ms] project delete request observed (${request.method()})`);
    }
  };
  page.on("request", observeDeleteRequest);
  const confirmDeleteButton = page.getByRole("button", { name: "Confirm delete" });
  const preDeleteState = {
    url: page.url(),
    confirmCount: await confirmDeleteButton.count(),
    confirmEnabled: await confirmDeleteButton.isEnabled().catch(() => false),
    confirmationCount: await page.getByLabel("Confirm project deletion").count(),
    dialogCount: await page.getByRole("dialog").count()
  };
  console.log(`[projects-browser +${Date.now() - suiteStartedAt}ms] project delete confirmation state ${JSON.stringify(preDeleteState)}`);
  let confirmedProjectDelete;
  const projectDeleteRequest = page.waitForRequest(request =>
    request.url().endsWith(`/api/projects/${sshProject.id}/delete`)
  );
  const boundedProjectDeleteRequest = withDeadline(projectDeleteRequest, "project delete request", 2500);
  const boundedProjectDelete = withDeadline(projectDelete, "project delete response", 30000);
  try {
    const [, , response] = await Promise.all([
      withDeadline(confirmDeleteButton.click({ timeout: 2500 }), "project delete confirmation click", 2500),
      boundedProjectDeleteRequest,
      boundedProjectDelete
    ]);
    confirmedProjectDelete = response;
  } catch (error) {
    const state = {
      elapsedMs: Date.now() - deleteStartedAt,
      requestSeen: deleteRequestSeen,
      url: page.url(),
      confirmCount: await confirmDeleteButton.count(),
      confirmEnabled: await confirmDeleteButton.isEnabled().catch(() => false),
      confirmationCount: await page.getByLabel("Confirm project deletion").count(),
      dialogCount: await page.getByRole("dialog").count(),
      alertCount: await page.getByRole("alert").count()
    };
    console.log(`[projects-browser +${Date.now() - suiteStartedAt}ms] project delete diagnostic ${JSON.stringify(state)}`);
    throw new Error(`${error.message}; project delete diagnostic captured`);
  } finally {
    page.off("request", observeDeleteRequest);
  }
  console.log(`[projects-browser +${Date.now() - suiteStartedAt}ms] project delete response ${confirmedProjectDelete.status()} in ${Date.now() - deleteStartedAt}ms`);
  if (confirmedProjectDelete.status() !== 200) throw new Error(`confirmed project deletion returned ${confirmedProjectDelete.status()}: ${await confirmedProjectDelete.text()}`);
  if (await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.some(project => project.id === id), sshProject.id)) throw new Error("deleted project remained visible");
  try { await stat(join(dir, "state.sqlite.projects", sshProject.id)); throw new Error("project cache remains after deletion"); } catch (error) { if (error.message === "project cache remains after deletion") throw error; }
  milestone("deleted and missing project routes");
  await page.goto(`https://${appListen}/dashboard/projects/${sshProject.id}`, { waitUntil: "domcontentloaded" });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByText(/Project not found|This project no longer exists/i).waitFor();
  await page.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: "Projects", exact: true }).click();
  await page.goto(`https://${appListen}/dashboard/projects/missing-project`, { waitUntil: "domcontentloaded" });
  await page.getByText(/Project not found|This project no longer exists/i).waitFor();
  milestone("review and confirm project cache recreation");
  await openProjectSettings(page, id, "Fixture site");
  const pinnedDeploymentResponse = await page.evaluate(async ({ id, commit }) => {
    const response = await fetch("/api/deployments", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId: id, name: "Pinned cache check", commit }) });
    return { status: response.status, body: (await response.json()).data };
  }, { id, commit: featureCommit });
  if (pinnedDeploymentResponse.status !== 201) throw new Error(`could not create pinned cache check: ${JSON.stringify(pinnedDeploymentResponse)}`);
  let pinnedJobs = [];
  await waitFor(async () => {
    pinnedJobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, pinnedDeploymentResponse.body.id);
    return ["succeeded", "failed"].includes(pinnedJobs[0]?.status);
  }, "pinned cache check publication");
  if (pinnedJobs[0]?.status !== "succeeded") throw new Error(`pinned cache check publication failed: ${JSON.stringify(pinnedJobs.map(job => ({ status: job.status, errorCode: job.errorCode })))}`);
  const pinnedPublicationPath = join(dir, "state.sqlite.publications", pinnedDeploymentResponse.body.id);
  const pinnedPublicationBeforeCacheRecreation = await readFile(join(pinnedPublicationPath, "index.html"), "utf8");
  const cacheSection = page.getByRole("region", { name: "Repository storage" });
  await cacheSection.getByText(/Git cache: [1-9]/).waitFor();
  await cacheSection.getByRole("button", { name: "Clear cache…" }).click();
  const cacheConfirmation = cacheSection.getByRole("dialog", { name: "Confirm clearing repository storage" });
  if (await page.evaluate(() => document.activeElement?.id) !== "cache-recreate-confirm") throw new Error("cache confirmation did not move focus to its primary action");
  await assertModalDialog(cacheConfirmation);
  await assertDialogDescription(cacheConfirmation, /no longer reachable.*server can no longer provide/i);
  if (!(await cacheConfirmation.locator('[role="alert"]').count())) throw new Error("cache warning is not announced to assistive technology");
  await cacheConfirmation.getByText("no longer reachable from a branch or tag").waitFor();
  await cacheConfirmation.getByText("server can no longer provide").waitFor();
  await cacheSection.getByRole("button", { name: "Cancel" }).click();
  await page.waitForFunction(() => document.activeElement?.id === "cache-recreate-trigger");
  if (!(await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id).gitCacheBytes > 0, id))) throw new Error("cancelling cache recreation changed the Git cache");
  const liveBeforeCacheRecreation = await readFile(join(publishedPath, "index.html"), "utf8");
  await clearFromStorage(page, id, ordinaryProject.id);
  const recreatedProject = await page.evaluate(async id => (await (await fetch("/api/projects")).json()).data.find(project => project.id === id), id);
  if (recreatedProject.gitCacheBytes !== 0 || recreatedProject.lfsCacheBytes !== 0) throw new Error(`cache sizes after recreation are not zero: ${JSON.stringify(recreatedProject)}`);
  await cacheSection.getByText("Git cache: 0 bytes · LFS cache: 0 bytes").waitFor();
  if ((await readFile(join(publishedPath, "index.html"), "utf8")) !== liveBeforeCacheRecreation) throw new Error("cache recreation changed live published content");
  await projectSection(page, "Overview");
  await page.getByRole("link", { name: "Pinned cache check", exact: true }).click();
  await page.waitForURL(`**/dashboard/projects/${id}/deployments/${pinnedDeploymentResponse.body.id}`);
  let leavingViewHistoryPolls = 0;
  await page.route(`**/api/deployments/${pinnedDeploymentResponse.body.id}/jobs`, async route => {
    if (route.request().method() === "GET") leavingViewHistoryPolls++;
    await route.continue();
  });
  await waitFor(() => leavingViewHistoryPolls > 0, "active deployment history polling before leaving dashboard");
  await page.goto(`https://${appListen}/account/password`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Current password").waitFor();
  const pollCountAfterLeaving = leavingViewHistoryPolls;
  await new Promise(resolveWait => setTimeout(resolveWait, 2200));
  if (leavingViewHistoryPolls !== pollCountAfterLeaving) throw new Error("deployment history polling continued after leaving the dashboard");
  await page.unroute(`**/api/deployments/${pinnedDeploymentResponse.body.id}/jobs`);
  if (await httpsRequestStatus("127.0.0.1", 18441, "/__fixture/fail", "POST") !== 204) throw new Error("could not make the Git server unavailable for the missing-cache check");
  const deployPinnedAfterCacheClear = await page.evaluate(async id => {
    const response = await fetch(`/api/deployments/${id}/hard-redeploy`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return { status: response.status, body: (await response.json()).data };
  }, pinnedDeploymentResponse.body.id);
  if (deployPinnedAfterCacheClear.status !== 202) throw new Error(`pinned deployment was not accepted after cache clear: ${JSON.stringify(deployPinnedAfterCacheClear)}`);
  let missingCommitJob;
  try {
    await waitFor(async () => {
      const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, pinnedDeploymentResponse.body.id);
      missingCommitJob = jobs.find(job => job.id === deployPinnedAfterCacheClear.body.jobId);
      return missingCommitJob?.status === "failed";
    }, "pinned commit failure after cache recreation");
  } catch (error) {
    const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, pinnedDeploymentResponse.body.id);
    throw new Error(`${error.message}; job history: ${JSON.stringify(jobs)}`);
  }
  if ((await readFile(join(pinnedPublicationPath, "index.html"), "utf8")) !== pinnedPublicationBeforeCacheRecreation) throw new Error("unavailable pinned commit changed its live publication");
  const deployAfterCacheClear = await page.evaluate(async id => {
    const response = await fetch(`/api/deployments/${id}/deploy`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return { status: response.status, body: (await response.json()).data };
  }, deploymentID);
  if (deployAfterCacheClear.status !== 202 || !deployAfterCacheClear.body.jobId) throw new Error(`post-clear deployment was not accepted: ${JSON.stringify(deployAfterCacheClear)}`);
  let unavailableJob;
  await waitFor(async () => {
    const jobs = await page.evaluate(async id => (await (await fetch(`/api/deployments/${id}/jobs`)).json()).data, deploymentID);
    unavailableJob = jobs.find(job => job.id === deployAfterCacheClear.body.jobId);
    return unavailableJob?.status === "failed";
  }, "deployment failure after the repository became unavailable");
  if (!unavailableJob.log.includes("current live files were kept")) throw new Error(`unavailable repository failure did not preserve the publication: ${unavailableJob.log}`);
  if ((await readFile(join(publishedPath, "index.html"), "utf8")) !== liveBeforeCacheRecreation) throw new Error("failed recovery after cache recreation changed live published content");
  const unavailableOldCommit = await page.evaluate(async ({ id, commit }) => {
    const response = await fetch("/api/deployments", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId: id, name: "Unavailable cached commit", commit }) });
    return { status: response.status, body: await response.text() };
  }, { id, commit: featureCommit });
  if (unavailableOldCommit.status !== 400 || JSON.parse(unavailableOldCommit.body).code !== "git.target_unavailable") throw new Error(`removed commit remained deployable: ${JSON.stringify(unavailableOldCommit)}`);
  milestone("delete deployment from chosen publication folder");
  await page.goto(`https://${appListen}/dashboard/projects/${id}/deployments/${deploymentID}`, { waitUntil: "domcontentloaded" });
  await page.getByText(`Publication path: ${publishedPath}`, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Delete deployment", exact: true }).click();
  await page.getByText(/Delete “Production site” and remove its published files/).waitFor();
  const chosenPathDelete = page.waitForResponse(response => response.url().endsWith(`/api/deployments/${deploymentID}/delete`));
  await page.getByRole("dialog").getByRole("button", { name: "Delete deployment", exact: true }).click();
  if ((await chosenPathDelete).status() !== 200) throw new Error("chosen publication folder deletion did not finish");
  await page.waitForURL(`**/dashboard/projects/${id}`);
  await waitFor(async () => { try { await stat(publishedPath); return false; } catch (error) { if (error.code === "ENOENT") return true; throw error; } }, "chosen publication folder removal");
  if (await page.evaluate(async id => (await (await fetch("/api/deployments")).json()).data.some(item => item.id === id), deploymentID)) throw new Error("deleted deployment remained in the list");
  // Keep fresh-document handshakes outside the live-update tests' rate limit.
  // Webhooks already has a direct second-tab load and a reload above.
  milestone("open remaining project sections directly");
  for (const [name, query] of [["History", "?tab=history"], ["Settings", "?tab=settings"], ["Overview", ""]]) {
    await page.goto(`https://${appListen}/dashboard/projects/${id}${query}`, { waitUntil: "domcontentloaded" });
    await currentSection(page, name);
    await page.getByRole("heading", { name: "Fixture site", exact: true }).waitFor();
  }
  if (pageErrors.length) throw new Error(`browser errors: ${pageErrors.slice(0, 4).join("; ")}`);
  console.log("combined-binary authenticated project workflow passed: readable publication folders, legacy move and deletion, private SSH/LFS publication, cache size/recreation warning and confirmation, restart-safe cache lifecycle, host trust, cross-origin mutation rejection, and cached-ref retention");
  }
} catch (error) {
  if (error === focusedOutcomesComplete) {
    // The focused run completed; the shared finally block still cleans up fixtures.
  } else {
  console.error(`[projects-browser] failed during: ${currentStep}`);
  throw error;
  }
} finally {
  releasePauseFailure?.();
  // A broken browser action or route must not prevent fixture termination.
  try {
    await withDeadline(browser?.close(), "browser cleanup", 5000);
  } finally {
    for (const child of [app, fixture, sshFixture]) {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        await Promise.race([exited, new Promise(resolveExit => setTimeout(resolveExit, 1000))]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}
