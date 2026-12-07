import { constants } from "node:fs";
import { access, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";

const NATIVE_PROTOCOL = "NATIVE_PROTOCOL_VERSION=1";
const NATIVE_DIRS = [
  "/opt/homebrew/opt/openclaw-facetime/libexec",
  "/usr/local/opt/openclaw-facetime/libexec",
] as const;
const INSTALL_COMMAND = "brew install openclaw/tap/openclaw-facetime";

type NativeHelperOptions = {
  pluginRoot: string;
  runCommandWithTimeout: PluginRuntime["system"]["runCommandWithTimeout"];
  trustedTeamId?: string;
};

export function faceTimeNativeHelperEnv(trustedTeamId?: string): NodeJS.ProcessEnv {
  return { OPENCLAW_FACETIME_TRUSTED_TEAM_ID: trustedTeamId ?? "" };
}

export function logFaceTimeHelperSigningWarning(
  logger: Pick<RuntimeLogger, "warn">,
  stderr: string,
  trustedTeamId?: string,
): void {
  if (trustedTeamId) {
    const warning = `Warning: accepting locally signed FaceTime helper (team ${trustedTeamId})`;
    if (stderr.split("\n").includes(warning)) {
      logger.warn(`[facetime] ${warning}`);
    }
  }
}

function resolveHelperDylib(): string {
  return resolve(
    homedir(),
    "Library",
    "Containers",
    "com.apple.FaceTime",
    "Data",
    "tmp",
    "FaceTimeHelper.dylib",
  );
}

function resolveHelperStateFile(name: "helper-ipc-key" | "helper-build.sha256"): string {
  return resolve(homedir(), "Library", "Application Support", "OpenClaw", "FaceTime", name);
}

/** Where `callRecords.enabled` keeps each call's timeline, words and looked-at frames. */
export function resolveFaceTimeCallRecordsDir(): string {
  return resolve(homedir(), "Library", "Application Support", "OpenClaw", "FaceTime", "calls");
}

async function resolveNativeInstall(): Promise<{
  buildId: string;
  capture: string;
  helper: string;
}> {
  for (const directory of NATIVE_DIRS) {
    const capture = resolve(directory, "facetime-audio-capture");
    const helper = resolve(directory, "FaceTimeHelper.dylib");
    const buildIdFile = resolve(directory, "FaceTimeHelper.build-id");
    const protocolFile = resolve(directory, "native-protocol.env");
    try {
      await Promise.all([access(capture, constants.X_OK), access(helper, constants.R_OK)]);
      const [buildId, protocol] = await Promise.all([
        readFile(buildIdFile, "utf8").then((value) => value.trim()),
        readFile(protocolFile, "utf8").then((value) => value.trim()),
      ]);
      if (!/^[\da-f]{64}$/u.test(buildId) || protocol !== NATIVE_PROTOCOL) {
        continue;
      }
      return { buildId, capture, helper };
    } catch {
      // Try the other supported Homebrew prefix.
    }
  }
  throw new Error(`Compatible FaceTime native helpers are not installed. Run: ${INSTALL_COMMAND}`);
}

async function inspectHelperSigning(
  options: NativeHelperOptions,
  helper: string,
): Promise<"foundation" | "local" | undefined> {
  const script = resolve(options.pluginRoot, "scripts", "verify-native-helper.sh");
  const result = await options
    .runCommandWithTimeout(["/bin/bash", script, "--report-signing", helper], {
      timeoutMs: 120_000,
      env: faceTimeNativeHelperEnv(options.trustedTeamId),
    })
    .catch(() => undefined);
  if (result?.code === 0) {
    const signing = result.stdout.trim();
    if (signing === "foundation" || (signing === "local" && options.trustedTeamId)) {
      return signing;
    }
  }
  return undefined;
}

export async function inspectStagedFaceTimeHelperSigning(options: NativeHelperOptions) {
  return await inspectHelperSigning(options, resolveHelperDylib());
}

export async function inspectFaceTimeNativePackage(
  options?: NativeHelperOptions,
): Promise<boolean> {
  return await resolveNativeInstall().then(
    async ({ helper }) =>
      !options?.trustedTeamId || Boolean(await inspectHelperSigning(options, helper)),
    () => false,
  );
}

export async function inspectFaceTimeArtifacts(options: NativeHelperOptions) {
  const readable = async (file: string, mode: number) => {
    try {
      await access(file, mode);
      return true;
    } catch {
      return false;
    }
  };
  const helperTempDir = resolve(
    homedir(),
    "Library",
    "Containers",
    "com.apple.FaceTime",
    "Data",
    "tmp",
  );
  const countHelpers = async (directory: string) => {
    try {
      return (await readdir(directory)).filter(
        (name) => name.startsWith("FaceTimeHelper") && name.endsWith(".dylib"),
      ).length;
    } catch {
      return 0;
    }
  };
  const [
    nativeInstall,
    stagedHelper,
    helperKey,
    helperBuildStamp,
    stagedHelperDylibs,
    cachedDriver,
  ] = await Promise.all([
    inspectFaceTimeNativePackage(options),
    options.trustedTeamId
      ? inspectStagedFaceTimeHelperSigning(options).then(Boolean)
      : readable(resolveHelperDylib(), constants.R_OK),
    readable(resolveHelperStateFile("helper-ipc-key"), constants.R_OK),
    readable(resolveHelperStateFile("helper-build.sha256"), constants.R_OK),
    countHelpers(helperTempDir),
    readable(
      resolve(
        homedir(),
        "Library",
        "Caches",
        "OpenClaw",
        "FaceTime",
        "driver",
        "OpenClawBridge.driver",
      ),
      constants.R_OK,
    ),
  ]);
  return {
    nativeInstall,
    stagedHelper,
    helperKey,
    helperBuildStamp,
    stagedHelperDylibs,
    cachedDriver,
  };
}

export async function ensureCaptureBinary(): Promise<string> {
  return (await resolveNativeInstall()).capture;
}

/**
 * The FaceTime window capture helper ships in the same native package as the audio helper.
 * Native packages released before it exist, so its absence only turns vision off.
 */
export async function resolveVideoCaptureBinary(): Promise<string | undefined> {
  const video = resolve((await resolveNativeInstall()).capture, "..", "facetime-video-capture");
  try {
    await access(video, constants.X_OK);
    return video;
  } catch {
    return undefined;
  }
}

export async function ensureHelperArtifacts(
  params: NativeHelperOptions & { logger: Pick<RuntimeLogger, "warn"> },
): Promise<{ buildId: string; ipcKey: string }> {
  const installation = await resolveNativeInstall();
  const stageScript = resolve(params.pluginRoot, "scripts", "stage-helper.sh");
  const result = await params.runCommandWithTimeout(["/bin/bash", stageScript, "--if-needed"], {
    timeoutMs: 120_000,
    env: faceTimeNativeHelperEnv(params.trustedTeamId),
  });
  if (result.code !== 0) {
    throw new Error(
      `FaceTime native helper staging failed: ${result.stderr || result.stdout || `exit ${result.code}`}`,
    );
  }
  logFaceTimeHelperSigningWarning(params.logger, result.stderr, params.trustedTeamId);
  await access(resolveHelperDylib(), constants.R_OK);
  const ipcKey = (await readFile(resolveHelperStateFile("helper-ipc-key"), "utf8")).trim();
  const stagedBuildId = (
    await readFile(resolveHelperStateFile("helper-build.sha256"), "utf8")
  ).trim();
  if (!/^[\da-f]{64}$/u.test(ipcKey)) {
    throw new Error("FaceTime helper produced an invalid IPC authentication key");
  }
  if (stagedBuildId !== installation.buildId) {
    throw new Error("Staged FaceTime helper does not match the installed native package");
  }
  return { buildId: installation.buildId, ipcKey };
}
