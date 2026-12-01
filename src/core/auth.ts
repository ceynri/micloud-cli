import { readFile, writeFile, rm, chmod, readdir, mkdir, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { getCacheDir, getLegacyCacheDir, fileExists, ensureDir } from "./utils.js";
import { isJsonMode, logInfo } from "./output.js";

/** 从 cookie 解析出的认证信息 */
export interface AuthInfo {
  cookie: string;
  serviceToken: string;
  userId: string;
}

/** 未登录时会跳转到小米账号登录页的 i.mi.com 页面：交互登录与静默续期回退都打开它 */
const LOGIN_URL = "https://i.mi.com/note/h5#/";
/** 获取 SSO 续期入口（account.xiaomi.com/pass/serviceLogin?...），静默续期直连可跳过加载 H5 SPA */
const SSO_LOGIN_API = "https://i.mi.com/api/user/login";
/** 长效 passToken 所在域名 */
const ACCOUNT_ORIGIN = "https://account.xiaomi.com";
/** 校验 cookie 用的轻量接口（账号昵称），对所有 i.mi.com 服务通用 */
const VALIDATE_URL = "https://i.mi.com/status/lite/profile";
/** 首次使用时只读沿用其登录状态的旧版工具 */
const LEGACY_APPS = ["mi-note-cli"];
const LOGIN_TIMEOUT = 300_000;
const POLL_INTERVAL = 2_000;
const REFRESH_POLL_INTERVAL = 300;
const REFRESH_TIMEOUT = 20_000;
const VALIDATE_TIMEOUT = 10_000;
const SSO_API_TIMEOUT = 5_000;
const CHROME_VERSION = "131";

/** 复制浏览器数据时跳过：可重建的缓存目录与单实例锁 */
const SKIPPED_PROFILE_ENTRIES = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "GraphiteDawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "BrowserMetrics",
  "component_crx_cache",
  "extensions_crx_cache",
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
]);

function cookieFile(): string {
  return join(getCacheDir(), "cookie");
}

function browserDataDir(): string {
  return join(getCacheDir(), "browser-data");
}

/** 标记 browser-data 中的长效登录态已确认失效，避免后续 whoami / 非交互命令反复拉起无头浏览器 */
function sessionExpiredFile(): string {
  return join(getCacheDir(), "session-expired");
}

type CookieStatus = "valid" | "invalid" | "error";
type RefreshOutcome =
  | { status: "ok"; cookie: string }
  | { status: "unauthenticated" }
  | { status: "error" };

let refreshInFlight: Promise<AuthInfo | null> | null = null;
let bootstrapChecked = false;

/**
 * 命令使用的登录态：
 * - 交互式终端：缓存失效时先静默续期，仍失败才打开浏览器登录；
 * - --json 或非交互（被 AI / 脚本调用）：不弹浏览器，续期失败直接报「请先登录」，避免进程挂起等人。
 */
export async function resolveAuth(): Promise<AuthInfo> {
  const nonInteractive = isJsonMode() || !process.stdout.isTTY;
  if (!nonInteractive) return await ensureAuth();
  const auth = await peekOrRefreshAuth();
  if (!auth) {
    throw new Error("未登录或登录态已过期。请先在交互式终端运行 `micloud login` 完成登录。");
  }
  return auth;
}

/**
 * 确保拥有有效的认证信息（cookie + serviceToken + userId）。
 *
 * 解析顺序：
 * 1. forceLogin=true → 直接浏览器登录。
 * 2. 缓存 cookie 有效 → 使用。
 * 3. 缓存失效但长效登录态可续期 → 静默续期。
 * 4. 否则 → 浏览器登录。
 */
export async function ensureAuth(forceLogin = false): Promise<AuthInfo> {
  if (!forceLogin) {
    const auth = await peekOrRefreshAuth();
    if (auth) return auth;
  }
  const cookie = await loginAndGetCookie();
  await saveCookie(cookie);
  return buildAuthInfo(cookie);
}

