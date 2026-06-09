import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import type { TestResult, TestResultContainer } from "allure-js-commons";
import { ContentType, attachment, step } from "allure-js-commons";
import type { AllureResults } from "allure-js-commons/sdk";
import { parseEnvInfo } from "allure-js-commons/sdk/reporter";
import createTestCafe from "testcafe";

import createAllureTestCafeReporter from "../src/index.js";
import type { AllureTestCafeReporterConfig } from "../src/model.js";
import { createAllureTestPlanFilter } from "../src/testplan.js";

type TestCafeTestFiles = Record<string, string>;
type TestCafeBrowserOption =
  | string
  | string[]
  | {
      path: string;
      cmd?: string;
    };

type TestCafeRunOptions = {
  env?: Record<string, string | undefined>;
  resultsDir?: string;
  createFixturePackageJson?: boolean;
  useTestPlanFilter?: boolean;
  browser?: TestCafeBrowserOption;
  concurrency?: number;
  testDirName?: string;
  screenshots?:
    | boolean
    | {
        path?: string;
        takeOnFails?: boolean;
        pathPattern?: string;
        pathPatternOnFails?: string;
        fullPage?: boolean;
        thumbnails?: boolean;
      };
  video?:
    | boolean
    | {
        path?: string;
        singleFile?: boolean;
        failedOnly?: boolean;
        pathPattern?: string;
        ffmpegPath?: string;
        encodingOptions?: Record<string, unknown>;
      };
  runOptions?: Record<string, unknown>;
  projectCwd?: string;
  projectCwdRelative?: string;
  reporterConfig?: Omit<AllureTestCafeReporterConfig, "resultsDir">;
};

type AllureResultsWithTimestamps = AllureResults & {
  timestamps: Map<string, Date>;
};

type TestCafeTempCleanupProcess = {
  init?: () => Promise<boolean> | boolean;
  addDirectory?: (path: string) => Promise<void> | void;
  removeDirectory?: (path: string) => Promise<void> | void;
  initialized?: boolean;
  worker?: {
    pid?: number;
  } | null;
  __allureCleanupPatched?: boolean;
};

const ALLURE_TEST_RUNTIME_KEY = "allureTestRuntime";
const IS_WINDOWS_GITHUB_ACTIONS = process.platform === "win32" && process.env.GITHUB_ACTIONS === "true";
const DEFAULT_BROWSER_ARGS = [
  ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
  ...(process.platform === "linux" ? ["--no-sandbox", "--password-store=basic"] : []),
].join(" ");
const createTestCafeBrowserAlias = (browserPath?: string) => {
  const browserAlias = browserPath ? `chrome:${browserPath}:headless` : "chromium:headless";

  return [browserAlias, DEFAULT_BROWSER_ARGS].filter(Boolean).join(" ");
};
const DEFAULT_BROWSER = (() => {
  if (process.env.TESTCAFE_BROWSER) {
    return process.env.TESTCAFE_BROWSER;
  }

  if (IS_WINDOWS_GITHUB_ACTIONS) {
    return "chrome:headless";
  }

  if (process.env.PW_CHROMIUM_PATH) {
    return createTestCafeBrowserAlias(process.env.PW_CHROMIUM_PATH);
  }

  return createTestCafeBrowserAlias();
})();
const getPositiveNumber = (value: string | undefined) => {
  const numericValue = Number(value);

  return Number.isFinite(numericValue) && numericValue > 0 ? numericValue : undefined;
};
const TESTCAFE_DEBUG_ENABLED = process.env.TESTCAFE_DEBUG === "1" || IS_WINDOWS_GITHUB_ACTIONS;
const TESTCAFE_CAPTURE_BROWSER_LOGS = process.env.TESTCAFE_CAPTURE_BROWSER_LOGS === "1" || IS_WINDOWS_GITHUB_ACTIONS;
const TESTCAFE_BROWSER_LOG_DIR =
  process.env.TESTCAFE_BROWSER_LOG_DIR ??
  (IS_WINDOWS_GITHUB_ACTIONS && process.env.RUNNER_TEMP
    ? join(process.env.RUNNER_TEMP, "testcafe-browser-logs")
    : undefined);
