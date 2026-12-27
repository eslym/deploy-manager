import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm, chmod, readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { assertFitsViewport } from "./viewport.mjs";
import { checkBrand, checkFaviconLinks, checkFavicons } from "./brand.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { request as httpsRequest } from "node:https";
import { generateKeyPairSync } from "node:crypto";

const root = new URL("../../", import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), "deploy-manager-browser-"));
const executable = join(dir, "deploy-manager");
let server;
let browser;
let serverOutput = "";
let testPassword = "Correct horse battery staple 2026!";

function watchCredentialSecrets(page, ...secrets) {
  let disclosed = false;
  const inspect = text => { disclosed ||= secrets.some(secret => text.includes(secret)); };
  page.on("console", message => inspect(message.text()));
  page.on("pageerror", error => inspect(error.message));
  page.on("request", request => {
    inspect(request.url());
    inspect(request.headers().referer || "");
  });
  return async () => {
    inspect(await page.locator("body").innerText());
    if (disclosed) throw new Error("Credential secret exposed in page, logs or resource requests");
  };
}

const credentialBounds = new Map();
async function compareCredentialFields(field, width, title) {
  const box = await field.boundingBox();
  if (box.x < 0 || box.x + box.width > width + 1 || box.height <= 0 || box.width <= 0)
    throw new Error(`${title} field does not fit at ${width}px`);
  const baseline = credentialBounds.get(width);
  if (!baseline) {
    credentialBounds.set(width, box);
    return;
  }
  if (["x", "width", "height"].some(key => Math.abs(box[key] - baseline[key]) > 1))
    throw new Error(`${title} field differs from other credential forms at ${width}px`);
}

async function checkCredentialForm(context, link, title, action) {
  const probe = await context.newPage();
  const { origin, pathname, hash } = new URL(link);
  const assertPrivate = watchCredentialSecrets(probe, hash.slice(1), "short-test");
  let posts = 0;
  probe.on("request", request => {
    if (request.method() === "POST") posts++;
  });
  await probe.goto(origin + pathname);
  await probe.getByText(/link is incomplete/).waitFor();
  for (const theme of ["dark", "light"]) {
    await probe.evaluate(value => localStorage.setItem("theme", value), theme);
    for (const width of [320, 1280]) {
      await probe.setViewportSize({ width, height: 800 });
      await probe.goto(origin);
      await probe.goto(link);
      const field = probe.locator('input[autocomplete="new-password"]');
      await field.waitFor();
      await probe.getByRole("heading", { name: title }).waitFor();
      await compareCredentialFields(field, width, title);
      await checkBrand(probe);
      if (new URL(probe.url()).hash || await field.evaluate(node => getComputedStyle(node).colorScheme) !== theme)
        throw new Error(`${title} lost theme or retained fragment`);
      await probe.keyboard.press("Tab");
      if (!await field.evaluate(node => node.matches(":focus-visible"))) throw new Error("Password field lacks keyboard focus");
      await probe.keyboard.type("short-test");
      await probe.keyboard.press("Tab");
      const submit = probe.getByRole("button", { name: action });
      if (!await submit.evaluate(node => node.matches(":focus-visible"))) throw new Error("Submit lacks keyboard focus");
      await probe.keyboard.press("Enter");
      await probe.getByRole("status").filter({ hasText: /at least 12 characters/ }).waitFor({ timeout: 3000 });
      if (!await field.evaluate(node => !node.value && node.matches(":focus"))) throw new Error("Validation did not reset and focus password");
      await assertFitsViewport(probe, title, submit);
      await assertPrivate();
      await probe.goto(origin + pathname);
      await probe.getByText(/link is incomplete/).waitFor();
    }
  }
  if (posts) throw new Error("Invalid password submitted");
  await probe.close();
}