/** 仅读取当前缓存的认证信息，不触发登录与续期。无有效缓存时返回 null。 */
export async function peekAuth(): Promise<AuthInfo | null> {
  await bootstrapFromLegacy();
  const cached = await loadCachedCookie();
  if (cached && (await checkCookie(cached)) === "valid") return buildAuthInfo(cached);
  return null;
}

/** 先读有效缓存，失效时再静默续期；不触发交互式登录。 */
export async function peekOrRefreshAuth(): Promise<AuthInfo | null> {
  await bootstrapFromLegacy();
  const cached = await loadCachedCookie();
  let knownInvalidCookie: string | undefined;
  if (cached) {
    const status = await checkCookie(cached);
    if (status === "valid") return buildAuthInfo(cached);
    if (status === "invalid") knownInvalidCookie = cached;
  }
  return await refreshAuthInternal(knownInvalidCookie);
}

/**
 * 清除登录态（cookie + 浏览器数据）。
 * 保留缓存目录本身：它的存在表示「已初始化」，之后不会再从旧版工具自动沿用登录状态。
 */
export async function clearAuthCache(): Promise<string> {
  const dir = getCacheDir();
  await rm(cookieFile(), { force: true });
  await rm(sessionExpiredFile(), { force: true });
  await rm(browserDataDir(), { recursive: true, force: true });
  await ensurePrivateDir(dir);
  return dir;
}

/**
 * 静默续期并落盘，返回新的 AuthInfo；长效登录态已失效时返回 null。
 * 供客户端在请求遇 401 时作为续期回调调用；并发调用共享同一次续期。
 */
export async function refreshAuth(): Promise<AuthInfo | null> {
  return await refreshAuthInternal();
}

async function refreshAuthInternal(knownInvalidCookie?: string): Promise<AuthInfo | null> {
  refreshInFlight ??= doRefreshAuth(knownInvalidCookie).finally(() => {
    refreshInFlight = null;
  });
  return await refreshInFlight;
}

async function doRefreshAuth(knownInvalidCookie?: string): Promise<AuthInfo | null> {
  await bootstrapFromLegacy();
  const beforeCookie = await loadCachedCookie();
  const knownInvalidToken = knownInvalidCookie
    ? extractCookieValue(knownInvalidCookie, "serviceToken", false) || undefined
    : undefined;

  const outcome = await attemptSilentRefresh(knownInvalidToken);
  if (outcome.status === "ok") {
    await saveCookie(outcome.cookie);
    return buildAuthInfo(outcome.cookie);
  }

  // 其他进程可能刚刚完成登录或续期并落盘；只有缓存发生变化时才重校验，避免重复校验同一个失效 cookie。
  const afterCookie = await loadCachedCookie();
  if (afterCookie && afterCookie !== beforeCookie && (await checkCookie(afterCookie)) === "valid") {
    return buildAuthInfo(afterCookie);
  }

  // 确认浏览器内已无有效长效登录态（无 passToken 或被服务端跳往登录页）：
  // 写下失效标记并清掉确认失效的旧 cookie，保留 browser-data（其中的 deviceId 有助于下次登录），
  // 让后续未登录的 whoami / 非交互命令秒级返回，不再反复拉起无头浏览器。
  if (outcome.status === "unauthenticated" && afterCookie === beforeCookie) {
    if (await fileExists(browserDataDir())) {
      await markSessionExpired();
    }
    if (
      beforeCookie &&
      (beforeCookie === knownInvalidCookie || (await checkCookie(beforeCookie)) === "invalid")
    ) {
      await rm(cookieFile(), { force: true });
    }
  }
  return null;
}

/**
 * 首次使用（缓存目录尚不存在）时，从旧版工具（mi-note-cli）只读复制浏览器登录数据与 cookie，
 * 升级后不必再登录一次。复制后各自独立续期、互不影响，绝不修改旧版工具的任何文件。
 * 只尝试一次：无论成败都会建立缓存目录。用环境变量指定缓存目录时（测试隔离）不沿用。
 */