const TESTCAFE_CLEANUP_BROWSER_PROCESSES =
  process.env.TESTCAFE_CLEANUP_BROWSER_PROCESSES === "1" || IS_WINDOWS_GITHUB_ACTIONS;
const TESTCAFE_BROWSER_INIT_TIMEOUT_MS =
  getPositiveNumber(process.env.TESTCAFE_BROWSER_INIT_TIMEOUT_MS) ?? (IS_WINDOWS_GITHUB_ACTIONS ? 45_000 : undefined);
const DEFAULT_RUN_OPTIONS: Record<string, unknown> = {
  disableNativeAutomation: true,
  ...(TESTCAFE_BROWSER_INIT_TIMEOUT_MS ? { browserInitTimeout: TESTCAFE_BROWSER_INIT_TIMEOUT_MS } : {}),
};
const localRequire = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const trackedTestCafeTempDirs = new Set<string>();

const CONTENT_TYPE_BY_EXTENSION: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".properties": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webm": "video/webm",
};

export const PACKAGE_ROOT = join(__dirname, "..");
const TESTCAFE_TEMP_ROOT = join(tmpdir(), "allure-js-testcafe-reporter-allure-official");
const TESTCAFE_SELECTOR_PLACEHOLDER = /__TESTCAFE_SELECTOR__\(([^|]+)\|([^|]+)\|([^)]*)\)/g;
const TESTCAFE_PACKAGE_SELECTOR_PLACEHOLDER = /__TESTCAFE_PACKAGE_SELECTOR__\(([^|]+)\|([^|]+)\|([^)]*)\)/g;

const isPathInside = (rootPath: string, targetPath: string) => {
  const relativePath = relative(rootPath, targetPath);

  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
};

export const createTempFixtureDir = async (testDirName?: string) => {
  await mkdir(TESTCAFE_TEMP_ROOT, { recursive: true });

  if (testDirName) {
    const fixtureDir = join(TESTCAFE_TEMP_ROOT, testDirName);

    await removePath(fixtureDir);
    await mkdir(fixtureDir, { recursive: true });

    return fixtureDir;
  }

  return await mkdtemp(join(TESTCAFE_TEMP_ROOT, "fixture-"));
};

const createEmptyResults = (): AllureResultsWithTimestamps => ({
  tests: [],
  groups: [],
  attachments: {},
  globals: {},
  categories: [],
  envInfo: undefined,
  timestamps: new Map(),
});

const serializeDiagnosticValue = (value: unknown) => {
  try {
    return JSON.stringify(
      value,
      (_key, nestedValue) => {
        if (nestedValue instanceof Error) {
          return {
            ...Object.fromEntries(Object.entries(nestedValue)),
            name: nestedValue.name,
            message: nestedValue.message,
            stack: nestedValue.stack,
          };
        }

        return nestedValue;
      },
      2,
    );
  } catch {
    return String(value);
  }
};

const logTestCafeDebug = (message: string, value?: unknown) => {
  if (!TESTCAFE_DEBUG_ENABLED) {
    return;
  }

  const suffix = value === undefined ? "" : ` ${serializeDiagnosticValue(value)}`;

  console.error(`[testcafe-inline] ${message}${suffix}`);
};

const removePath = async (targetPath: string, { ignoreErrors = false }: { ignoreErrors?: boolean } = {}) => {
  try {
    await rm(targetPath, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 20 : 2,
      retryDelay: 100,
    });
  } catch (error) {
    if (!ignoreErrors) {
      throw error;
    }

    logTestCafeDebug("temporary path cleanup failed", {
      path: targetPath,
      error,
    });
  }
};

const disableTestCafeTempCleanupProcess = () => {
  if (process.platform !== "win32") {
    return;
  }

  try {
    const cleanupProcess = localRequire(
      "testcafe/lib/utils/temp-directory/cleanup-process",
    ) as TestCafeTempCleanupProcess;

    if (cleanupProcess.__allureCleanupPatched) {
      return;
    }

    cleanupProcess.init = () => {
      cleanupProcess.initialized = true;

      return true;
    };
    cleanupProcess.addDirectory = (path) => {
      trackedTestCafeTempDirs.add(path);
    };
    cleanupProcess.removeDirectory = (path) => {
      trackedTestCafeTempDirs.add(path);
    };
    cleanupProcess.initialized = true;
    cleanupProcess.__allureCleanupPatched = true;

    logTestCafeDebug("TestCafe temp cleanup process disabled", {
      cwd: process.cwd(),
    });
  } catch (error) {
    logTestCafeDebug("TestCafe temp cleanup process disable failed", error);
  }
};