function redact(value, grant = "") {
  let text = String(value);
  if (grant) text = text.replaceAll(grant, "<REDACTED>");
  return text
    .replaceAll(testPassword, "<REDACTED>")
    .replace(/#[^\s"'<>]*/g, "#<REDACTED>");
}

function httpsStatus(hostname, port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ hostname, port, path, method: "GET", rejectUnauthorized: false, headers }, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

function httpsPostStatus(hostname, port, path, origin, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpsRequest({ hostname, port, path, method: "POST", rejectUnauthorized: false, headers: { Origin: origin, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } }, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function repositoryKeyState() {
  const helper = process.env.REPOSITORY_KEY_STATE_BINARY;
  if (!helper) throw new Error("repository-key-state test helper is required");
  const result = spawnSync(helper, [join(dir, "state.sqlite"), join(dir, "repository-key-master.key")], { encoding: "utf8" });
  if (result.status !== 0) throw new Error("repository key durability check failed");
  return JSON.parse(result.stdout);
}

async function navigate(page, url, options = {}) {
  try {
    return await page.goto(url, options);
  } catch {
    throw new Error("Browser navigation failed (URL and fragment redacted)");
  }
}

try {
  let builtBinary = process.env.DEPLOY_MANAGER_BINARY;
  if (!builtBinary) {
    const build = spawnSync("bash", ["scripts/build.sh"], { cwd: root, encoding: "utf8" });
    if (build.status !== 0) throw new Error(build.stderr || "Combined build failed");
    builtBinary = join(root, "deploy-manager");
  }
  await copyFile(resolve(builtBinary), executable);
  await chmod(executable, 0o700);
  const manifest = JSON.parse(await readFile(join(root, "web/.svelte-kit/output/client/.vite/manifest.json"), "utf8"));
  const opaque = Object.values(manifest).find(entry => entry.src?.includes("@serenity-kit/opaque/"));
  if (!opaque?.isDynamicEntry) throw new Error("OPAQUE is missing from the lazy client entries");
  const isOpaque = response => new URL(response.url()).pathname === `/${opaque.file}`;

  const listen = "127.0.0.1:18437";
  const setup = spawnSync(executable, ["setup", "--data", dir, "--listen", listen], { cwd: dir, encoding: "utf8" });
  if (setup.status !== 0) throw new Error(setup.stderr || "CLI setup failed");
  let link = setup.stdout.trim();
  const issuedURL = new URL(link);
  let grant = issuedURL.hash.slice(1);
  if (issuedURL.origin !== `http://${listen}` || issuedURL.pathname !== "/register" || issuedURL.search || !grant) {
    throw new Error("setup CLI did not issue a fragment-only loopback setup URL");
  }
  const failedInitSetup = spawnSync(executable, ["setup", "--data", dir, "--listen", listen], { cwd: dir, encoding: "utf8" });
  if (failedInitSetup.status !== 0) throw new Error(failedInitSetup.stderr || "second setup grant failed");
  const failedInitLink = failedInitSetup.stdout.trim();

  const startServer = async () => {
    server = spawn(executable, ["serve", "--data", dir, "--listen", listen], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    server.stdout.on("data", chunk => { serverOutput += chunk.toString(); });
    server.stderr.on("data", chunk => { serverOutput += chunk.toString(); });
    await new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = async () => {
        try {
          const response = await fetch(`http://${listen}/register`, { headers: { Accept: "text/html" } });
          if (response.status === 200) return resolve();
        } catch {}
        if (Date.now() - started > 10000) return reject(new Error(`application server did not start: ${serverOutput}`));
        setTimeout(poll, 100);
      };
      poll();
    });
  };
  await startServer();

  // A different listener must not bypass installation ownership. Routine setup
  // and (below) account recovery still work while the owning daemon is live.
  const secondDaemon = spawnSync(executable, ["serve", "--data", dir, "--listen", "127.0.0.1:0"], { cwd: dir, encoding: "utf8", timeout: 5000 });
  if (secondDaemon.error || secondDaemon.status === 0 || !secondDaemon.stderr.includes("daemon ownership")) throw new Error(`second daemon was not promptly refused: ${secondDaemon.stderr}`);
  const liveSetup = spawnSync(executable, ["setup", "--data", dir, "--listen", listen], { cwd: dir, encoding: "utf8", timeout: 5000 });
  if (liveSetup.error || liveSetup.status !== 0 || !new URL(liveSetup.stdout.trim()).hash) throw new Error(liveSetup.stderr || "setup alongside daemon failed");
  const initialGrant = grant;
  link = liveSetup.stdout.trim();
  grant = new URL(link).hash.slice(1);

  const pageResponse = await fetch(`http://${listen}/register`, { headers: { Accept: "text/html" } });
  const shell = await pageResponse.text();
  if (pageResponse.status !== 200 || !shell.includes("_app/immutable/entry/start.")) throw new Error("registration route did not return the embedded SPA shell");
  if (pageResponse.headers.get("cache-control") !== "no-cache" || !pageResponse.headers.get("content-security-policy")?.includes("sha256-")) {
    throw new Error("SPA shell caching or CSP headers are incorrect");
  }
  if (shell.includes(grant) || shell.includes("opaque-server.key")) throw new Error("SPA shell included protected setup material");

  const missingAsset = await fetch(`http://${listen}/_app/immutable/entry/missing.deadbeef.js`, { headers: { Accept: "text/html" } });
  if (missingAsset.status !== 404 || missingAsset.headers.get("content-type")?.includes("text/html")) throw new Error("missing assets must remain non-HTML 404 responses");
  const wrongMethod = await fetch(`http://${listen}/register`, { method: "POST", headers: { Accept: "text/html" } });
  if (wrongMethod.status !== 405) throw new Error(`unsupported frontend method returned ${wrongMethod.status}, expected 405`);
  const wrongProtocolMethod = await fetch(`http://${listen}/opaque/register/start`);
  if (wrongProtocolMethod.status !== 405) throw new Error(`protocol path returned SPA or wrong status for GET: ${wrongProtocolMethod.status}`);
  const nestedRoute = await fetch(`http://${listen}/dashboard/projects/nested`, { headers: { Accept: "text/html" } });
  if (nestedRoute.status !== 426) throw new Error(`dashboard route over plain HTTP returned ${nestedRoute.status}, expected 426`);
  const plainLogin = await fetch(`http://${listen}/login`, { headers: { Accept: "text/html" } });
  if (plainLogin.status !== 426) throw new Error(`login page over plain HTTP returned ${plainLogin.status}, expected 426`);

  const browserPath = process.env.CHROMIUM_PATH || chromium.executablePath();
  browser = await chromium.launch({ headless: true, executablePath: browserPath, args: ["--no-sandbox"] });
  const context = await browser.newContext();
  const observedURLs = [];
  const registrationOutcomeCodes = [];
  context.on("request", request => observedURLs.push(request.url()));
  context.on("response", async response => {
    if (response.headers()["content-type"]?.includes("application/json")) {
      try {
        const body = await response.json();
        if (typeof body?.code === "string") registrationOutcomeCodes.push(body.code);
      } catch {}
    }
  });

  const failedInitPage = await context.newPage();
  await failedInitPage.addInitScript(() => Object.defineProperty(globalThis, "WebAssembly", { value: undefined }));
  let initRequests = 0;
  const initPageErrors = [];
  const initFailedScripts = [];
  failedInitPage.on("pageerror", error => initPageErrors.push(redact(`${error.name}: ${error.message}`, new URL(failedInitLink).hash.slice(1))));
  failedInitPage.on("console", message => {
    if (message.type() === "error") initPageErrors.push(redact(message.text(), new URL(failedInitLink).hash.slice(1)));
  });
  failedInitPage.on("requestfailed", request => {
    if (request.resourceType() === "script") {
      const url = new URL(request.url());
      initFailedScripts.push(`${url.pathname}: ${redact(request.failure()?.errorText || "request failed")}`);
    }
  });
  failedInitPage.on("request", request => { if (request.method() === "POST") initRequests++; });
  await failedInitPage.addInitScript(() => {
    globalThis.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", event => {
      // The expected WebAssembly initialization error is tested separately; CSP violations are never expected.
      globalThis.__cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
    });
  });
  await navigate(failedInitPage, failedInitLink);
  await failedInitPage.waitForTimeout(100);
  if (await failedInitPage.evaluate(() => globalThis.__cspViolations.length)) throw new Error(`production CSP blocked page styling or resources during the WASM-init failure case: ${await failedInitPage.evaluate(() => globalThis.__cspViolations.join(", "))}`);
  try {
    await failedInitPage.getByLabel("Password").waitFor({ state: "visible", timeout: 10000 });
  } catch {
    const visibleURL = new URL(failedInitPage.url());
    throw new Error(`app-ready failed after page load: ${JSON.stringify({
      pathname: visibleURL.pathname,
      hashPresent: Boolean(visibleURL.hash),
      pageErrors: initPageErrors.slice(0, 5),
      failedScripts: initFailedScripts.slice(0, 5)
    })}`);
  }
  await failedInitPage.getByLabel("Password").fill(testPassword);
  const initChunk = failedInitPage.waitForResponse(isOpaque);
  await failedInitPage.getByRole("button", { name: "Create account" }).click();
  await initChunk;
  try {
    await failedInitPage.getByText(/Check that JavaScript and WebAssembly are enabled/).waitFor({ timeout: 30000 });
  } catch {
    throw new Error(`initialization error was not rendered: ${JSON.stringify({
      status: await failedInitPage.locator('[role="status"]').allTextContents(),
      pageErrors: initPageErrors.slice(0, 5),
      postCount: initRequests
    })}`);
  }
  if (initRequests !== 0) throw new Error("initialization failure attempted an enrollment request");
  if (await failedInitPage.evaluate(() => globalThis.__cspViolations.length)) throw new Error(`CSP violation occurred during the deliberate WASM-init failure case: ${await failedInitPage.evaluate(() => globalThis.__cspViolations.join(", "))}`);
  await failedInitPage.close();

  const noGrantPage = await context.newPage();
  let noGrantPosts = 0;
  noGrantPage.on("request", request => { if (request.method() === "POST") noGrantPosts++; });
  await noGrantPage.goto(`http://${listen}/register`);
  await noGrantPage.getByText(/setup link is incomplete/).waitFor({ timeout: 30000 });
  if (noGrantPosts !== 0) throw new Error("missing grant fell back to an unprotected registration request");
  await noGrantPage.close();

  await checkCredentialForm(context, link, "Create administrator", "Create account");
  const expiredSetup = spawnSync(executable, ["setup", "--data", dir, "--listen", listen, "--grant-ttl", "1s"], { cwd: dir, encoding: "utf8" });
  if (expiredSetup.status !== 0) throw new Error(expiredSetup.stderr || "short-lived setup grant could not be issued");
  const expiredSetupLink = expiredSetup.stdout.trim();
  await new Promise(resolve => setTimeout(resolve, 1100));
  const expiredGrantPage = await context.newPage();
  let expiredGrantPosts = 0;
  expiredGrantPage.on("request", request => {
    if (request.method() === "POST") expiredGrantPosts++;
  });
  await navigate(expiredGrantPage, expiredSetupLink);
  await expiredGrantPage.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  await expiredGrantPage.waitForFunction(() => location.hash === "", null, { timeout: 10000 });
  await expiredGrantPage.getByLabel("Password").fill(testPassword);
  await expiredGrantPage.getByRole("button", { name: "Create account" }).click();
  await expiredGrantPage.getByText(/expired or was already used/).waitFor({ timeout: 30000 });
  if (expiredGrantPosts !== 1) throw new Error("expired registration grant did not fail through one protected OPAQUE request");
  if (await expiredGrantPage.getByLabel("Password").inputValue()) throw new Error("expired grant left password in the registration form");
  await expiredGrantPage.close();

  const invalidGrantPage = await context.newPage();
  const assertInvalidPrivate = watchCredentialSecrets(invalidGrantPage, "invalid-registration-grant", testPassword);
  let invalidGrantPosts = 0;
  invalidGrantPage.on("request", request => {
    if (request.method() === "POST") invalidGrantPosts++;
  });
  await navigate(invalidGrantPage, `http://${listen}/register#invalid-registration-grant`);
  await invalidGrantPage.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  await invalidGrantPage.waitForFunction(() => location.hash === "", null, { timeout: 10000 });
  await invalidGrantPage.getByLabel("Password").fill(testPassword);
  await invalidGrantPage.getByRole("button", { name: "Create account" }).click();
  await invalidGrantPage.getByText(/expired or was already used/).waitFor({ timeout: 30000 });
  if (invalidGrantPosts !== 1) throw new Error("invalid registration grant did not fail through one protected OPAQUE request");
  if (await invalidGrantPage.getByLabel("Password").inputValue()) throw new Error("invalid grant left password in the registration form");
  await assertInvalidPrivate();
  await invalidGrantPage.close();

  // A malformed successful response must fail closed through the registration
  // credential flow: do not submit a finish message and clear the password.
  const malformedPage = await context.newPage();
  let malformedFinishRequests = 0;
  await malformedPage.route("**/opaque/register/start", route =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ value: "malformed" }) }),
  );
  malformedPage.on("request", request => {
    if (new URL(request.url()).pathname === "/opaque/register/finish") malformedFinishRequests++;
  });
  await navigate(malformedPage, failedInitLink, { waitUntil: "domcontentloaded" });
  await malformedPage.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  await malformedPage.getByLabel("Password").fill(testPassword);
  await malformedPage.getByRole("button", { name: "Create account" }).click();
  await malformedPage.getByText(/could not be completed/).waitFor({ timeout: 30000 });
  if (await malformedPage.getByLabel("Password").inputValue()) throw new Error("malformed registration response left password in the form");
  if (malformedFinishRequests !== 0) throw new Error("malformed registration response proceeded to finish");
  await malformedPage.close();

  const page = await context.newPage();
  const postedBodies = [];
  const registrationRequests = [];
  const assertSetupPrivate = watchCredentialSecrets(page, grant, testPassword);
  const grantFragmentAtProtectedStart = [];
  const pageErrors = [];
  const failedScripts = [];
  const failedRequests = [];
  let pageCryptoLoads = 0;
  page.on("pageerror", error => pageErrors.push(redact(`${error.name}: ${error.message}`, grant)));
  page.on("console", message => {
    if (message.type() === "error") pageErrors.push(redact(message.text(), grant));
  });
  page.on("response", response => {
    if (isOpaque(response)) pageCryptoLoads++;
  });
  await page.addInitScript(() => {
    globalThis.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", event => {
      globalThis.__cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
    });
  });
  page.on("requestfailed", request => {
    const url = new URL(request.url());
    failedRequests.push(`${request.resourceType()} ${url.pathname}: ${redact(request.failure()?.errorText || "request failed", grant)}`);
    if (request.resourceType() === "script") {
      failedScripts.push(`${url.pathname}: ${redact(request.failure()?.errorText || "request failed", grant)}`);
    }
  });
  page.on("request", request => {
    if (request.method() === "POST") {
      if (new URL(request.url()).pathname === "/opaque/register/start") {
        grantFragmentAtProtectedStart.push(Boolean(new URL(page.url()).hash));
      }
      const body = request.postData() || "";
      postedBodies.push(body);
      registrationRequests.push({ path: new URL(request.url()).pathname, body: JSON.parse(body) });
    }
  });
  let finishRaceStatuses;
  await page.route("**/opaque/register/finish", async route => {
    const results = await Promise.all([route.fetch(), route.fetch()]);
    finishRaceStatuses = results.map(result => result.status()).sort((a, b) => a - b);
    const accepted = results.find(result => result.status() === 200);
    if (!accepted) throw new Error(`registration race had no accepted request: ${finishRaceStatuses}`);
    await route.fulfill({ response: accepted });
  });
  const response = await navigate(page, link, { waitUntil: "domcontentloaded" });
  const hashAtDOMContentLoaded = Boolean(new URL(page.url()).hash);
  await page.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  await page.waitForTimeout(100);
  if (await page.evaluate(() => globalThis.__cspViolations.length)) throw new Error(`production CSP blocked page styling or resources: ${await page.evaluate(() => globalThis.__cspViolations.join(", "))}`);
  const hashWhenFormReady = Boolean(new URL(page.url()).hash);
  try {
    await page.waitForFunction(() => window.location.hash === "", null, { timeout: 1500 });
  } catch {}
  const hashAfterRetry = Boolean(new URL(page.url()).hash);
  if (hashWhenFormReady || hashAfterRetry || !page.url().endsWith("/register")) {
    const signals = JSON.stringify({
      navigationStatus: response?.status() ?? null,
      hashPresentAtDOMContentLoaded: hashAtDOMContentLoaded,
      passwordFormVisible: true,
      hashPresentWhenFormReady: hashWhenFormReady,
      hashPresentAfterRetry: hashAfterRetry,
      pageErrors: pageErrors.slice(0, 5),
      failedScripts: failedScripts.slice(0, 5),
      failedRequests: failedRequests.slice(0, 5)
    });
    throw new Error(`grant-fragment cleanup failed at app-ready check: ${signals}`);
  }
  await page.getByRole("link", { name: "Return to start" }).click();
  await page.getByRole("link", { name: "Sign in" }).waitFor({ state: "visible", timeout: 30000 });
  await checkFavicons(page);
  await page.getByText(/deploy-manager setup/).waitFor();
  await page.getByRole("link", { name: "Administrator setup instructions" }).press("Enter");
  await page.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  if (new URL(page.url()).hash) throw new Error("client navigation restored the setup grant in the URL");
  if (pageCryptoLoads !== 0) throw new Error("OPAQUE WASM bundle was loaded before registration began");
  await page.getByLabel("Password").fill(testPassword);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("Administrator account created. You can close this page.").waitFor({ timeout: 60000 });
  await assertSetupPrivate();
  await page.waitForTimeout(50);
  if (!pageCryptoLoads) throw new Error("OPAQUE bundle was not loaded when registration started");
  if (JSON.stringify(finishRaceStatuses) !== JSON.stringify([200, 410])) throw new Error(`grant consumption race was not single-use: ${finishRaceStatuses}`);
  if (!registrationOutcomeCodes.includes("auth.registration_started") || !registrationOutcomeCodes.includes("auth.registration_completed")) throw new Error(`registration did not use authentication outcome envelopes: ${registrationOutcomeCodes}`);
  if (observedURLs.some(url => url.includes(grant))) throw new Error("registration grant leaked into a browser request URL");
  const registrationStarts = registrationRequests.filter(request => request.path === "/opaque/register/start");
  const registrationFinishes = registrationRequests.filter(request => request.path === "/opaque/register/finish");
  if (grantFragmentAtProtectedStart.some(Boolean)) throw new Error("registration submitted its protected grant before flow-owned fragment cleanup");
  if (!registrationStarts.length || registrationStarts.some(request => request.body.grant !== grant || request.body.transaction)) throw new Error("setup grant was not confined to registration-start requests");
  if (!registrationFinishes.length || registrationFinishes.some(request => request.body.grant || typeof request.body.transaction !== "string" || !request.body.transaction)) throw new Error("registration finish was not bound to its one-use transaction handle");
  if (await context.cookies().then(cookies => cookies.length)) throw new Error("registration unexpectedly issued a session cookie");
  for (const body of postedBodies) {
    if (body.includes("Correct horse battery staple") || body.includes("clientRegistrationState") || body.includes("exportKey") || body.includes("sessionKey")) {
      throw new Error("browser transmitted a password or local OPAQUE secret state");
    }
  }
  const consumedGrant = await fetch(`http://${listen}/opaque/register/start`, {
    method: "POST",
    headers: { Origin: `http://${listen}`, "Content-Type": "application/json" },
    body: JSON.stringify({ grant, value: "AA" })
  });
  if (consumedGrant.status !== 410) throw new Error(`consumed grant was not disabled: ${consumedGrant.status}`);
  const signupClosed = await fetch(`http://${listen}/opaque/register/start`, {
    method: "POST",
    headers: { Origin: `http://${listen}`, "Content-Type": "application/json" },
    body: JSON.stringify({ grant: new URL(failedInitLink).hash.slice(1), value: "AA" })
  });
  if (signupClosed.status !== 410) throw new Error(`registration remained open after account creation: ${signupClosed.status}`);
  const issuedTokens = [grant, initialGrant, new URL(failedInitLink).hash.slice(1)];
  if ([...issuedTokens, testPassword, "short-test", "invalid-registration-grant", new URL(expiredSetupLink).hash.slice(1)].some(token => serverOutput.includes(token)))
    throw new Error("Setup secrets appeared in routine application logs");

  server.kill("SIGTERM");
  await once(server, "exit");
  await startServer();
  const secondSetup = spawnSync(executable, ["setup", "--data", dir, "--listen", listen], { cwd: dir, encoding: "utf8" });
  if (secondSetup.status === 0) throw new Error("CLI issued a new grant after administrator registration");
  const restartGrant = await fetch(`http://${listen}/opaque/register/start`, {
    method: "POST",
    headers: { Origin: `http://${listen}`, "Content-Type": "application/json" },
    body: JSON.stringify({ grant, value: "AA" })
  });
  if (restartGrant.status !== 410) throw new Error(`administrator state was not durable across restart: ${restartGrant.status}`);

  // Login and session behavior is exercised over real TLS so Secure cookies are never weakened for tests.
  server.kill("SIGTERM");
  await once(server, "exit");
  const secureListen = "127.0.0.1:18438";
  const cert = join(dir, "localhost.crt");
  const key = join(dir, "localhost.key");
  const secureOrigin = `https://127.0.0.1:${secureListen.split(":")[1]}`;
  const certificate = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-days", "1"], { encoding: "utf8" });
  if (certificate.status !== 0) throw new Error(certificate.stderr || "Could not create test TLS certificate");
  server = spawn(executable, ["serve", "--data", dir, "--listen", secureListen, "--tls-cert", cert, "--tls-key", key, "--origin", secureOrigin, "--login-ttl", "3s", "--session-ttl", "30s", "--recent-auth-ttl", "1s", "--auth-rate-per-minute", "100"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", chunk => { serverOutput += chunk.toString(); });
  server.stderr.on("data", chunk => { serverOutput += chunk.toString(); });
  await new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = async () => {
      try {
        if (await httpsStatus("127.0.0.1", Number(secureListen.split(":")[1]), "/login", { Accept: "text/html" }) === 200) return resolve();
      } catch {}
      if (Date.now() - started > 10000) return reject(new Error(`HTTPS application did not start: ${serverOutput}`));
      setTimeout(poll, 100);
    };
    poll();
  });
  const wrongHost = await httpsStatus("127.0.0.1", Number(secureListen.split(":")[1]), "/login", { Accept: "text/html", Host: "attacker.example" });
  if (wrongHost !== 421) throw new Error(`non-canonical Host header returned ${wrongHost}, expected 421`);
  const crossOriginLogin = await httpsPostStatus("127.0.0.1", Number(secureListen.split(":")[1]), "/opaque/login/start", "https://attacker.example", { value: "AA" });
  if (crossOriginLogin !== 403) throw new Error(`cross-origin login start returned ${crossOriginLogin}, expected 403`);

  const authContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const authPage = await authContext.newPage();
  const authBodies = [];
  const authCryptoAssets = [];
  const authOutcomeCodes = [];
  await authPage.addInitScript(() => {
    globalThis.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", event => globalThis.__cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`));
  });
  authPage.on("request", request => {
    if (request.method() === "POST") authBodies.push(request.postData() || "");
  });
  authPage.on("response", response => {
    if (isOpaque(response)) authCryptoAssets.push(response.url());
    if (response.headers()["content-type"]?.includes("application/json")) {
      void response.json().then(body => {
        if (typeof body?.code === "string") authOutcomeCodes.push(body.code);
      }).catch(() => {});
    }
  });
  await authPage.goto(`${secureOrigin}/dashboard/projects/nested`, { waitUntil: "domcontentloaded" });
  await authPage.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  if (await authPage.evaluate(() => globalThis.__cspViolations.length)) throw new Error(`CSP blocked login resources: ${await authPage.evaluate(() => globalThis.__cspViolations.join(", "))}`);
  const unauthOutcome = await authPage.evaluate(async () => {
    const response = await fetch("/api/session");
    return { status: response.status, body: await response.json() };
  });
  if (unauthOutcome.status !== 401 || unauthOutcome.body.code !== "auth.session_required" || unauthOutcome.body.data !== null) throw new Error(`direct unauthenticated session read returned an unexpected outcome: ${JSON.stringify(unauthOutcome)}`);
  if (authCryptoAssets.length) throw new Error("dashboard/login loaded OPAQUE before an authentication attempt");

  // Hold the SPA out of the picture: the shell itself must paint the saved palette.
  const shellPage = await authContext.newPage();
  await shellPage.route("**/*.js", route => route.abort());
  for (const theme of ["light", "dark"]) {
    await authPage.evaluate(value => localStorage.setItem("theme", value), theme);
    await shellPage.goto(secureOrigin);
    const canvas = await shellPage.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    if (canvas !== (theme === "dark" ? "rgb(16, 21, 21)" : "rgb(247, 248, 249)"))
      throw new Error(`Wrong ${theme} canvas before SPA startup: ${canvas}`);
    for (const width of [1280, 320]) {
      await authPage.setViewportSize({ width, height: 800 });
      await authPage.goto(secureOrigin);
      const signIn = authPage.getByRole("link", { name: "Sign in" });
      await signIn.waitFor();
      if (await authPage.evaluate(() => getComputedStyle(document.documentElement).colorScheme) !== theme)
        throw new Error(`Landing page lost ${theme} theme at ${width}px`);
      await checkBrand(authPage);
      await assertFitsViewport(authPage, "Landing page");
      await authPage.keyboard.press("Tab");
      if (!await signIn.evaluate(node => node.matches(":focus-visible") && parseFloat(getComputedStyle(node).outlineWidth) >= 2))
        throw new Error("Sign in lacks visible keyboard focus");
      await authPage.keyboard.press("Tab");
      if (!await authPage.getByRole("link", { name: "Administrator setup instructions" }).evaluate(node => node.matches(":focus-visible")))
        throw new Error("Setup link missing from keyboard navigation");
      await authPage.keyboard.press("Shift+Tab");
      await authPage.keyboard.press("Enter");
      const password = authPage.getByLabel("Password");
      await password.waitFor();
      await assertFitsViewport(authPage, "Sign in");
      await compareCredentialFields(password, width, "Sign in");
      await checkBrand(authPage);
      if (await password.evaluate(node => getComputedStyle(node).colorScheme) !== theme ||
          await password.getAttribute("autocomplete") !== "current-password")
        throw new Error(`Sign-in theme or autocomplete lost at ${width}px`);
      for (const control of [password, authPage.getByRole("button", { name: "Sign in" })]) {
        await authPage.keyboard.press("Tab");
        if (!await control.evaluate(node => node.matches(":focus-visible") && parseFloat(getComputedStyle(node).outlineWidth) >= 2))
          throw new Error("Sign-in control lacks visible keyboard focus");
      }
    }
  }
  await shellPage.close();
  if (authCryptoAssets.length || await authPage.evaluate(() => getComputedStyle(document.documentElement).colorScheme !== "dark"))
    throw new Error("Public navigation loaded crypto or lost the saved theme");
  await authPage.getByLabel("Password").fill("Wrong password 2026!");
  await authPage.keyboard.press("Enter");
  await authPage.getByText("Sign-in failed. Check your password and try again.").waitFor({ timeout: 30000 });
  await assertFitsViewport(authPage, "Rejected sign-in");
  if (!await authPage.getByLabel("Password").evaluate(node => !node.value && node.matches(":focus")))
    throw new Error("Rejected sign-in did not return focus to an empty password field");
  await authPage.setViewportSize({ width: 1280, height: 800 });
  if (authCryptoAssets.length !== 1) throw new Error(`login did not load exactly one lazy OPAQUE asset: ${authCryptoAssets.length}`);
  if ((await authContext.cookies()).length) throw new Error("incorrect password created a session cookie");

  const unavailable = await authContext.newPage();
  await unavailable.setViewportSize({ width: 320, height: 640 });
  await unavailable.goto(`${secureOrigin}/login`);
  const retryPassword = unavailable.getByLabel("Password");
  await retryPassword.fill("Unavailable sign-in resource");
  let loginRequests = 0;
  unavailable.on("request", request => {
    if (request.method() === "POST") loginRequests++;
  });
  await unavailable.route(authCryptoAssets[0], async route => {
    if (!await retryPassword.isDisabled() || !await unavailable.getByRole("button").isDisabled())
      throw new Error("Sign-in controls still enabled during initialization");
    await route.abort();
  }, { times: 1 });
  await retryPassword.press("Enter");
  await unavailable.getByRole("status").filter({ hasText: /reload/i }).waitFor();
  await assertFitsViewport(unavailable, "Unavailable sign-in");
  if (loginRequests || await retryPassword.inputValue()) throw new Error("Unavailable sign-in did not fail closed");
  await unavailable.reload();
  await retryPassword.fill("Incorrect password after reload");
  await retryPassword.press("Enter");
  await unavailable.getByText("Sign-in failed. Check your password and try again.").waitFor();
  await unavailable.close();

  let expiredHandshakeStatus;
  const expiredHandshake = new Promise(resolve => { expiredHandshakeStatus = resolve; });
  await authPage.route("**/opaque/login/finish", async route => {
    await new Promise(resolve => setTimeout(resolve, 3200));
    const response = await route.fetch();
    expiredHandshakeStatus(response.status());
    await route.fulfill({ response });
  });
  await authPage.getByLabel("Password").fill(testPassword);
  await authPage.getByRole("button", { name: "Sign in" }).click();
  const expiredStatus = await expiredHandshake;
  await authPage.waitForFunction(() => document.querySelector('[role="status"]')?.textContent?.includes("Sign-in failed"), null, { timeout: 30000 });
  if (expiredStatus !== 401 || (await authContext.cookies()).length) throw new Error(`expired login handshake returned ${expiredStatus} or issued a cookie`);
  await authPage.unroute("**/opaque/login/finish");

  let tamperedResponse;
  let finishTampered;
  const tamperedCompletion = new Promise(resolve => { finishTampered = resolve; });
  await authPage.route("**/opaque/login/finish", async route => {
    const body = JSON.parse(route.request().postData());
    const bytes = Buffer.from(body.value.replaceAll("-", "+").replaceAll("_", "/"), "base64");
    bytes[0] ^= 1;
    body.value = bytes.toString("base64url");
    tamperedResponse = await route.fetch({ postData: JSON.stringify(body) });
    await route.fulfill({ response: tamperedResponse });
    finishTampered(tamperedResponse.status());
  });
  await authPage.getByLabel("Password").fill(testPassword);
  await authPage.getByRole("button", { name: "Sign in" }).click();
  await authPage.waitForFunction(() => document.querySelector('[role="status"]')?.textContent?.includes("Sign-in failed"), null, { timeout: 30000 });
  const tamperedStatus = await tamperedCompletion;
  if (tamperedStatus !== 401 || (await authContext.cookies()).length) throw new Error(`tampered KE3 authenticated or issued a cookie (status ${tamperedStatus}, cookies ${(await authContext.cookies()).length})`);
  await authPage.unroute("**/opaque/login/finish");

  let finishBody;
  await authPage.route("**/opaque/login/finish", async route => {
    finishBody = route.request().postData();
    await route.continue();
  });
  await authPage.getByLabel("Password").fill(testPassword);
  await authPage.getByRole("button", { name: "Sign in" }).click();
  await authPage.getByText(/signed in/).waitFor({ timeout: 30000 });
  await authPage.getByRole("button", { name: "Switch to light theme" }).press("Enter");
  await authPage.waitForTimeout(1200);
  const staleAuthChange = await authPage.evaluate(async () => (await fetch("/opaque/password/change/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: "AA" }) })).status);
  if (staleAuthChange !== 401) throw new Error(`password change accepted stale OPAQUE authentication (${staleAuthChange})`);
  if (await authPage.evaluate(() => globalThis.__cspViolations.length)) throw new Error(`CSP blocked dashboard resources: ${await authPage.evaluate(() => globalThis.__cspViolations.join(", "))}`);
  const sessionCookie = (await authContext.cookies()).find(cookie => cookie.name === "__Host-deploy-manager-session");
  if (!sessionCookie || !sessionCookie.secure || !sessionCookie.httpOnly || sessionCookie.sameSite !== "Strict") throw new Error("session cookie attributes are not Secure, HttpOnly, and SameSite=Strict");
  if (!finishBody || finishBody.includes(testPassword) || finishBody.includes("clientLoginState") || finishBody.includes("sessionKey")) throw new Error("login transmitted password or local OPAQUE secret state");
  const authenticated = await authPage.evaluate(async () => (await fetch("/api/session")).status);
  if (authenticated !== 200) throw new Error(`authenticated session check returned ${authenticated}`);
  if (!authOutcomeCodes.includes("auth.login_started") || !authOutcomeCodes.includes("auth.login_completed") || !authOutcomeCodes.includes("auth.login_failed") || !authOutcomeCodes.includes("auth.session_valid")) throw new Error(`browser authentication did not use expected outcomes: ${authOutcomeCodes}`);
  authCryptoAssets.length = 0;
  await authPage.goto(`${secureOrigin}/dashboard/projects/nested`, { waitUntil: "domcontentloaded" });
  await authPage.getByText(/Project not found|This project no longer exists/i).waitFor({ timeout: 30000 });
  if (!await authPage.evaluate(async () => (await document.fonts.load("700 16px Inter")).length > 0)) throw new Error("dashboard font unavailable");
  const button = name => authPage.getByRole("button", { name, exact: true });
  await checkBrand(authPage);
  await authPage.setViewportSize({ width: 320, height: 800 });
  await checkBrand(authPage);
  await authPage.setViewportSize({ width: 1280, height: 800 });
  await button("Switch to dark theme").click({ timeout: 5000 });
  await authPage.reload();
  await button("Switch to light theme").waitFor();
  if (await authPage.evaluate(() => getComputedStyle(document.documentElement).colorScheme !== "dark")) throw new Error("dark theme lost on reload");
  await checkBrand(authPage);
  await authPage.setViewportSize({ width: 320, height: 800 });
  await checkBrand(authPage);
  const menu = button("Menu");
  await menu.press("Enter");
  const keys = authPage.getByRole("navigation", { name: "Dashboard" }).getByRole("link", { name: "Repository keys" });
  await keys.press("Escape");
  await keys.waitFor({ state: "hidden" });
  if (!await menu.evaluate(el => el.matches(":focus"))) throw new Error("navigation did not return focus");
  await menu.press("Enter");
  await keys.press("Enter");
  await authPage.waitForURL("**/dashboard/keys");
  await authPage.reload();
  await authPage.getByRole("heading", { name: "Repository keys" }).waitFor();
  await assertFitsViewport(authPage, "Dashboard");
  await button("Account").press("Enter");
  await button("Sign out").press("Escape");
  if (!await button("Account").evaluate(el => el.matches(":focus"))) throw new Error("account did not return focus");
  await button("Switch to light theme").click();
  if (authCryptoAssets.length) throw new Error("dashboard navigation loaded OPAQUE");
  await authPage.setViewportSize({ width: 1280, height: 900 });
  await authPage.waitForTimeout(50);
  await authPage.getByRole("heading", { name: "Repository keys" }).waitFor({ timeout: 30000 });
  await button("Generate key").press("Enter", { timeout: 5000 });
  await authPage.getByLabel("Key name").fill("generated integration key");
  await authPage.getByRole("button", { name: "Create Ed25519 key" }).click();
  await authPage.getByText("generated integration key").waitFor({ timeout: 30000 });
  await authPage.getByRole("dialog").waitFor({ state: "detached" });
  await authPage.setViewportSize({ width: 320, height: 720 });
  await button("Switch to dark theme").click();
  const publicText = await authPage.locator("li code").innerText();
  await authPage.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: secureOrigin });
  await button("Copy public key").press("Enter");
  await authPage.getByRole("status").filter({ hasText: "Public key copied." }).waitFor();
  if (await authPage.evaluate(() => navigator.clipboard.readText()) !== publicText) throw new Error("copied wrong public key");
  await authPage.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
  await button("Copy public key").press("Enter");
  await authPage.getByRole("status").filter({ hasText: "Copy the selected public key manually." }).waitFor();
  if (await authPage.evaluate(() => getSelection().toString()) !== publicText) throw new Error("manual copy selection incomplete");
  await assertFitsViewport(authPage, "Key list");
  await authPage.evaluate(() => { delete navigator.clipboard; });
  await button("Switch to light theme").click();
  await authPage.setViewportSize({ width: 1280, height: 900 });
  await button("Import key").press("Enter");
  const rejectedKeyText = "-----BEGIN ENCRYPTED PRIVATE KEY-----\nnot-a-key\n-----END ENCRYPTED PRIVATE KEY-----";
  await authPage.getByLabel("Name for imported key").fill("rejected key");
  await authPage.getByLabel("Private key").fill(rejectedKeyText);
  const rejectedKeyStartedAt = Date.now();
  const rejectedKeyResponsePromise = authPage.waitForResponse(response =>
    response.url().endsWith("/api/repository-keys") && response.request().method() === "POST"
  );
  await authPage.getByRole("button", { name: "Import private key" }).click();
  const rejectedKeyResponse = await rejectedKeyResponsePromise;
  const rejectedKeyResponseMs = Date.now() - rejectedKeyStartedAt;
  try {
    await authPage.getByRole("alert").waitFor({ timeout: 2500 });
  } catch {
    const state = await authPage.evaluate(() => ({
      url: location.href,
      alerts: [...document.querySelectorAll('[role="alert"]')].map(alert => alert.textContent?.trim()),
      importButtonDisabled: [...document.querySelectorAll("button")].find(button => button.textContent?.includes("Import private key"))?.disabled
    }));
    throw new Error(`rejected repository key response ${rejectedKeyResponse.status()} arrived in ${rejectedKeyResponseMs}ms but no alert remained visible: ${JSON.stringify(state)}`);
  }
  if (rejectedKeyResponse.ok()) throw new Error(`invalid encrypted repository key unexpectedly succeeded (${rejectedKeyResponse.status()})`);
  if (await authPage.getByLabel("Private key").inputValue()) throw new Error("rejected key remained in form");
  await authPage.waitForTimeout(250);
  const alertAfterListRefresh = await authPage.evaluate(() => document.querySelector('[role="alert"]')?.textContent?.trim() ?? "");
  if (!alertAfterListRefresh) throw new Error(`rejected repository key response ${rejectedKeyResponse.status()} arrived in ${rejectedKeyResponseMs}ms, but its alert was cleared by a later UI update`);
  console.log(`invalid-key POST returned HTTP ${rejectedKeyResponse.status()} in ${rejectedKeyResponseMs}ms; alert persisted through list refresh`);
  const refreshStatus = await authPage.evaluate(async () => (await fetch("/api/repository-keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "subscription refresh regression key", generate: true })
  })).status);
  if (refreshStatus < 200 || refreshStatus >= 300) throw new Error(`could not trigger repository-key subscription refresh (${refreshStatus})`);
  await authPage.getByText("subscription refresh regression key").waitFor({ timeout: 5000 });
  if (!(await authPage.evaluate(() => document.querySelector('[role="alert"]')?.textContent?.trim()))) throw new Error("repository-key refresh cleared the rejected-key alert");
  if ((await authPage.locator("body").innerText()).includes("not-a-key")) throw new Error("rejected private key was echoed into the dashboard");
  const importedPair = generateKeyPairSync("ed25519");
  const importedPrivateKey = importedPair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  await authPage.getByLabel("Name for imported key").fill("imported integration key");
  await authPage.getByLabel("Private key").fill(importedPrivateKey);
  await authPage.getByRole("button", { name: "Import private key" }).click();
  await authPage.getByText("imported integration key").waitFor({ timeout: 30000 });
  await authPage.getByRole("dialog").waitFor({ state: "detached" });
  await button("Import key").press("Enter");
  if (await authPage.getByLabel("Private key").inputValue()) throw new Error("imported private key remained in the browser form");
  await authPage.keyboard.press("Escape");
  const listedKeys = await authPage.evaluate(async () => (await (await fetch("/api/repository-keys")).json()).data);
  if (listedKeys.length !== 3 || listedKeys.some(key => !key.publicKey || !key.fingerprint || Object.keys(key).some(field => /private|ciphertext/i.test(field)))) throw new Error("key list did not contain only public metadata");
  if ((await authPage.locator("body").innerText()).includes(importedPrivateKey)) throw new Error("private key appeared in dashboard content");
  for (const suffix of ["state.sqlite", "state.sqlite-wal"]) {
    try { if ((await readFile(join(dir, suffix))).includes(Buffer.from(importedPrivateKey))) throw new Error("private key appeared in SQLite database/WAL"); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  if (serverOutput.includes(importedPrivateKey)) throw new Error("private key appeared in application logs");
  const repositoryKeysBeforeCredentials = repositoryKeyState();
  if (repositoryKeysBeforeCredentials.keys.length !== 3 || repositoryKeysBeforeCredentials.keys.some(key => !key.usable)) throw new Error("saved repository keys could not be decrypted and used in-process");
  await authPage.reload({ waitUntil: "domcontentloaded" });
  await authPage.getByRole("heading", { name: "Repository keys" }).waitFor({ timeout: 30000 });
  await authPage.waitForFunction(async () => (await fetch("/api/session")).status === 401, null, { timeout: 35000 });
  const expiredLogout = await authPage.evaluate(async () => (await fetch("/api/logout", { method: "POST" })).status);
  if (expiredLogout !== 200) throw new Error(`logout after session expiry returned ${expiredLogout}`);
  await authPage.goto(`${secureOrigin}/login`, { waitUntil: "domcontentloaded" });
  try {
    await authPage.locator("#password").waitFor({ state: "visible", timeout: 10000 });
  } catch {
    const state = await authPage.evaluate(() => ({ url: location.href, title: document.title, text: document.body.innerText.slice(0, 500) }));
    throw new Error(`login page did not appear after session expiry: ${JSON.stringify(state)}`);
  }
  await authPage.getByLabel("Password").fill(testPassword);
  await authPage.getByRole("button", { name: "Sign in" }).click();
  await authPage.getByText(/signed in/).waitFor({ timeout: 30000 });
  const finish = JSON.parse(finishBody);
  const replay = await authPage.evaluate(async payload => (await fetch("/opaque/login/finish", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload })).status, JSON.stringify(finish));
  if (replay !== 401) throw new Error(`replayed KE3 returned ${replay}, expected 401`);
  const crossOriginStatus = await new Promise((resolve, reject) => {
    const req = httpsRequest({ hostname: "127.0.0.1", port: Number(secureListen.split(":")[1]), path: "/api/logout", method: "POST", rejectUnauthorized: false, headers: { Origin: "https://attacker.example", Cookie: `${sessionCookie.name}=${sessionCookie.value}` } }, response => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
    req.on("error", reject);
    req.end();
  });
  if (crossOriginStatus !== 403) throw new Error(`cross-origin logout returned ${crossOriginStatus}, expected 403`);
  await button("Account").click();
  await authPage.getByRole("button", { name: "Sign out" }).click();
  await authPage.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  if (await authPage.evaluate(async () => (await fetch("/api/session")).status) !== 401) throw new Error("logout did not revoke the server session");

  const unauthenticatedChange = await authPage.evaluate(async () => (await fetch("/opaque/password/change/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: "AA" }) })).status);
  if (unauthenticatedChange !== 401) throw new Error(`password change without recent OPAQUE auth returned ${unauthenticatedChange}`);
  await authPage.getByLabel("Password").fill(testPassword);
  await authPage.getByRole("button", { name: "Sign in" }).click();
  await authPage.getByText(/signed in/).waitFor({ timeout: 30000 });

  const inflightContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const inflightPage = await inflightContext.newPage();
  await inflightPage.goto(`${secureOrigin}/login`, { waitUntil: "domcontentloaded" });
  let staleLogin;
  await inflightPage.route("**/opaque/login/finish", async route => {
    staleLogin = JSON.parse(route.request().postData());
    await route.fulfill({ status: 503, body: "held for credential replacement" });
  });
  await inflightPage.getByLabel("Password").fill(testPassword);
  await inflightPage.getByRole("button", { name: "Sign in" }).click();
  await inflightPage.getByText("Sign-in could not be completed. Check your connection and try again.").waitFor({ timeout: 30000 });
  if (!staleLogin?.transaction) throw new Error("could not create a pre-replacement login handshake");
  const secondSessionContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const secondSessionPage = await secondSessionContext.newPage();
  await secondSessionPage.goto(`${secureOrigin}/login`, { waitUntil: "domcontentloaded" });
  await secondSessionPage.getByLabel("Password").fill(testPassword);
  await secondSessionPage.getByRole("button", { name: "Sign in" }).click();
  await secondSessionPage.getByText(/signed in/).waitFor({ timeout: 30000 });

  const passwordChangeBodies = [];
  const passwordLoginResults = [];
  authPage.on("request", request => { if (request.method() === "POST") passwordChangeBodies.push(request.postData() || ""); });
  authPage.on("response", response => { if (response.url().includes("/opaque/login/")) passwordLoginResults.push(`${new URL(response.url()).pathname}:${response.status()}`); });
  await button("Account").click();
  await authPage.getByRole("link", { name: "Change password" }).click();
  await authPage.waitForURL("**/account/password");
  const currentField = authPage.getByLabel("Current password");
  const nextField = authPage.getByLabel("New password");
  const backToDashboard = authPage.getByRole("link", { name: /Dashboard/ });
  await checkFaviconLinks(authPage);
  for (const theme of ["light", "dark"]) {
    await currentField.waitFor();
    if (await authPage.evaluate(() => getComputedStyle(document.documentElement).colorScheme) !== theme)
      throw new Error(`Password page lost ${theme} theme`);
    for (const width of [1280, 320]) {
      await authPage.setViewportSize({ width, height: 800 });
      await assertFitsViewport(authPage, "Change password");
    }
    if (theme === "light") {
      await backToDashboard.press("Enter");
      await button("Switch to dark theme").press("Enter");
      await button("Account").press("Enter");
      await authPage.getByRole("link", { name: "Change password" }).press("Enter");
    }
  }
  await backToDashboard.press("Tab");
  if (!await currentField.evaluate(el => el.matches(":focus-visible"))) throw new Error("Missing password keyboard focus");
  await currentField.fill("Rejected current password");
  const changedPassword = "A new and very secure password 2026!";
  await nextField.fill(changedPassword);
  await nextField.press("Enter");
  await authPage.getByRole("alert").filter({ hasText: /password was not accepted/i }).waitFor();
  if (!await currentField.evaluate(el => el === document.activeElement) || await currentField.inputValue() || await nextField.inputValue())
    throw new Error("Rejected change must clear passwords and focus the retry field");
  await authPage.setViewportSize({ width: 1280, height: 900 });
  await currentField.fill(testPassword);
  await authPage.getByLabel("New password").fill(changedPassword);
  await authPage.getByRole("button", { name: "Change password" }).click();
  await authPage.getByText(/Password changed/).waitFor({ timeout: 60000 });
  if (!await authPage.getByRole("button", { name: "Continue to sign in" }).evaluate(el => el === document.activeElement))
    throw new Error("Password change did not move focus to sign-in");
  await authPage.waitForTimeout(50);
  if (!authOutcomeCodes.includes("auth.password_change_started") || !authOutcomeCodes.includes("auth.password_changed")) throw new Error(`password change did not use authentication outcome envelopes: ${authOutcomeCodes}`);
  if (JSON.stringify(repositoryKeyState()) !== JSON.stringify(repositoryKeysBeforeCredentials)) throw new Error("password change altered repository key master/ciphertext or usability");
  if (await authPage.evaluate(async () => (await fetch("/api/session")).status) !== 401) throw new Error("credential replacement did not revoke the current session");
  if (await secondSessionPage.evaluate(async () => (await fetch("/api/session")).status) !== 401) throw new Error("credential replacement did not revoke another active session");
  if (passwordChangeBodies.some(body => body.includes(testPassword) || body.includes(changedPassword) || body.includes("clientLoginState") || body.includes("clientRegistrationState") || body.includes("sessionKey"))) throw new Error("password change sent a password or local OPAQUE secret state");
  const staleStatus = await authPage.evaluate(async payload => (await fetch("/opaque/login/finish", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload })).status, JSON.stringify(staleLogin));
  if (staleStatus !== 401) throw new Error(`pre-replacement login handshake issued a stale session (${staleStatus})`);
  await inflightContext.close();
  await secondSessionContext.close();
  testPassword = changedPassword;
  await authPage.getByRole("button", { name: "Continue to sign in" }).click();
  await authPage.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  await authPage.getByLabel("Password").fill("Correct horse battery staple 2026!");
  await authPage.getByRole("button", { name: "Sign in" }).click();
  await authPage.getByText("Sign-in failed. Check your password and try again.").waitFor({ timeout: 30000 });
  await authPage.getByLabel("Password").fill(testPassword);
  await authPage.getByRole("button", { name: "Sign in" }).click();
  try { await authPage.getByText(/signed in/).waitFor({ timeout: 30000 }); }
  catch { throw new Error(`new password login failed: ${await authPage.locator('[role="status"]').allTextContents()} (${passwordLoginResults.join(",")})`); }
  const oldCookie = (await authContext.cookies()).find(cookie => cookie.name === "__Host-deploy-manager-session");
  if (!oldCookie) throw new Error("could not capture active session before restart");

  const pendingContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const pendingPage = await pendingContext.newPage();
  await pendingPage.goto(`${secureOrigin}/login`, { waitUntil: "domcontentloaded" });
  await pendingPage.getByLabel("Password").waitFor({ state: "visible", timeout: 30000 });
  let interruptedLogin;
  await pendingPage.route("**/opaque/login/finish", async route => {
    interruptedLogin = JSON.parse(route.request().postData());
    await route.fulfill({ status: 503, body: "interrupted" });
  });
  await pendingPage.getByLabel("Password").fill(testPassword);
  await pendingPage.getByRole("button", { name: "Sign in" }).click();
  await pendingPage.getByText("Sign-in could not be completed. Check your connection and try again.").waitFor({ timeout: 30000 });
  if (!interruptedLogin?.transaction) throw new Error("could not create the pending login used for restart coverage");

  server.kill("SIGTERM");
  await once(server, "exit");
  server = spawn(executable, ["serve", "--listen", secureListen, "--tls-cert", cert, "--tls-key", key, "--recent-auth-ttl", "1s", "--auth-rate-per-minute", "100"], { cwd: dir, env: { ...process.env, DM_DATA: dir, DM_ORIGIN: secureOrigin }, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", chunk => { serverOutput += chunk.toString(); });
  server.stderr.on("data", chunk => { serverOutput += chunk.toString(); });
  await new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = async () => {
      try {
        if (await httpsStatus("127.0.0.1", Number(secureListen.split(":")[1]), "/api/session", { Cookie: `${oldCookie.name}=${oldCookie.value}` }) === 401) return resolve();
      } catch {}
      if (Date.now() - started > 10000) return reject(new Error(`HTTPS application did not restart: ${serverOutput}`));
      setTimeout(poll, 100);
    };
    poll();
  });
  if (JSON.stringify(repositoryKeyState()) !== JSON.stringify(repositoryKeysBeforeCredentials)) throw new Error("repository keys did not survive application restart");
  const interruptedStatus = await httpsPostStatus("127.0.0.1", Number(secureListen.split(":")[1]), "/opaque/login/finish", secureOrigin, interruptedLogin);
  if (interruptedStatus !== 401) throw new Error(`pre-restart login handshake survived restart: ${interruptedStatus}`);
  await pendingContext.close();

  const expiredRecoveryCommand = spawnSync(executable, ["recover", "--listen", secureListen, "--grant-ttl", "1s"], { cwd: dir, env: { ...process.env, DM_DATA: dir, DM_ORIGIN: secureOrigin }, encoding: "utf8" });
  if (expiredRecoveryCommand.status !== 0) throw new Error(expiredRecoveryCommand.stderr || "short recovery CLI failed");
  const expiredGrant = new URL(expiredRecoveryCommand.stdout.trim()).hash.slice(1);
  await new Promise(resolve => setTimeout(resolve, 1100));
  const expiredRecoveryStatus = await httpsPostStatus("127.0.0.1", Number(secureListen.split(":")[1]), "/opaque/register/start", secureOrigin, { grant: expiredGrant, value: "AA" });
  if (expiredRecoveryStatus !== 410) throw new Error(`expired recovery grant returned ${expiredRecoveryStatus}, expected 410`);
  const recoveryCommand = spawnSync(executable, ["recover", "--listen", secureListen], { cwd: dir, env: { ...process.env, DM_DATA: dir, DM_ORIGIN: secureOrigin }, encoding: "utf8" });
  if (recoveryCommand.status !== 0) throw new Error(recoveryCommand.stderr || "recovery CLI failed");
  const recoveryLink = recoveryCommand.stdout.trim();
  const recoveryURL = new URL(recoveryLink);
  const recoveryGrant = recoveryURL.hash.slice(1);
  if (recoveryURL.pathname !== "/recover" || recoveryURL.origin !== secureOrigin || !recoveryGrant || recoveryURL.search) throw new Error("recovery CLI did not issue a fragment-only recovery URL");
  const recoveryContext = await browser.newContext({ ignoreHTTPSErrors: true });
  await checkCredentialForm(recoveryContext, recoveryLink, "Recover administrator", "Replace password");
  const recoveryPage = await recoveryContext.newPage();
  const recoveredPassword = "Recovered with a stronger password 2026!";
  const assertRecoveryPrivate = watchCredentialSecrets(recoveryPage, recoveryGrant, recoveredPassword);
  const recoveryBodies = [];
  const recoveryURLs = [];
  const recoveryRequests = [];
  const recoveryOutcomeCodes = [];
  recoveryPage.on("response", async response => {
    if (!response.headers()["content-type"]?.includes("application/json")) return;
    try {
      const body = await response.json();
      if (typeof body?.code === "string") recoveryOutcomeCodes.push(body.code);
    } catch {}
  });
  recoveryPage.on("request", request => {
    recoveryURLs.push(request.url());
    if (request.method() === "POST") {
      const body = request.postData() || "";
      recoveryBodies.push(body);
      recoveryRequests.push({ path: new URL(request.url()).pathname, body: JSON.parse(body) });
    }
  });
  await recoveryPage.goto(recoveryLink, { waitUntil: "domcontentloaded" });
  await recoveryPage.getByLabel("Replace password").waitFor({ state: "visible", timeout: 30000 });
  await recoveryPage.waitForFunction(() => location.hash === "", null, { timeout: 10000 });
  if (recoveryPage.url().includes(recoveryGrant)) throw new Error("recovery grant remained in the visible URL");
  await recoveryPage.getByLabel("Replace password").fill(recoveredPassword);
  const injectedFailure = spawnSync("go", ["run", join(root, "tests/fault/sqlite-trigger.go"), join(dir, "state.sqlite"), "install"], { cwd: root, encoding: "utf8" });
  if (injectedFailure.status !== 0) throw new Error(injectedFailure.stderr || "could not install replacement fault injection");
  await recoveryPage.getByRole("button", { name: "Replace password" }).click();
  await recoveryPage.getByText("Recovery could not be completed. Check your connection and try again.").waitFor({ timeout: 30000 });
  await assertRecoveryPrivate();
  const preservedContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const preservedPage = await preservedContext.newPage();
  await preservedPage.goto(`${secureOrigin}/login`, { waitUntil: "domcontentloaded" });
  await preservedPage.getByLabel("Password").fill(testPassword);
  await preservedPage.getByRole("button", { name: "Sign in" }).click();
  await preservedPage.getByText(/signed in/).waitFor({ timeout: 30000 });
  await preservedContext.close();
  const removeFailure = spawnSync("go", ["run", join(root, "tests/fault/sqlite-trigger.go"), join(dir, "state.sqlite"), "remove"], { cwd: root, encoding: "utf8" });
  if (removeFailure.status !== 0) throw new Error(removeFailure.stderr || "could not remove replacement fault injection");
  let recoveryRaceStatuses;
  await recoveryPage.route("**/opaque/register/finish", async route => {
    const results = await Promise.all([route.fetch(), route.fetch()]);
    recoveryRaceStatuses = results.map(result => result.status()).sort((a, b) => a - b);
    const accepted = results.find(result => result.status() === 200);
    if (!accepted) throw new Error(`recovery race had no accepted request: ${recoveryRaceStatuses}`);
    await route.fulfill({ response: accepted });
  });
  await recoveryPage.getByLabel("Replace password").fill(recoveredPassword);
  await recoveryPage.getByRole("button", { name: "Replace password" }).click();
  await recoveryPage.getByText("Administrator password replaced. You can close this page.").waitFor({ timeout: 60000 });
  await assertRecoveryPrivate();
  await recoveryPage.waitForTimeout(50);
  if (!recoveryOutcomeCodes.includes("auth.registration_started") || !recoveryOutcomeCodes.includes("auth.registration_completed")) throw new Error(`recovery did not use authentication outcome envelopes: ${recoveryOutcomeCodes}`);
  if (JSON.stringify(repositoryKeyState()) !== JSON.stringify(repositoryKeysBeforeCredentials)) throw new Error("CLI recovery altered repository key master/ciphertext or usability");
  if (JSON.stringify(recoveryRaceStatuses) !== JSON.stringify([200, 410])) throw new Error(`recovery grant was not atomically consumed: ${recoveryRaceStatuses}`);
  if (recoveryURLs.some(url => url.includes(recoveryGrant))) throw new Error("recovery grant leaked into a request URL");
  if (!recoveryBodies.length || recoveryBodies.some(body => body.includes(recoveredPassword) || body.includes("clientRegistrationState"))) throw new Error("recovery requests transmitted a password or client state");
  const recoveryStarts = recoveryRequests.filter(request => request.path === "/opaque/register/start");
  const recoveryFinishes = recoveryRequests.filter(request => request.path === "/opaque/register/finish");
  if (!recoveryStarts.length || recoveryStarts.some(request => request.body.grant !== recoveryGrant || request.body.transaction)) throw new Error("recovery start did not carry only the recovery grant");
  if (!recoveryFinishes.length || recoveryFinishes.some(request => request.body.grant || typeof request.body.transaction !== "string" || !request.body.transaction)) throw new Error("recovery finish was not bound to its one-use transaction handle");
  const reusedRecovery = await httpsPostStatus("127.0.0.1", Number(secureListen.split(":")[1]), "/opaque/register/start", secureOrigin, { grant: recoveryGrant, value: "AA" });
  if (reusedRecovery !== 410) throw new Error(`spent recovery grant returned ${reusedRecovery}, expected 410`);
  const spentPage = await recoveryContext.newPage();
  const assertSpentPrivate = watchCredentialSecrets(spentPage, recoveryGrant, recoveredPassword);
  await spentPage.goto(recoveryLink);
  await spentPage.getByLabel("Replace password").fill(recoveredPassword);
  await spentPage.keyboard.press("Enter");
  await spentPage.getByRole("status").filter({ hasText: /new one/ }).waitFor();
  await assertSpentPrivate();
  await spentPage.close();
  await recoveryPage.goto(`${secureOrigin}/login`, { waitUntil: "domcontentloaded" });
  await recoveryPage.getByLabel("Password").fill(testPassword);
  await recoveryPage.getByRole("button", { name: "Sign in" }).click();
  await recoveryPage.getByText("Sign-in failed. Check your password and try again.").waitFor({ timeout: 30000 });
  await recoveryPage.getByLabel("Password").fill(recoveredPassword);
  await recoveryPage.getByRole("button", { name: "Sign in" }).click();
  await recoveryPage.getByText(/signed in/).waitFor({ timeout: 30000 });
  await recoveryContext.close();
  if ([recoveryGrant, expiredGrant, recoveredPassword, "short-test"].some(token => serverOutput.includes(token)))
    throw new Error("Recovery secrets appeared in routine application logs");
  if (authBodies.some(body => body.includes(testPassword) || body.includes("clientLoginState") || body.includes("sessionKey"))) throw new Error("browser login traffic contained password or OPAQUE secret state");
  await authContext.close();
  await context.close();
  console.log("combined-binary browser regression passed: registration, login, secure password change, recovery, atomic credential replacement, session/handshake revocation, and restart invalidation");
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([once(server, "exit"), new Promise(resolve => setTimeout(resolve, 1000))]);
  }
  await rm(dir, { recursive: true, force: true });
}
