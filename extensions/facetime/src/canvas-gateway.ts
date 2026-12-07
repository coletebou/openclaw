import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

const SESSION_KEY = "agent:main:main";

export type CanvasGatewayEvent = {
  runId: string;
  stream: "tool" | "lifecycle";
  data: Record<string, unknown>;
};

export function subscribeCanvasGateway(params: {
  url: string;
  deviceToken: string;
  onEvent: (event: CanvasGatewayEvent) => void;
  warn: (line: string) => void;
}): () => void {
  let subscribed = false;
  let stopped = false;
  let connection = 0;
  const client = new GatewayClient({
    url: params.url,
    deviceToken: params.deviceToken,
    role: "operator",
    scopes: ["operator.sessions.read"],
    sharedStateMode: "read-only",
    deviceAuthScope: params.url,
    clientDisplayName: "FaceTime activity canvas",
    onHelloOk() {
      const attempt = connection;
      void client
        .request<{ subscribed?: boolean; key?: string }>("sessions.messages.subscribe", {
          key: SESSION_KEY,
          mode: "narration",
        })
        .then((result) => {
          if (!stopped && connection === attempt) {
            subscribed = result?.subscribed === true && result.key === SESSION_KEY;
            if (!subscribed) {
              params.warn("FaceTime canvas Gateway did not subscribe to the configured session");
            }
          }
        })
        .catch(() => {
          if (!stopped && connection === attempt) {
            params.warn(
              "FaceTime canvas Gateway subscription rejected; check device scope and session access",
            );
          }
        });
    },
    onConnectError() {
      if (!stopped) {
        params.warn(
          "FaceTime canvas Gateway connection failed; check the URL and paired device credential",
        );
      }
    },
    onClose() {
      ++connection;
      subscribed = false;
    },
    onEvent(event) {
      if (!subscribed || stopped || (event.event !== "agent" && event.event !== "session.tool")) {
        return;
      }
      const { sessionKey, runId, stream, data } = asRecord(event.payload);
      if (
        sessionKey === SESSION_KEY &&
        typeof runId === "string" &&
        runId.length <= 256 &&
        (stream === "tool" || stream === "lifecycle")
      ) {
        params.onEvent({ runId, stream, data: asRecord(data) });
      }
    },
  });
  client.start();
  return () => {
    stopped = true;
    client.stop();
  };
}
