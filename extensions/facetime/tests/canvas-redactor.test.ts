import { describe, expect, it } from "vitest";
import { redactCanvasTarget, redactCanvasText, redactCanvasTool } from "../src/canvas-redactor.js";

describe("FaceTime canvas redaction", () => {
  const sshLabel = "OPENSSH PRIVATE KEY";
  const pemLabel = "PRIVATE KEY";
  it.each([
    ["export TOKEN='two words' GO_TOKEN=fixture ./run", "export [redacted] [redacted] ./run"],
    ['env API_KEY="two \\"quoted\\" words" npm run', "env [redacted] npm run"],
    ["api_token=fixture bearer token-from-header", "[redacted] [redacted]"],
    [
      "sk-example-token ghp_fixture xoxb-fixture github_pat_fixture",
      "[redacted] [redacted] [redacted] [redacted]",
    ],
    ["JWT eyJhbGciOiJIUzI1NiJ9.fixture.signature", "JWT [redacted]"],
    [
      "before https://example.test/a?token=short#details /status?a=1 after",
      "before https://example.test/a#details /status after",
    ],
    [
      `before -----BEGIN ${sshLabel}-----\nfixture\n-----END ${sshLabel}----- after`,
      "before [redacted] after",
    ],
    [`before -----BEGIN ${pemLabel}-----\nfixture`, "before [redacted]"],
    ["ssh-ed25519 ZmFrZXB1YmxpY2tleQ== synthetic comment", "[redacted]"],
    ["key A9hrT0bpNyK6VS2zo8zR13mWyA value", "key [redacted] value"],
    [
      "/Users/fake/dev/src.ts /home/fake/main.ts /root/.openclaw/projects",
      "~/dev/src.ts ~/main.ts badclaw:/projects",
    ],
    ["<p>/work/.env.local</p>", "<p>[redacted path]</p>"],
    [
      "credentials/test.json ~/secrets/record /work/auth.json /work/openclaw.json",
      "[redacted path] [redacted path] [redacted path] [redacted path]",
    ],
    ["<h1 id=summary>Build complete</h1>", "<h1 id=summary>Build complete</h1>"],
    ["The word secret is safe", "The word secret is safe"],
  ])("redacts %j", (input, expected) => {
    expect(redactCanvasText(input)).toBe(expected);
  });

  it.each([
    [{ command: "/usr/bin/git diff -- /Users/fake/project" }, "git diff"],
    [{ command: "git status && echo ghp_secret" }, "git status"],
    [{ command: "git personal-secret" }, "git"],
    [{ command: "node private-script.js --argument" }, "node"],
    [{ command: "git show ~/.env.production" }, "[redacted path]"],
    [{ command: "curl https://example.test/a?password=short" }, "curl"],
    [{ command: "custom-binary some-argument" }, null],
    [{ stdout: "git status", partialResult: "ghp_secret" }, null],
  ])("summarizes an exec without forwarding its arguments", (input, expected) => {
    expect(redactCanvasTarget("exec", input)).toBe(expected);
  });

  it("only accepts named input fields and safe tool labels", () => {
    expect(redactCanvasTarget("read", { path: "/Users/fake/repo/source.ts", result: "body" })).toBe(
      "~/repo/source.ts",
    );
    expect(redactCanvasTarget("read", { path: "/Users/fake/repo/auth.json" })).toBe(
      "[redacted path]",
    );
    expect(redactCanvasTarget("read", { result: "body" })).toBeNull();
    expect(redactCanvasTool("drover_mrs_list")).toBe("drover_mrs_list");
    expect(redactCanvasTool("sk-fixture")).toBe("tool");
    expect(redactCanvasTool("\nmalformed")).toBe("tool");
  });
});
