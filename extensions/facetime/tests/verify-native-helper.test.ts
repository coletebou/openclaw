import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const macIt = process.platform === "darwin" ? it : it.skip;
const shellIt = process.platform === "win32" ? it.skip : it;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const verifier = resolve(import.meta.dirname, "../scripts/verify-native-helper.sh");
const trustedTeamId = "ABCDE12345";
const localWarning = `Warning: accepting locally signed FaceTime helper (team ${trustedTeamId})\n`;

const codesignFixture = `#!/bin/bash
set -eu
[[ "$1" == "--verify" && "$2" == "--strict" ]] || exit 2
case "$3" in
  --check-notarization)
    printf 'notarization\\n' >> "$FIXTURE_LOG"
    [[ "$4" == '-R=notarized' && "$5" == "$FIXTURE_HELPER" && "$FIXTURE_SIGNER" == foundation ]]
    ;;
  '--test-requirement==anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "'*'" and certificate leaf[subject.CN] = "Developer ID Application: OpenClaw Foundation ('*')"')
    printf 'foundation\\n' >> "$FIXTURE_LOG"
    [[ "$4" == "$FIXTURE_HELPER" && "$FIXTURE_SIGNER" == foundation* ]]
    ;;
  '--test-requirement==anchor apple generic and certificate leaf[subject.OU] = "'*'"')
    printf 'local\\n' >> "$FIXTURE_LOG"
    [[ "$4" == "$FIXTURE_HELPER" && "$FIXTURE_SIGNER" == local &&
        "$3" == '--test-requirement==anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"' ]]
    ;;
  *) exit 2 ;;
esac
`;

describe("FaceTime native helper verification", () => {
  shellIt.each([
    ["foundation", "", "foundation", ["foundation", "notarization"]],
    ["foundation", trustedTeamId, "foundation", ["foundation", "notarization"]],
    ["foundation-without-ticket", "", undefined, ["foundation", "notarization"]],
    [
      "foundation-without-ticket",
      trustedTeamId,
      undefined,
      ["foundation", "notarization", "local"],
    ],
    ["local", trustedTeamId, "local", ["foundation", "local"]],
    ["local", "ZYXWV98765", undefined, ["foundation", "local"]],
    ["unsigned", trustedTeamId, undefined, ["foundation", "local"]],
    ["adhoc", trustedTeamId, undefined, ["foundation", "local"]],
    ["local", "", undefined, ["foundation"]],
  ] as const)("verifies %s with configured team %j", async (signer, teamId, accepted, checks) => {
    const fixture = tempDirs.make("openclaw-facetime-signature-");
    const helper = join(fixture, "FaceTimeHelper.dylib");
    const codesign = join(fixture, "codesign");
    const portableVerifier = join(fixture, "verify-native-helper.sh");
    const log = join(fixture, "codesign.log");
    await writeFile(helper, "");
    await writeFile(codesign, codesignFixture, { mode: 0o700 });
    const source = await readFile(verifier, "utf8");
    await writeFile(
      portableVerifier,
      source.replaceAll("/usr/bin/codesign", '"$FIXTURE_CODESIGN"'),
    );

    const result = execFileAsync("/bin/bash", [portableVerifier, "--report-signing", helper], {
      env: {
        ...process.env,
        OPENCLAW_FACETIME_TRUSTED_TEAM_ID: teamId,
        FIXTURE_CODESIGN: codesign,
        FIXTURE_HELPER: helper,
        FIXTURE_SIGNER: signer,
        FIXTURE_LOG: log,
      },
    });
    if (accepted) {
      await expect(result).resolves.toEqual({
        stdout: `${accepted}\n`,
        stderr: accepted === "local" ? localWarning : "",
      });
    } else {
      await expect(result).rejects.toMatchObject({ code: 1, stdout: "" });
    }
    expect((await readFile(log, "utf8")).trim().split("\n")).toEqual(checks);
  });

  macIt("rejects an ad-hoc signature even when local verification is enabled", async () => {
    const fixture = tempDirs.make("openclaw-facetime-signature-");
    const source = join(fixture, "helper.c");
    const helper = join(fixture, "FaceTimeHelper.dylib");
    await writeFile(source, "int openclaw_facetime_helper_fixture(void) { return 1; }\n");
    await execFileAsync("/usr/bin/clang", ["-dynamiclib", source, "-o", helper]);
    await execFileAsync("/usr/bin/codesign", ["--force", "--sign", "-", helper]);
    await expect(
      execFileAsync("/usr/bin/codesign", ["--verify", "--strict", helper]),
    ).resolves.toBeDefined();

    await expect(
      execFileAsync("/bin/bash", [verifier, helper], {
        env: { ...process.env, OPENCLAW_FACETIME_TRUSTED_TEAM_ID: trustedTeamId },
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining(
        "failed both Foundation and configured-team signature verification",
      ),
    });
  });
});
