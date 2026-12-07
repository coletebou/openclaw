import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  ErrorCodes,
  errorShape,
  type GatewayRequestHandlerOptions,
} from "openclaw/plugin-sdk/gateway-runtime";
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type OpenClawPluginDefinition,
} from "openclaw/plugin-sdk/plugin-entry";
import { FACETIME_CANVAS_SHELL, FACETIME_CANVAS_WS } from "./src/canvas-stage.js";
import { resolveFaceTimeConfig, validateFaceTimeConfig } from "./src/config.js";
import { inspectFaceTimeDriver, uninstallFaceTimeDriver } from "./src/driver-setup.js";
import { inspectFaceTimeNativePackage } from "./src/plugin-paths.js";
import { runFaceTimeSetup } from "./src/setup.js";
import { inspectFaceTimeStaticStatus } from "./src/static-status.js";
import { createFaceTimeCallTool, resolveFaceTimeToolApproval } from "./src/tool.js";

const faceTimePlugin: OpenClawPluginDefinition = definePluginEntry({
  id: "facetime",
  name: "FaceTime",
  description: "Experimental private FaceTime realtime voice carrier for OpenClaw agents",
  configSchema: { parse: resolveFaceTimeConfig },
  register(api: OpenClawPluginApi) {
    const config = resolveFaceTimeConfig(api.pluginConfig);
    const validation = validateFaceTimeConfig(config);
    const pluginRoot = api.rootDir ?? api.resolvePath(".");
    let runtimePromise: Promise<import("./runtime-api.js").FaceTimeRuntime> | undefined;
    let avatarFeedPromise: Promise<import("./runtime-api.js").FaceTimeAvatarFeed> | undefined;
    let canvasHubPromise: Promise<import("./runtime-api.js").FaceTimeCanvasHub> | undefined;
    let uninstalling = false;

    // One feed serves the avatar page and every call's voice levels. It loads with the first
    // viewer or the runtime, whichever comes first.
    const ensureAvatarFeed = () =>
      (avatarFeedPromise ??= import("./runtime-api.js").then(({ createFaceTimeAvatarFeed }) =>
        createFaceTimeAvatarFeed({ pluginRoot }),
      ));

    const ensureCanvasHub = () =>
      (canvasHubPromise ??= import("./runtime-api.js").then(async ({ createFaceTimeCanvasHub }) => {
        const avatarFeed = config.avatar.enabled ? await ensureAvatarFeed() : undefined;
        return createFaceTimeCanvasHub({
          pluginRoot,
          gatewayPort: api.config.gateway?.port ?? 18789,
          config: config.canvas,
          logger: api.logger,
          broadcastView: avatarFeed?.setCanvas,
        });
      }));

    const ensureRuntime = async () => {
      if (uninstalling) {
        throw new Error("facetime native uninstall is in progress");
      }
      if (!config.enabled) {
        throw new Error("facetime disabled in plugin config");
      }
      if (!validation.valid) {
        throw new Error(validation.errors.join("; "));
      }
      runtimePromise ??= import("./runtime-api.js")
        .then(async ({ createFaceTimeRuntime }) =>
          createFaceTimeRuntime({
            config,
            fullConfig: api.config,
            runtime: api.runtime,
            logger: api.logger,
            pluginRoot,
            avatar: config.avatar.enabled ? (await ensureAvatarFeed()).sink : undefined,
            canvas: config.canvas.enabled ? await ensureCanvasHub() : undefined,
          }),
        )
        .catch((error: unknown) => {
          runtimePromise = undefined;
          throw error;
        });
      return await runtimePromise;
    };

    const getStatus = async () => {
      const current = runtimePromise;
      if (current) {
        try {
          return await (await current).status();
        } catch {
          // Static status remains available after a failed or interrupted activation.
        }
      }
      return await inspectFaceTimeStaticStatus({
        config,
        configErrors: validation.errors,
        pluginRoot,
        runCommandWithTimeout: api.runtime.system.runCommandWithTimeout,
      });
    };
    const stopRuntime = async () => {
      const canvas = canvasHubPromise;
      canvasHubPromise = undefined;
      (await canvas)?.close();
      const feed = avatarFeedPromise;
      avatarFeedPromise = undefined;
      (await feed)?.close();
      const current = runtimePromise;
      if (!current) {
        return;
      }
      await (await current).stop();
      if (runtimePromise === current) {
        runtimePromise = undefined;
      }
    };

    api.registerTool(() => createFaceTimeCallTool({ ensureRuntime, getStatus }), {
      name: "facetime_call",
    });
    api.on("before_tool_call", (event) => {
      if (event.toolName !== "facetime_call") {
        return undefined;
      }
      return resolveFaceTimeToolApproval(event.params);
    });

    if (config.enabled && config.avatar.enabled) {
      // OBS on this Mac loads the page as a browser source; OBS Virtual Camera carries it into
      // the call. The feed admits only direct loopback viewers, so it needs no Gateway token
      // in an OBS scene file.
      api.registerHttpRoute({
        path: "/facetime/avatar",
        auth: "plugin",
        match: "exact",
        handler: async (req, res) => await (await ensureAvatarFeed()).handleRequest(req, res),
        handleUpgrade: async (req, socket, head) =>
          (await ensureAvatarFeed()).handleUpgrade(req, socket, head),
      });
      api.registerHttpRoute({
        path: "/facetime/avatar/loop.mp4",
        auth: "plugin",
        match: "exact",
        handler: async (req, res) => await (await ensureAvatarFeed()).handleRequest(req, res),
      });
    }

    if (config.enabled && config.canvas.enabled) {
      api.registerHttpRoute({
        path: FACETIME_CANVAS_SHELL,
        auth: "plugin",
        match: "exact",
        handler: async (req, res) => await (await ensureCanvasHub()).handleRequest(req, res),
      });
      api.registerHttpRoute({
        path: FACETIME_CANVAS_WS,
        auth: "plugin",
        match: "exact",
        handler: async (_req, res) => {
          res.writeHead(426, { Upgrade: "websocket" }).end();
          return true;
        },
        handleUpgrade: async (req, socket, head) =>
          (await ensureCanvasHub()).handleUpgrade(req, socket, head),
      });
    }

    api.registerService({
      id: "facetime-runtime",
      async start() {
        if (!config.enabled || !validation.valid) {
          return;
        }
        try {
          await ensureRuntime();
          if (config.canvas.enabled) {
            (await ensureCanvasHub()).start();
          }
        } catch (error) {
          api.logger.warn(`[facetime] startup skipped: ${formatErrorMessage(error)}`);
        }
      },
      stop: stopRuntime,
    });

    const registerGateway = (
      name: string,
      scope: "operator.read" | "operator.write" | "operator.admin",
      handler: (options: GatewayRequestHandlerOptions) => Promise<unknown>,
    ) => {
      api.registerGatewayMethod(
        name,
        async (options: GatewayRequestHandlerOptions) => {
          try {
            options.respond(true, await handler(options));
          } catch (error) {
            options.respond(
              false,
              undefined,
              errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)),
            );
          }
        },
        { scope },
      );
    };

    registerGateway("facetime.status", "operator.read", getStatus);
    registerGateway("facetime.setup", "operator.admin", async () => {
      const nativeHelper = {
        pluginRoot,
        runCommandWithTimeout: api.runtime.system.runCommandWithTimeout,
        trustedTeamId: config.helper.trustedTeamId,
      };
      const nativePackageReady = await inspectFaceTimeNativePackage(nativeHelper);
      if (!nativePackageReady) {
        return await runFaceTimeSetup({
          config,
          nativePackageReady,
          pluginRoot,
          runCommandWithTimeout: api.runtime.system.runCommandWithTimeout,
        });
      }
      let runtime: import("./runtime-api.js").FaceTimeRuntime;
      try {
        runtime = await ensureRuntime();
      } catch (runtimeError) {
        return await runFaceTimeSetup({
          config,
          nativePackageReady: await inspectFaceTimeNativePackage(nativeHelper),
          pluginRoot,
          runCommandWithTimeout: api.runtime.system.runCommandWithTimeout,
          runtimeError: formatErrorMessage(runtimeError),
        });
      }
      return await runtime.setup();
    });
    registerGateway("facetime.driverStatus", "operator.read", async () => ({
      status: await inspectFaceTimeDriver({
        pluginRoot,
        runCommandWithTimeout: api.runtime.system.runCommandWithTimeout,
      }),
    }));
    const installDriver = async () => ({
      ok: true,
      ...(await (await ensureRuntime()).installDriver()),
    });
    for (const name of ["facetime.installDriver", "facetime.updateDriver"]) {
      registerGateway(name, "operator.admin", installDriver);
    }
    registerGateway("facetime.uninstall", "operator.admin", async () => {
      if (uninstalling) {
        throw new Error("facetime native uninstall is already in progress");
      }
      uninstalling = true;
      try {
        await stopRuntime();
        await uninstallFaceTimeDriver({
          pluginRoot,
          runCommandWithTimeout: api.runtime.system.runCommandWithTimeout,
        });
        return {
          ok: true,
          guidance: "Quit and reopen FaceTime before re-enabling this plugin.",
        };
      } finally {
        uninstalling = false;
      }
    });
    registerGateway(
      "facetime.preflight",
      "operator.admin",
      async () => await (await ensureRuntime()).preflight(),
    );
    // Runs the chained voice stages with no call. `agent: true` sends the agent a real turn.
    registerGateway("facetime.voiceProbe", "operator.admin", async ({ params }) => {
      const record: Record<string, unknown> = params && typeof params === "object" ? params : {};
      const { probeFaceTimeChainedVoice } = await import("./runtime-api.js");
      return await probeFaceTimeChainedVoice({
        config,
        fullConfig: api.config,
        runtime: api.runtime,
        logger: api.logger,
        text: typeof record.text === "string" ? record.text : undefined,
        say: typeof record.say === "string" ? record.say : undefined,
        agent: record.agent === true,
      });
    });
    registerGateway("facetime.dial", "operator.write", async ({ params }) => {
      const record = params && typeof params === "object" ? params : {};
      const handle = "handle" in record ? record.handle : undefined;
      const mode = "mode" in record ? record.mode : undefined;
      return { ok: true, ...(await (await ensureRuntime()).dial({ handle, mode })) };
    });
    registerGateway("facetime.avatar", "operator.write", async ({ params }) => {
      if (!config.avatar.enabled) {
        throw new Error("the FaceTime avatar is not enabled");
      }
      const avatar =
        params && typeof params === "object" && "avatar" in params ? params.avatar : "";
      return (await ensureAvatarFeed()).sink.chooseAvatar(
        typeof avatar === "string" && avatar.trim() ? avatar : undefined,
      );
    });
    registerGateway("facetime.hangup", "operator.write", async ({ params }) => {
      const callUUID =
        params && typeof params === "object" && "callUUID" in params ? params.callUUID : undefined;
      return { ok: true, ...(await (await ensureRuntime()).hangup({ callUUID })) };
    });
  },
});

export default faceTimePlugin;