async function bootstrapFromLegacy(): Promise<void> {
  if (bootstrapChecked) return;
  bootstrapChecked = true;
  if (process.env.MICLOUD_CACHE_DIR) return;
  const dir = getCacheDir();
  if (await fileExists(dir)) return;
  await ensurePrivateDir(dir);

  for (const app of LEGACY_APPS) {
    const source = getLegacyCacheDir(app);
    const sourceBrowser = join(source, "browser-data");
    if (!(await fileExists(sourceBrowser))) continue;
    try {
      await copyProfile(sourceBrowser, browserDataDir());
      const sourceCookie = join(source, "cookie");
      if (await fileExists(sourceCookie)) {
        const cookie = (await readFile(sourceCookie, "utf-8")).trim();
        if (cookie) await saveCookie(cookie);
      }
      logInfo(`ℹ️ 已沿用 ${app} 的登录状态`);
      return;
    } catch {
      await rm(browserDataDir(), { recursive: true, force: true });
      await rm(cookieFile(), { force: true });
    }
  }
}

/** 递归复制浏览器数据目录，跳过缓存、锁文件与符号链接 */
async function copyProfile(src: string, dst: string): Promise<void> {
  await mkdir(dst, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(src, { withFileTypes: true })) {
    if (SKIPPED_PROFILE_ENTRIES.has(entry.name)) continue;
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) await copyProfile(from, to);
    else if (entry.isFile()) await copyFile(from, to);
  }
}

/** 从 cookie 字符串构造 AuthInfo（提取 serviceToken / userId） */
function buildAuthInfo(cookie: string): AuthInfo {
  return {
    cookie,
    serviceToken: extractCookieValue(cookie, "serviceToken"),
    userId: extractCookieValue(cookie, "userId", false),
  };
}