const cleanupTrackedTestCafeTempDirs = async () => {
  if (trackedTestCafeTempDirs.size === 0) {
    return;
  }

  const tempDirs = [...trackedTestCafeTempDirs];

  logTestCafeDebug("cleanup tracked TestCafe temp dirs start", { tempDirs });

  for (const tempDir of tempDirs) {
    await removePath(tempDir, { ignoreErrors: true });

    const stillExists = await stat(tempDir)
      .then(() => true)
      .catch(() => false);

    if (!stillExists) {
      trackedTestCafeTempDirs.delete(tempDir);
    }
  }

  logTestCafeDebug("cleanup tracked TestCafe temp dirs done", {
    remaining: [...trackedTestCafeTempDirs],
  });
};

const cleanupTestCafeBrowserProcesses = async () => {
  if (!TESTCAFE_CLEANUP_BROWSER_PROCESSES || process.platform !== "win32") {
    return;
  }

  const command = `
$ErrorActionPreference = 'SilentlyContinue'
function Get-TestCafeChromeProcess {
  @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" | Where-Object {
    $_.CommandLine -like '*--user-data-dir=*\\testcafe\\chrome-profile-*' -or
    $_.CommandLine -like '*--user-data-dir=*/testcafe/chrome-profile-*' -or
    $_.CommandLine -like '*127.0.0.1*/browser/connect/*'
  })
}
$processes = @(Get-TestCafeChromeProcess)
$stopped = @($processes | ForEach-Object { $_.ProcessId })
if ($stopped.Count -gt 0) {
  $stopped | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
  $deadline = (Get-Date).AddSeconds(10)
  do {
    Start-Sleep -Milliseconds 200
    $remaining = @(Get-TestCafeChromeProcess)
  } while ($remaining.Count -gt 0 -and (Get-Date) -lt $deadline)
} else {
  $remaining = @()
}
[pscustomobject]@{
  stopped = $stopped
  remaining = @($remaining | ForEach-Object { $_.ProcessId })
} | ConvertTo-Json -Compress
`.trim();

  try {
    const { stdout, stderr } = await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      command,
    ]);

    logTestCafeDebug("cleanup TestCafe browser processes done", {
      stdout: stdout.trim(),
      stderr: stderr.trim(),
    });
  } catch (error) {
    logTestCafeDebug("cleanup TestCafe browser processes failed", error);
  }
};

const isBrowserDescriptor = (browser: TestCafeBrowserOption): browser is { path: string; cmd?: string } =>
  typeof browser === "object" &&
  browser !== null &&
  !Array.isArray(browser) &&
  "path" in browser &&
  typeof browser.path === "string";

const getBrowserDebugInfo = async (browser: TestCafeBrowserOption) => {
  if (!isBrowserDescriptor(browser)) {
    return {
      browser,
      pwChromiumPath: process.env.PW_CHROMIUM_PATH,
    };
  }

  try {
    const browserStat = await stat(browser.path);

    return {
      browser,
      pwChromiumPath: process.env.PW_CHROMIUM_PATH,
      executable: {
        exists: true,
        size: browserStat.size,
        modifiedAt: browserStat.mtime.toISOString(),
      },
    };
  } catch (error) {
    return {
      browser,
      pwChromiumPath: process.env.PW_CHROMIUM_PATH,
      executable: {
        exists: false,
        error,
      },
    };
  }
};

const quoteChromeArgumentValue = (value: string) => JSON.stringify(value.replaceAll("\\", "/"));

const tailText = (value: string, maxLines = 200) => value.split(/\r?\n/).slice(-maxLines).join("\n");

