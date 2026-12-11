// HTML compositions for the registry listing images (docs/listing/). The screenshot script
// captures real Paseo windows and close-ups, then renders one of these pages around them at 2x.
// Text here is marketing copy; everything inside the window and close-ups is a real capture.

export const LISTING_CANVAS = { width: 1280, height: 800 };

export interface Picture {
  /** PNG bytes. */
  png: Uint8Array;
  /** The capture's size in CSS pixels (the PNG is 2x). */
  width: number;
  height: number;
  /** For a close-up, its top-left corner in the window capture, in CSS pixels. */
  origin?: { x: number; y: number };
}

export interface FileCard {
  /** Shown in the card's title bar, e.g. "~/.config/paseo-commands/review-panel.md". */
  path: string;
  /** File text, shown unwrapped; lines past `maxLines` and long lines fade out. */
  text: string;
  /** Tokens to highlight, e.g. ["$ARGUMENTS"]. */
  highlight: string[];
  maxLines: number;
}

/** A close-up of part of a window capture. */
export type CloseUp = Picture & { origin: { x: number; y: number } };

/** Placement on the canvas, in CSS pixels; height follows the content. */
export interface Placement {
  x: number;
  y: number;
  width: number;
}

export type Callout =
  | { content: Picture | FileCard; at: Placement }
  /** A close-up with an `origin`, scaled by `magnify` over the same spot in the window. */
  | { content: CloseUp; magnify: number };

export interface Composition {
  layout: "split" | "stacked";
  eyebrow: string;
  /** May contain `<code>` for slash-command names; other text is escaped by the caller. */
  titleHtml: string;
  subtitle: string;
  /** Optional step row, e.g. ["Write", "Type /name", "Send"]. */
  steps?: string[];
  window: Picture;
  /** The window's placement on the canvas; it may bleed past the edges. */
  frame: { x: number; y: number; width: number };
  callouts?: Callout[];
  icon: Uint8Array;
}

const ACCENT = "#a8a2ff";

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const dataUrl = (png: Uint8Array) => `data:image/png;base64,${Buffer.from(png).toString("base64")}`;

