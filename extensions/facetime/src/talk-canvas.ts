import type { RealtimeVoiceTool } from "openclaw/plugin-sdk/realtime-voice";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { FaceTimeCanvasCall } from "./canvas-hub.js";

export const FACETIME_PROGRESS_TOOL_NAME = "facetime_progress";
export const FACETIME_CANVAS_TOOL_NAME = "facetime_canvas";

export const FACETIME_PROGRESS_TOOL: RealtimeVoiceTool = {
  type: "function",
  name: FACETIME_PROGRESS_TOOL_NAME,
  description:
    "Check the latest verified activity and elapsed time while an agent consult is working. Use it when the caller asks what you are doing or how far along you are.",
  parameters: { type: "object", properties: {} },
};

export const FACETIME_CANVAS_TOOL: RealtimeVoiceTool = {
  type: "function",
  name: FACETIME_CANVAS_TOOL_NAME,
  description:
    "Control the shared FaceTime canvas. Close it, change layout, scroll, highlight an element, set group privacy, or show a short plain-text card. Group content requires explicit groupSafe approval.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["close", "layout", "scroll", "highlight", "privacy", "quick_card"],
      },
      orientation: { type: "string", enum: ["portrait", "landscape"] },
      pip: { type: "string", enum: ["corner", "off"] },
      direction: { type: "string", enum: ["up", "down"] },
      selector: { type: "string", description: "Optional CSS selector to scroll to or highlight." },
      mode: { type: "string", enum: ["private", "group"] },
      title: { type: "string" },
      text: { type: "string" },
      groupSafe: {
        type: "boolean",
        description: "True when the caller explicitly wants this content shared with the group.",
      },
    },
    required: ["action"],
  },
};

const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function controlFaceTimeCanvas(call: FaceTimeCanvasCall, input: unknown) {
  const args = asRecord(input);
  const groupSafe = args.groupSafe === true;
  const selector =
    typeof args.selector === "string" && args.selector.length <= 512
      ? JSON.stringify(args.selector)
      : undefined;
  switch (args.action) {
    case "close":
      return call.applyStage({ type: "stage.clear" }, true);
    case "layout":
      return call.applyStage(
        { type: "stage.viewport", orientation: args.orientation, pip: args.pip },
        groupSafe,
      );
    case "scroll": {
      const js = selector
        ? `document.querySelector(${selector})?.scrollIntoView()`
        : args.direction === "up" || args.direction === "down"
          ? `scrollBy(0, innerHeight * ${args.direction === "up" ? -0.75 : 0.75})`
          : undefined;
      if (js) {
        return call.applyStage({ type: "stage.exec_js", js }, groupSafe);
      }
      break;
    }
    case "highlight":
      if (selector) {
        return call.applyStage(
          {
            type: "stage.patch",
            ops: [
              {
                op: "set_style",
                selector: args.selector,
                name: "outline",
                value: "3px solid #ffd66b",
              },
            ],
          },
          groupSafe,
        );
      }
      break;
    case "privacy":
      if (args.mode === "private" || args.mode === "group") {
        call.setPrivacy(args.mode === "group");
        return { ok: true, mode: call.isGroup() ? "group" : "private" };
      }
      break;
    case "quick_card":
      if (
        typeof args.title === "string" &&
        args.title.length <= 160 &&
        typeof args.text === "string" &&
        args.text.length <= 1_000
      ) {
        return call.applyStage(
          {
            type: "stage.set_doc",
            title: args.title,
            html: `<h1>${escapeHtml(args.title)}</h1><p>${escapeHtml(args.text)}</p>`,
            orientation: args.orientation,
          },
          groupSafe,
        );
      }
      break;
  }
  return { ok: false, error: "Invalid canvas tool arguments" };
}