/** 从 cookie 字符串中提取某字段值 */
export function extractCookieValue(cookie: string, key: string, required = true): string {
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${key}=([^;]+)`));
  if (!match) {
    if (required) {
      throw new Error(`Cookie 中未找到 ${key}，请重新登录（micloud login）`);
    }
    return "";
  }
  return match[1];
}

/**
 * 用持久化上下文启动浏览器。
 * 浏览器策略：优先系统 Chrome，回退 Playwright Chromium。
 * @param headless 是否无头（静默续期用 true，交互登录用 false）
 */
async function launchPersistentBrowser(
  headless: boolean,
): Promise<import("playwright").BrowserContext> {
  const { chromium } = await import("playwright");
  // 启用沙箱并移除 Playwright 默认追加的 --no-sandbox，
  // 避免浏览器顶部出现「您使用的是不受支持的命令行标记 --no-sandbox」警告条。
  const launchOptions = {
    headless,
    chromiumSandbox: true,
    ignoreDefaultArgs: ["--no-sandbox", "--enable-automation"],
  };
  try {
    return await chromium.launchPersistentContext(browserDataDir(), {
      ...launchOptions,
      channel: "chrome",
    });
  } catch {
    if (!headless) logInfo("⚠️ 未检测到系统 Chrome，回退到 Playwright 自带 Chromium");
    try {
      return await chromium.launchPersistentContext(browserDataDir(), {
        ...launchOptions,
        channel: "chromium",
      });
    } catch (err) {
      throw new Error(
        "无法启动浏览器：未检测到系统 Chrome，也没有 Playwright 自带的 Chromium。" +
          "请安装 Google Chrome，或运行 `npx playwright install chromium` 后重试。" +
          `\n  原始错误：${(err as Error).message.split("\n")[0]}`,
      );
    }
  }
}

/**
 * 判断页面是否已跳转到小米账号的交互式登录 / 安全验证页。
 * 无头静默续期落到这类页面即意味着长效登录态已失效，必须人工介入，不必傻等超时。
 */
export function isInteractiveLoginUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    const isAccountHost =
      url.hostname === "account.xiaomi.com" || url.hostname.endsWith(".account.xiaomi.com");
    if (!isAccountHost) return false;
    return (
      url.pathname.startsWith("/fe/service/login") ||
      url.pathname.startsWith("/fe/service/register") ||
      url.pathname.startsWith("/fe/service/identity") ||
      url.pathname.startsWith("/pass/auth/")
    );
  } catch {
    return false;
  }
}

/**
 * 向 i.mi.com 获取 SSO 续期入口（account.xiaomi.com/pass/serviceLogin?...）。
 * 静默续期直连该地址可省去加载整个 H5 SPA 的时间；失败时返回 null 由调用方回退到 LOGIN_URL。
 */
async function fetchSsoLoginUrl(controller: AbortController): Promise<string | null> {
  const timer = setTimeout(() => controller.abort(), SSO_API_TIMEOUT);
  try {
    const params = new URLSearchParams({
      ts: String(Date.now()),
      followUp: LOGIN_URL,
      _locale: "zh_CN",
    });
    const resp = await fetch(`${SSO_LOGIN_API}?${params}`, { signal: controller.signal });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return null;
    }
    const json = (await resp.json()) as { data?: { loginUrl?: unknown } };
    const loginUrl = json?.data?.loginUrl;
    return typeof loginUrl === "string" && loginUrl.startsWith("https://") ? loginUrl : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 静默续期：复用持久化的浏览器数据目录，无头访问小米 SSO 入口，
 * 让浏览器用 account 域的长效 passToken 自动换发新的 serviceToken，提取并返回新 cookie。
 *
 * 仅当 browser-data 里的长效登录态仍有效时成功；失效则返回 null，由调用方回退到交互式 login。
 */
export async function silentRefreshCookie(): Promise<string | null> {
  const outcome = await attemptSilentRefresh();
  return outcome.status === "ok" ? outcome.cookie : null;
}

async function attemptSilentRefresh(knownInvalidServiceToken?: string): Promise<RefreshOutcome> {
  if (!(await fileExists(browserDataDir()))) return { status: "unauthenticated" };
  if (await fileExists(sessionExpiredFile())) return { status: "unauthenticated" };

  const ssoController = new AbortController();
  const ssoUrlPromise = fetchSsoLoginUrl(ssoController);

  let context: import("playwright").BrowserContext | undefined;
  try {
    context = await launchPersistentBrowser(true);

    // 1. 浏览器内可能已有更新的有效 serviceToken（如 cookie 文件被删或另一进程刚续过期）
    const existing = await extractCookies(context);
    if (existing) {
      const existingToken = extractCookieValue(existing, "serviceToken", false);
      if (existingToken && existingToken !== knownInvalidServiceToken && (await checkCookie(existing)) === "valid") {
        return { status: "ok", cookie: existing };
      }
    }

    // 2. 没有 account.xiaomi.com 的长效 passToken，不可能完成静默续期，立即退出
    const accountCookies = await context.cookies(ACCOUNT_ORIGIN);
    if (!accountCookies.some((c) => c.name === "passToken" && c.value)) {
      return { status: "unauthenticated" };
    }

    // 3. 直连 SSO 续期入口（用 waitUntil: "commit" 避免等待登录页/SPA 全量资源下载）
    const targetUrl = (await ssoUrlPromise) ?? LOGIN_URL;
    const page = context.pages()[0] || (await context.newPage());
    const deadline = Date.now() + REFRESH_TIMEOUT;

    let navFailed = false;
    await page
      .goto(targetUrl, { waitUntil: "commit", timeout: REFRESH_TIMEOUT, referer: "https://i.mi.com/" })
      .catch(() => {
        navFailed = true;
      });

    while (true) {
      const cookieStr = await extractCookies(context);
      if (cookieStr) {
        const token = extractCookieValue(cookieStr, "serviceToken", false);
        if (token && token !== knownInvalidServiceToken && (await checkCookie(cookieStr)) === "valid") {
          return { status: "ok", cookie: cookieStr };
        }
      }

      const currentUrl = page.url();
      // 已跳到交互式登录/安全验证页，无头模式绝不可能成功，立即退出
      if (isInteractiveLoginUrl(currentUrl)) {
        return { status: "unauthenticated" };
      }
      // 导航失败且停在空白页（如断网/DNS 失败），不必傻等 20 秒超时
      if (navFailed && (!currentUrl || currentUrl === "about:blank")) {
        return { status: "error" };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) return { status: "error" };
      await new Promise((r) => setTimeout(r, Math.min(REFRESH_POLL_INTERVAL, remaining)));
    }
  } catch {
    return { status: "error" };
  } finally {
    ssoController.abort();
    await context?.close().catch(() => undefined);
  }
}

/** 通过 Playwright 打开浏览器让用户登录，获取 Cookie */
async function loginAndGetCookie(): Promise<string> {
  logInfo("🌐 正在打开浏览器，请在浏览器中登录小米账号...");
  await ensurePrivateDir(getCacheDir());
  const context = await launchPersistentBrowser(false);

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(LOGIN_URL).catch(() => undefined);
    logInfo("⏳ 等待登录完成...（登录成功后会自动检测）");

    const startTime = Date.now();
    while (Date.now() - startTime < LOGIN_TIMEOUT) {
      const cookieStr = await extractCookies(context).catch(() => "");
      if (cookieStr && (await validateCookie(cookieStr))) {
        logInfo("✅ 登录成功");
        return cookieStr;
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL));
    }
    throw new Error("登录超时（5 分钟），请重试");
  } finally {
    await context.close().catch(() => undefined);
  }
}

async function extractCookies(context: {
  cookies: (url: string) => Promise<{ name: string; value: string }[]>;
}): Promise<string> {
  const cookies = await context.cookies("https://i.mi.com");
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

/** 校验 cookie 状态，区分明确失效（401/业务错）与网络/网关异常，避免离线时误删本地缓存 */
async function checkCookie(cookie: string): Promise<CookieStatus> {
  if (!/(?:^|;\s*)serviceToken=/.test(cookie)) return "invalid";
  try {
    const resp = await fetch(`${VALIDATE_URL}?ts=${Date.now()}`, {
      headers: buildHeaders(cookie),
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT),
    });
    if (resp.status === 401 || resp.status === 403) {
      await resp.body?.cancel().catch(() => undefined);
      return "invalid";
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return "error";
    }
    const data = (await resp.json()) as { code?: number; result?: string };
    if (data.code === 0 || data.result === "ok") return "valid";
    return typeof data.code === "number" ? "invalid" : "error";
  } catch {
    return "error";
  }
}

/** 校验 cookie 是否有效（能访问 i.mi.com 的账号接口） */
export async function validateCookie(cookie: string): Promise<boolean> {
  return (await checkCookie(cookie)) === "valid";
}

/** 构建请求头；referer 取发起请求的服务页面（笔记 / 录音），与网页端一致 */
export function buildHeaders(cookie: string, referer = "https://i.mi.com/"): Record<string, string> {
  return {
    Cookie: cookie,
    Referer: referer,
    Origin: "https://i.mi.com",
    "User-Agent": `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION}.0.0.0 Safari/537.36`,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "sec-ch-ua": `"Google Chrome";v="${CHROME_VERSION}", "Chromium";v="${CHROME_VERSION}", "Not_A Brand";v="24"`,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"macOS"',
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
  };
}

async function loadCachedCookie(): Promise<string | null> {
  try {
    const content = await readFile(cookieFile(), "utf-8");
    return content.trim() || null;
  } catch {
    return null;
  }
}

async function saveCookie(cookie: string): Promise<void> {
  await ensurePrivateDir(getCacheDir());
  await writeFile(cookieFile(), cookie, { encoding: "utf-8", mode: 0o600 });
  // mode 只对新建文件生效，已存在的旧文件需显式收紧
  await chmod(cookieFile(), 0o600);
  await clearSessionExpired();
}

async function markSessionExpired(): Promise<void> {
  await ensurePrivateDir(getCacheDir());
  await writeFile(sessionExpiredFile(), "", { encoding: "utf-8", mode: 0o600 });
  await chmod(sessionExpiredFile(), 0o600);
}

async function clearSessionExpired(): Promise<void> {
  await rm(sessionExpiredFile(), { force: true });
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await ensureDir(dir);
  await chmod(dir, 0o700);
}