function fileCardHtml(card: FileCard): string {
  const lines = card.text.replace(/\n+$/, "").split("\n");
  const shown = lines.slice(0, card.maxLines);
  // Tokens are matched in escaped text, so escape them the same way. No tokens, no pattern: an
  // empty alternation would match between every character.
  const tokens = card.highlight.map((t) => escapeHtml(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = tokens.length ? new RegExp(`(${tokens.join("|")})`, "g") : null;
  const body = shown
    .map((line, i) => {
      const escaped = escapeHtml(line);
      const html = pattern ? escaped.replace(pattern, '<mark class="token">$1</mark>') : escaped;
      const kind = i === 0 || line === "---" || /^\w+:/.test(line) ? " meta" : "";
      return `<div class="line${kind}">${html || "&nbsp;"}</div>`;
    })
    .join("");
  const fade = lines.length > shown.length ? '<div class="fade"></div>' : "";
  return `<div class="file">
    <div class="file-bar"><span class="file-icon">M↓</span>${escapeHtml(card.path)}</div>
    <div class="file-body">${body}${fade}</div>
  </div>`;
}

const TITLEBAR = 30;
const MARGIN = 24;

/** Maps a point in the window capture to the canvas. */
function toCanvas(c: Composition, [x, y]: [number, number]): [number, number] {
  const scale = c.frame.width / c.window.width;
  return [c.frame.x + x * scale, c.frame.y + TITLEBAR + y * scale];
}

/** Where a callout goes: as given, or centered over its source in the window, kept on the canvas. */
function place(c: Composition, callout: Callout): Placement & { height: number | null } {
  if ("at" in callout) {
    const { content } = callout;
    const height = "png" in content ? (content.height * callout.at.width) / content.width : null;
    return { ...callout.at, height };
  }
  const { content, magnify } = callout;
  const scale = (c.frame.width / c.window.width) * magnify;
  const width = content.width * scale;
  const height = content.height * scale;
  const [cx, cy] = toCanvas(c, [
    content.origin.x + content.width / 2,
    content.origin.y + content.height / 2,
  ]);
  const clamp = (v: number, size: number, max: number) =>
    Math.min(Math.max(v, MARGIN), max - MARGIN - size);
  return {
    x: clamp(cx - width / 2, width, LISTING_CANVAS.width),
    y: clamp(cy - height / 2, height, LISTING_CANVAS.height),
    width,
    height,
  };
}

function calloutHtml(c: Composition, callout: Callout): string {
  const { content } = callout;
  const at = place(c, callout);
  const inner =
    "png" in content
      ? `<img class="shot" src="${dataUrl(content.png)}" width="${Math.round(at.width)}" height="${Math.round(at.height!)}">`
      : fileCardHtml(content);
  return `<div class="callout" style="left:${Math.round(at.x)}px;top:${Math.round(at.y)}px;width:${Math.round(at.width)}px">${inner}</div>`;
}

export function compositionHtml(c: Composition): string {
  const { width: W, height: H } = LISTING_CANVAS;
  const windowHeight = Math.round((c.window.height * c.frame.width) / c.window.width);
  const steps = c.steps
    ? `<div class="steps">${c.steps.map((s) => `<span>${escapeHtml(s)}</span>`).join("<i>›</i>")}</div>`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  html, body { width: ${W}px; height: ${H}px; overflow: hidden; }
  body {
    position: relative;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", Inter, "Segoe UI", Lato, "Helvetica Neue", Arial, sans-serif;
    color: #f4f3ff;
    background:
      radial-gradient(900px 620px at 8% 0%, rgba(84, 74, 214, 0.42), transparent 70%),
      radial-gradient(700px 520px at 100% 100%, rgba(60, 52, 170, 0.28), transparent 70%),
      #0e0d16;
    -webkit-font-smoothing: antialiased;
  }
  code { font-family: "SF Mono", Menlo, "DejaVu Sans Mono", monospace; color: ${ACCENT}; font-weight: 600; letter-spacing: -0.02em; }
  .copy { position: absolute; }
  .split .copy { left: 72px; top: 0; bottom: 0; width: 420px; display: flex; flex-direction: column; justify-content: center; }
  .stacked .copy { left: 72px; top: 52px; right: 72px; }
  .brand { display: flex; align-items: center; gap: 14px; color: #c9c6ee; font-size: 19px; font-weight: 500; }
  .brand img { width: 44px; height: 44px; border-radius: 11px; }
  h1 { font-weight: 750; letter-spacing: -0.035em; line-height: 1.04; margin-top: 30px; }
  .split h1 { font-size: 58px; }
  .stacked h1 { font-size: 46px; margin-top: 18px; }
  p.sub { color: #b4b1d6; font-size: 21px; line-height: 1.45; margin-top: 22px; }
  .stacked p.sub { font-size: 19px; margin-top: 12px; max-width: 900px; }
  .steps { display: flex; align-items: center; gap: 12px; margin-top: 34px; font-size: 16px; color: #e6e4ff; }
  .steps span { padding: 7px 13px; border-radius: 999px; background: rgba(168, 162, 255, 0.12); border: 1px solid rgba(168, 162, 255, 0.28); }
  .steps i { font-style: normal; color: #7d79b3; }
  .window {
    position: absolute; border-radius: 14px; overflow: hidden;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 40px 90px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(0, 0, 0, 0.4);
    background: #1b1b1b;
  }
  .titlebar { height: 30px; display: flex; align-items: center; gap: 8px; padding-left: 14px; background: #232323; border-bottom: 1px solid rgba(255,255,255,0.06); }
  .titlebar b { width: 12px; height: 12px; border-radius: 50%; background: #4a4a4a; }
  .window img { display: block; }
  .callout { position: absolute; }
  .callout .shot, .callout .file {
    display: block; border-radius: 14px; overflow: hidden;
    box-shadow: 0 30px 70px rgba(0, 0, 0, 0.65), 0 0 0 2px ${ACCENT}, 0 0 0 8px rgba(168, 162, 255, 0.18);
  }
  .file { background: #17161f; }
  .file-bar { display: flex; align-items: center; gap: 10px; padding: 12px 18px; font: 500 14px "SF Mono", Menlo, "DejaVu Sans Mono", monospace; color: #b4b1d6; background: #201f2b; border-bottom: 1px solid rgba(255,255,255,0.06); }
  .file-icon { font: 700 11px sans-serif; padding: 2px 5px; border-radius: 4px; background: ${ACCENT}; color: #17161f; }
  .file-body { position: relative; padding: 16px 20px 18px; font: 14px/1.6 "SF Mono", Menlo, "DejaVu Sans Mono", monospace; color: #e9e8f5; white-space: pre; overflow: hidden; }
  .line.meta { color: #8f8bb8; }
  .token { background: rgba(168, 162, 255, 0.22); color: #d9d6ff; border-radius: 4px; padding: 0 3px; font-weight: 700; }
  .fade { position: absolute; left: 0; right: 0; bottom: 0; height: 70px; background: linear-gradient(transparent, #17161f); }
  .file-body::after { content: ""; position: absolute; top: 0; right: 0; bottom: 0; width: 60px; background: linear-gradient(90deg, transparent, #17161f); }
</style></head><body class="${c.layout}">
  <div class="window" style="left:${c.frame.x}px;top:${c.frame.y}px;width:${c.frame.width}px">
    <div class="titlebar" style="height:${TITLEBAR}px"><b></b><b></b><b></b></div>
    <img src="${dataUrl(c.window.png)}" width="${c.frame.width}" height="${windowHeight}">
  </div>
  <div class="copy">
    <div class="brand"><img src="${dataUrl(c.icon)}">${escapeHtml(c.eyebrow)}</div>
    <h1>${c.titleHtml}</h1>
    <p class="sub">${escapeHtml(c.subtitle)}</p>
    ${steps}
  </div>
  ${(c.callouts ?? []).map((callout) => calloutHtml(c, callout)).join("")}
</body></html>`;
}
