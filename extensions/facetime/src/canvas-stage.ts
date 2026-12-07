import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { redactCanvasText } from "./canvas-redactor.js";

export const FACETIME_CANVAS_SHELL = "/facetime/canvas/shell.html";
export const FACETIME_CANVAS_WS = "/facetime/canvas/ws";
export const CANVAS_MAX_BODY_BYTES = 512 * 1024;
export type CanvasOrientation = "portrait" | "landscape";
export type CanvasView = { type: "canvas"; active: boolean; orientation: CanvasOrientation };
export type CanvasViewport = {
  type: "stage.viewport";
  orientation: CanvasOrientation;
  pip: "corner" | "off";
};

type Patch =
  | { op: "set_html" | "append"; selector: string; html: string }
  | { op: "set_text"; selector: string; text: string }
  | { op: "set_attr" | "set_style"; selector: string; name: string; value: string }
  | { op: "toggle_class"; selector: string; name: string; force?: boolean }
  | { op: "remove"; selector: string };

export type CanvasStageMessage =
  | {
      type: "stage.set_doc";
      html: string;
      title: string;
      orientation: CanvasOrientation;
      fps: "reactive" | 15 | 30;
    }
  | { type: "stage.patch"; ops: Patch[] }
  | { type: "stage.exec_js"; js: string }
  | CanvasViewport
  | { type: "stage.clear" };

function readText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length <= max ? redactCanvasText(value) : undefined;
}

function readOrientation(value: unknown): CanvasOrientation | undefined {
  return value === "portrait" || value === "landscape" ? value : undefined;
}

function readPatch(value: unknown): Patch | undefined {
  const args = asRecord(value);
  const selector = readText(args.selector, 512)?.trim();
  if (!selector) {
    return undefined;
  }
  const { op } = args;
  switch (op) {
    case "remove":
      return { op, selector };
    case "set_html":
    case "append": {
      const html = readText(args.html, CANVAS_MAX_BODY_BYTES);
      return html === undefined ? undefined : { op, selector, html };
    }
    case "set_text": {
      const text = readText(args.text, CANVAS_MAX_BODY_BYTES);
      return text === undefined ? undefined : { op, selector, text };
    }
    case "set_attr":
    case "set_style":
    case "toggle_class": {
      const name = readText(args.name, 128);
      if (!name || !/^[\w:-]+$/u.test(name)) {
        return undefined;
      }
      if (op === "toggle_class") {
        const force = args.force;
        return force === undefined || typeof force === "boolean"
          ? { op, selector, name, force }
          : undefined;
      }
      const text = readText(args.value, CANVAS_MAX_BODY_BYTES);
      return text === undefined ? undefined : { op, selector, name, value: text };
    }
    default:
      return undefined;
  }
}

/** Validate an ingress op and explicitly project only its allowed, redacted fields. */
export function readCanvasStageMessage(value: unknown): CanvasStageMessage | undefined {
  const args = asRecord(value);
  const { type } = args;
  switch (type) {
    case "stage.set_doc": {
      const html = readText(args.html, CANVAS_MAX_BODY_BYTES);
      const title = readText(args.title ?? "", 160);
      const orientation = readOrientation(args.orientation ?? "portrait");
      const fps = args.fps ?? "reactive";
      if (
        html !== undefined &&
        title !== undefined &&
        orientation &&
        (fps === "reactive" || fps === 15 || fps === 30)
      ) {
        return { type, html, title, orientation, fps };
      }
      return undefined;
    }
    case "stage.patch": {
      if (!Array.isArray(args.ops) || args.ops.length === 0 || args.ops.length > 100) {
        return undefined;
      }
      const ops = (args.ops as unknown[]).map(readPatch);
      return ops.every((op) => op !== undefined) ? { type, ops } : undefined;
    }
    case "stage.exec_js": {
      const js = readText(args.js, 16 * 1024);
      return js ? { type, js } : undefined;
    }
    case "stage.viewport": {
      const orientation = readOrientation(args.orientation);
      const pip = args.pip ?? "corner";
      return orientation && (pip === "corner" || pip === "off")
        ? { type, orientation, pip }
        : undefined;
    }
    case "stage.clear":
      return { type };
    default:
      return undefined;
  }
}