const createBrowserLogPath = async (testDir: string) => {
  if (!TESTCAFE_CAPTURE_BROWSER_LOGS) {
    return undefined;
  }

  const logDir = TESTCAFE_BROWSER_LOG_DIR || testDir;

  await mkdir(logDir, { recursive: true });

  return join(logDir, `chrome-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
};

const appendBrowserArgs = (browser: TestCafeBrowserOption, browserArgs: string): TestCafeBrowserOption => {
  if (Array.isArray(browser)) {
    return browser.map((browserOption) => appendBrowserArgs(browserOption, browserArgs));
  }

  if (isBrowserDescriptor(browser)) {
    return {
      ...browser,
      cmd: [browser.cmd, browserArgs].filter(Boolean).join(" "),
    };
  }

  return `${browser} ${browserArgs}`;
};

const withBrowserProcessLog = async (browser: TestCafeBrowserOption, testDir: string) => {
  const browserLogPath = await createBrowserLogPath(testDir);

  if (!browserLogPath) {
    return {
      browser,
      browserLogPath,
    };
  }

  return {
    browser: appendBrowserArgs(
      browser,
      ["--enable-logging", "--v=1", `--log-file=${quoteChromeArgumentValue(browserLogPath)}`].join(" "),
    ),
    browserLogPath,
  };
};

const logBrowserProcessLog = async (browserLogPath?: string) => {
  if (!browserLogPath) {
    return;
  }

  try {
    const browserLog = await readFile(browserLogPath, "utf8");

    logTestCafeDebug("browser process log", {
      path: browserLogPath,
      bytes: browserLog.length,
      tail: tailText(browserLog),
    });
  } catch (error) {
    logTestCafeDebug("browser process log unavailable", {
      path: browserLogPath,
      error,
    });
  }
};

const restoreAllureTestRuntime = (runtime: unknown) => {
  if (runtime === undefined) {
    delete (globalThis as Record<string, unknown>)[ALLURE_TEST_RUNTIME_KEY];
    return;
  }

  (globalThis as Record<string, unknown>)[ALLURE_TEST_RUNTIME_KEY] = runtime;
};

const getAttachmentOptions = (filename: string) => {
  const fileExtension = extname(filename).toLowerCase();
  const contentType = CONTENT_TYPE_BY_EXTENSION[fileExtension] ?? "application/octet-stream";

  return {
    contentType,
    fileExtension: fileExtension || ".bin",
  };
};

const escapeForRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const rewritePackageReference = (content: string, packageName: string, replacement: string) => {
  const escapedPackageName = escapeForRegExp(packageName);

  return content
    .replace(new RegExp(`require\\("${escapedPackageName}"\\)`, "g"), `require(${JSON.stringify(replacement)})`)
    .replace(new RegExp(`require\\('${escapedPackageName}'\\)`, "g"), `require(${JSON.stringify(replacement)})`)
    .replace(new RegExp(`from "${escapedPackageName}"`, "g"), `from ${JSON.stringify(replacement)}`)
    .replace(new RegExp(`from '${escapedPackageName}'`, "g"), `from ${JSON.stringify(replacement)}`);
};

const rewriteInlineFixtureSource = (content: string, fromDir: string) => {
  const allureCommonsPath = getPackageRequirePath("allure-js-commons", fromDir);

  return rewritePackageReference(content, "allure-js-commons", allureCommonsPath);
};

const replaceInlineSelectorPlaceholders = (content: string, testDir: string, pathRoot: string) => {
  return content.replace(TESTCAFE_SELECTOR_PLACEHOLDER, (_match, fixtureFile, fixtureName, testName) => {
    const relativeFixturePath = relative(pathRoot, join(testDir, fixtureFile.trim())).replaceAll("\\", "/");

    return [relativeFixturePath, fixtureName.trim(), testName.trim()].filter(Boolean).join("#");
  });
};

const replaceInlinePackageSelectorPlaceholders = (content: string, testDir: string, pathRoot: string) => {
  return content.replace(TESTCAFE_PACKAGE_SELECTOR_PLACEHOLDER, (_match, fixtureFile, fixtureName, testName) => {
    const relativeFixturePath = relative(pathRoot, join(testDir, fixtureFile.trim())).replaceAll("\\", "/");

    return [relativeFixturePath, fixtureName.trim(), testName.trim()].filter(Boolean).join("#");
  });
};

const withEnv = async (env: Record<string, string | undefined>, body: () => Promise<void>) => {
  const previous = new Map<string, string | undefined>();

  Object.entries(env).forEach(([name, value]) => {
    previous.set(name, process.env[name]);

    if (value === undefined) {
      delete process.env[name];
      return;
    }

    process.env[name] = value;
  });

  try {
    await body();
  } finally {
    previous.forEach((value, name) => {
      if (value === undefined) {
        delete process.env[name];
        return;
      }

      process.env[name] = value;
    });
  }
};

const startStaticServer = async (rootDir: string) => {
  const resolvedRoot = resolve(rootDir);
  const sockets = new Set<Socket>();
  const server = createServer(async (req, res) => {
    res.setHeader("Connection", "close");

    try {
      const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname);
      const filePath = resolve(resolvedRoot, `.${pathname}`);
      const relativePath = relative(resolvedRoot, filePath);

      if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }

      const fileContent = await readFile(filePath);

      res.setHeader("Content-Type", CONTENT_TYPE_BY_EXTENSION[extname(filePath)] ?? "application/octet-stream");
      res.end(fileContent);
    } catch {
      res.statusCode = 404;
      res.end("Not found");
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("Failed to resolve the local TestCafe fixture server address");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const forceCloseTimer = setTimeout(() => {
          server.closeAllConnections?.();
          for (const socket of sockets) {
            socket.destroy();
          }
        }, 1_000);

        forceCloseTimer.unref();

        server.close((error) => {
          clearTimeout(forceCloseTimer);

          if (error) {
            rejectPromise(error);
            return;
          }

          resolvePromise();
        });

        server.closeIdleConnections?.();
      });
    },
  };
};

export const readAllureResultsDir = async (resultsDir: string): Promise<AllureResultsWithTimestamps> => {
  const result = createEmptyResults();
  const filesInResultsDir = (await readdir(resultsDir).catch(() => [] as string[])).sort((left, right) =>
    left.localeCompare(right),
  );

  for (const resultFile of filesInResultsDir) {
    const fullPath = join(resultsDir, resultFile);

    if (resultFile === "categories.json") {
      const categories = JSON.parse(await readFile(fullPath, "utf8"));
      result.categories = categories;
      await attachment(resultFile, JSON.stringify(categories, null, 2), ContentType.JSON);
      continue;
    }

    if (resultFile === "environment.properties") {
      const content = await readFile(fullPath, "utf8");
      result.envInfo = parseEnvInfo(content);
      await attachment(resultFile, content, ContentType.TEXT);
      continue;
    }

    if (/-attachment\.\S+$/.test(resultFile)) {
      const fileBuffer = await readFile(fullPath);
      result.attachments[resultFile] = fileBuffer;
      await attachment(resultFile, fileBuffer, getAttachmentOptions(resultFile));
      continue;
    }

    if (/-container\.json$/.test(resultFile)) {
      const container = JSON.parse(await readFile(fullPath, "utf8")) as TestResultContainer;
      result.groups.push(container);
      await attachment(resultFile, JSON.stringify(container, null, 2), ContentType.JSON);
      continue;
    }

    if (/-globals\.json$/.test(resultFile)) {
      const globals = JSON.parse(await readFile(fullPath, "utf8"));
      result.globals ??= {};
      result.globals[resultFile] = globals;
      await attachment(resultFile, JSON.stringify(globals, null, 2), ContentType.JSON);
      continue;
    }

    if (/-result\.json$/.test(resultFile)) {
      const testResult = JSON.parse(await readFile(fullPath, "utf8")) as TestResult;
      result.tests.push(testResult);
      result.timestamps.set(testResult.uuid, (await stat(fullPath)).ctime);
      await attachment(resultFile, JSON.stringify(testResult, null, 2), ContentType.JSON);
    }
  }

  return result;
};

export const runTestCafeInlineTest = async (
  files: TestCafeTestFiles,
  {
    env = {},
    resultsDir = "allure-results",
    createFixturePackageJson = true,
    useTestPlanFilter = false,
    browser = DEFAULT_BROWSER,
    concurrency,
    testDirName,
    screenshots = false,
    video = false,
    runOptions = {},
    projectCwd,
    projectCwdRelative,
    reporterConfig = {},
  }: TestCafeRunOptions = {},
): Promise<AllureResultsWithTimestamps> => {
  const testDir = await createTempFixtureDir(testDirName);
  const executionCwd = projectCwd ?? (projectCwdRelative ? join(testDir, projectCwdRelative) : testDir);
  const resolvedResultsDir = isAbsolute(resultsDir) ? resultsDir : join(executionCwd, resultsDir);
  const packageJsonPath = join(executionCwd, "package.json");
  const effectiveRunOptions = { ...DEFAULT_RUN_OPTIONS, ...runOptions };
  const { browser: effectiveBrowser, browserLogPath } = await withBrowserProcessLog(browser, testDir);
  const shouldCreateFixturePackageJson = createFixturePackageJson && isPathInside(testDir, packageJsonPath);
  const previousAllureRuntime = (globalThis as Record<string, unknown>)[ALLURE_TEST_RUNTIME_KEY];
  const oldCwd = process.cwd();
  let staticServer: Awaited<ReturnType<typeof startStaticServer>> | undefined;

  try {
    await step(`prepare test dir ${testDir}`, async () => {
      await mkdir(testDir, { recursive: true });
      await mkdir(executionCwd, { recursive: true });

      if (shouldCreateFixturePackageJson) {
        await writeFile(packageJsonPath, JSON.stringify({ name: "testcafe-fixture" }, null, 2), "utf8");
        await attachment("package.json", await readFile(packageJsonPath, "utf8"), ContentType.JSON);
      }
    });

    await step("write inline fixture files", async (ctx) => {
      await ctx.parameter("Files", String(Object.keys(files).length));

      for (const [filename, originalContent] of Object.entries(files)) {
        const filepath = join(testDir, filename);
        const contentWithResolvedSelectors = replaceInlinePackageSelectorPlaceholders(
          replaceInlineSelectorPlaceholders(originalContent, testDir, executionCwd),
          testDir,
          oldCwd,
        );
        const content = /\.(?:[cm]?[jt]s|tsx?)$/.test(filename)
          ? rewriteInlineFixtureSource(contentWithResolvedSelectors, dirname(filepath))
          : contentWithResolvedSelectors;

        await mkdir(dirname(filepath), { recursive: true });
        await writeFile(filepath, content, "utf8");
        await attachment(filename, content, CONTENT_TYPE_BY_EXTENSION[extname(filename)] ?? ContentType.TEXT);
      }
    });

    const testFiles = Object.keys(files)
      .filter((filename) => /\.(?:[cm]?js|ts)$/.test(filename))
      .map((filename) => join(testDir, filename));

    staticServer = await startStaticServer(testDir);
    await removePath(resolvedResultsDir);

    await withEnv({ ...env, TESTCAFE_BASE_URL: staticServer.baseUrl }, async () => {
      disableTestCafeTempCleanupProcess();
      process.chdir(executionCwd);

      logTestCafeDebug("createTestCafe start", {
        host: "127.0.0.1",
        platform: process.platform,
        node: process.version,
        cwd: executionCwd,
        baseUrl: staticServer.baseUrl,
        testFiles,
        browser: await getBrowserDebugInfo(effectiveBrowser),
        browserLogPath,
        runOptions: effectiveRunOptions,
      });
      const testcafe = await createTestCafe("127.0.0.1");
      logTestCafeDebug("createTestCafe done");

      try {
        const runner = testcafe.createRunner();

        runner.src(testFiles).browsers(effectiveBrowser);
        if (typeof concurrency === "number" && concurrency > 1) {
          runner.concurrency(concurrency);
        }

        if (screenshots) {
          const screenshotOptions =
            typeof screenshots === "object"
              ? screenshots
              : {
                  takeOnFails: true,
                  thumbnails: false,
                };

          runner.screenshots({
            path: screenshotOptions.path ?? join(testDir, "screenshots"),
            takeOnFails: screenshotOptions.takeOnFails ?? true,
            pathPattern: screenshotOptions.pathPattern,
            pathPatternOnFails: screenshotOptions.pathPatternOnFails,
            fullPage: screenshotOptions.fullPage ?? false,
            thumbnails: screenshotOptions.thumbnails ?? false,
          });
        }

        if (video) {
          const videoOptions =
            typeof video === "object"
              ? video
              : {
                  singleFile: false,
                  failedOnly: false,
                };

          runner.video(
            videoOptions.path ?? join(testDir, "videos"),
            {
              singleFile: videoOptions.singleFile ?? false,
              failedOnly: videoOptions.failedOnly ?? false,
              pathPattern: videoOptions.pathPattern,
              ffmpegPath: videoOptions.ffmpegPath,
            },
            videoOptions.encodingOptions,
          );
        }

        runner.reporter(
          createAllureTestCafeReporter({
            ...reporterConfig,
            resultsDir: resolvedResultsDir,
          }),
        );

        if (useTestPlanFilter) {
          const filter = createAllureTestPlanFilter({ cwd: executionCwd });
          if (filter) {
            runner.filter(filter);
          }
        }

        await step("run testcafe", async (ctx) => {
          await ctx.parameter("Browser", JSON.stringify(effectiveBrowser));
          if (browserLogPath) {
            await ctx.parameter("Browser log", browserLogPath);
          }
          if (typeof concurrency === "number") {
            await ctx.parameter("Concurrency", String(concurrency));
          }
          await ctx.parameter("CWD", executionCwd);
          if (Object.keys(env).length > 0) {
            await attachment("Extra environment variables", JSON.stringify(env), ContentType.JSON);
          }

          const runnerOptions = {
            skipJsErrors: true,
            ...effectiveRunOptions,
          };
          logTestCafeDebug("runner.run start", { options: runnerOptions });

          let failed: number;

          try {
            failed = await runner.run(runnerOptions);
          } catch (error) {
            logTestCafeDebug("runner.run error", error);
            await logBrowserProcessLog(browserLogPath);
            throw error;
          }

          logTestCafeDebug("runner.run done", { failed });

          await ctx.parameter("Failed tests", String(failed));
        });
      } finally {
        logTestCafeDebug("testcafe.close start");
        try {
          await testcafe.close();
          logTestCafeDebug("testcafe.close done");
        } finally {
          await cleanupTestCafeBrowserProcesses();
          await cleanupTrackedTestCafeTempDirs();
        }
      }
    });

    restoreAllureTestRuntime(previousAllureRuntime);

    return await step("collect generated allure results", async (ctx) => {
      const resultFiles = (await readdir(resolvedResultsDir).catch(() => [] as string[])).sort((left, right) =>
        left.localeCompare(right),
      );

      await ctx.parameter("Result files", String(resultFiles.length));
      await attachment("allure-results-files.json", JSON.stringify(resultFiles, null, 2), ContentType.JSON);

      const results = await step("parse allure results", async () => await readAllureResultsDir(resolvedResultsDir));

      await ctx.parameter("Logical tests", String(results.tests.length));
      await ctx.parameter("Containers", String(results.groups.length));

      return results;
    });
  } finally {
    logTestCafeDebug("final cleanup start", {
      resolvedResultsDir,
      testDir,
    });

    restoreAllureTestRuntime(previousAllureRuntime);
    process.chdir(oldCwd);
    logTestCafeDebug("cwd restored", { cwd: oldCwd });

    if (staticServer) {
      try {
        logTestCafeDebug("static server close start");
        await staticServer.close();
        logTestCafeDebug("static server close done");
      } catch (error) {
        // Best effort cleanup for test harness resources.
        logTestCafeDebug("static server close failed", error);
      }
    }

    await cleanupTestCafeBrowserProcesses();
    await cleanupTrackedTestCafeTempDirs();

    logTestCafeDebug("remove results dir start", { resolvedResultsDir });
    await removePath(resolvedResultsDir, { ignoreErrors: true });
    logTestCafeDebug("remove results dir done", { resolvedResultsDir });

    logTestCafeDebug("remove test dir start", { testDir });
    await removePath(testDir, { ignoreErrors: true });
    logTestCafeDebug("remove test dir done", { testDir });
    logTestCafeDebug("final cleanup done");
  }
};

const toRequirePath = (fromDir: string, resolvedPath: string) => {
  const relativePath = relative(fromDir, resolvedPath);
  const normalizedPath = relativePath.replaceAll("\\", "/");

  if (isAbsolute(relativePath)) {
    return normalizedPath;
  }

  return normalizedPath.startsWith(".") ? normalizedPath : `./${normalizedPath}`;
};

export const getPackageRequirePath = (request: string, fromDir: string) => {
  const resolvedPath = isAbsolute(request) ? request : require.resolve(request);

  return toRequirePath(fromDir, resolvedPath);
};

export const check = async <T>(name: string, body: () => T | Promise<T>) => {
  return await step(name, async () => await body());
};
