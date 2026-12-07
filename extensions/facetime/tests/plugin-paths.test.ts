import { access, readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureCaptureBinary,
  ensureHelperArtifacts,
  inspectFaceTimeNativePackage,
} from "../src/plugin-paths.js";

vi.mock("node:fs/promises", () => ({ access: vi.fn(), readFile: vi.fn(), readdir: vi.fn() }));

const homebrewDir = "/opt/homebrew/opt/openclaw-facetime/libexec";

describe("plugin paths", () => {
  beforeEach(() => {
    vi.mocked(access)
      .mockReset()
      .mockImplementation(async (path) => {
        if (
          !String(path).startsWith(homebrewDir) &&
          !String(path).endsWith("FaceTimeHelper.dylib")
        ) {
          throw new Error("missing");
        }
      });
    vi.mocked(readFile)
      .mockReset()
      .mockImplementation(async (path) =>
        typeof path === "string" && path.endsWith("native-protocol.env")
          ? "NATIVE_PROTOCOL_VERSION=1\n"
          : `${"b".repeat(64)}\n`,
      );
  });

  it("inspects native package readiness without staging runtime artifacts", async () => {
    await expect(inspectFaceTimeNativePackage()).resolves.toBe(true);
    vi.mocked(access).mockRejectedValue(new Error("missing"));
    await expect(inspectFaceTimeNativePackage()).resolves.toBe(false);
  });

  it("uses configured signing verification for native package readiness", async () => {
    const runCommandWithTimeout = vi
      .fn()
      .mockResolvedValueOnce({ code: 0, stdout: "local\n", stderr: "" })
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "signature verification failed" });
    const options = {
      pluginRoot: "/tmp/facetime",
      trustedTeamId: "ABCDE12345",
      runCommandWithTimeout,
    };
    await expect(inspectFaceTimeNativePackage(options)).resolves.toBe(true);
    await expect(inspectFaceTimeNativePackage(options)).resolves.toBe(false);
    expect(runCommandWithTimeout).toHaveBeenLastCalledWith(
      [
        "/bin/bash",
        "/tmp/facetime/scripts/verify-native-helper.sh",
        "--report-signing",
        `${homebrewDir}/FaceTimeHelper.dylib`,
      ],
      { timeoutMs: 120_000, env: { OPENCLAW_FACETIME_TRUSTED_TEAM_ID: "ABCDE12345" } },
    );
  });

  it("rejects an incompatible native protocol", async () => {
    vi.mocked(readFile).mockImplementation(async (path) =>
      typeof path === "string" && path.endsWith("native-protocol.env")
        ? "NATIVE_PROTOCOL_VERSION=2\n"
        : `${"b".repeat(64)}\n`,
    );
    await expect(ensureCaptureBinary()).rejects.toThrow(
      "Compatible FaceTime native helpers are not installed. Run: brew install openclaw/tap/openclaw-facetime",
    );
  });

  it.each([undefined, "ABCDE12345"])(
    "stages the helper with configured team %s",
    async (trustedTeamId) => {
      const warning = "Warning: accepting locally signed FaceTime helper (team ABCDE12345)";
      const runCommandWithTimeout = vi.fn().mockResolvedValue({
        code: 0,
        stdout: "",
        stderr: trustedTeamId ? `${warning}\n` : "",
      });
      const logger = { warn: vi.fn() };
      await expect(
        ensureHelperArtifacts({
          pluginRoot: "/tmp/facetime",
          runCommandWithTimeout,
          trustedTeamId,
          logger,
        }),
      ).resolves.toMatchObject({ buildId: "b".repeat(64), ipcKey: "b".repeat(64) });
      expect(runCommandWithTimeout).toHaveBeenCalledWith(
        ["/bin/bash", "/tmp/facetime/scripts/stage-helper.sh", "--if-needed"],
        { timeoutMs: 120_000, env: { OPENCLAW_FACETIME_TRUSTED_TEAM_ID: trustedTeamId ?? "" } },
      );
      expect(logger.warn.mock.calls).toEqual(trustedTeamId ? [[`[facetime] ${warning}`]] : []);
    },
  );
});
