import { WriteStream } from "node:tty";
import {
  backgroundAnsi,
  colorToRgb,
  foregroundAnsi,
  getTerminalColorMode,
  mixColors,
  parseColor,
  rgbColor,
  type Color,
  type TerminalColorMode,
} from "@earendil-works/pi-tui";
import { paletteSchema } from "../contracts/config.ts";
import { swatches, type Swatches } from "./swatches.ts";
import type { z } from "zod";

export type PaletteName = z.infer<typeof paletteSchema>;
export function readPalette(value: string, browse: string): PaletteName {
  const result = paletteSchema.safeParse(value);
  if (!result.success) throw new Error(`Unknown palette. Use ${browse} to choose a name.`);
  return result.data;
}
export type SemanticToken = "background" | "selection" | keyof typeof names;
export type Paint = ((token: string, text: string) => string) & { canvas?: string };
type ColorMode = TerminalColorMode | "plain";
type PaintOptions = {
  enabled?: boolean;
  noColor?: boolean;
  terminal?: string;
  mode?: ColorMode;
  inherit?: (token: SemanticToken, text: string) => string;
};

export function terminalColorMode(hostMode?: TerminalColorMode): ColorMode {
  const { TERM } = process.env;
  if (Object.hasOwn(process.env, "NO_COLOR") || TERM === "dumb") return "plain";
  const depth = process.stdout.getColorDepth?.() ?? WriteStream.prototype.getColorDepth();
  const advertised = hostMode ?? getTerminalColorMode();
  if (process.env.FORCE_COLOR === "0" || Object.hasOwn(process.env, "NODE_DISABLE_COLORS"))
    return "plain";
  if (advertised === "truecolor") return advertised;
  if (depth >= 24) return hostMode ?? "truecolor";
  if (depth >= 8 || TERM?.includes("256color")) return "256color";
  return "plain";
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function rainbowText(text: string, paint: Paint): string {
  const letters = Array.from(graphemes.segment(text), ({ segment }, i) =>
    paint(accents[(i + 6) % accents.length], segment),
  );
  return paint("background", letters.join(""));
}

const plain: Paint = (_token, text) => text;
const names = {
  accent: "blue",
  border: "muted",
  success: "green",
  warning: "yellow",
  error: "red",
  text: "text",
  muted: "muted",
  "accent.blue": "blue",
  "accent.cyan": "cyan",
  "accent.green": "green",
  "accent.yellow": "yellow",
  "accent.orange": "orange",
  "accent.red": "red",
  "accent.pink": "pink",
  "accent.purple": "purple",
} as const;

function contrastLuminance(color: Color): number {
  const { r, g, b } = colorToRgb(color);
  const linear = (channel: number) => {
    const value = Math.round(channel) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b) + 0.05;
}

// Pi emits separate SGR sequences for the foreground and background.
// Its syntax theme may be light on a light Piñata canvas. Native cards
// bring their own surfaces, so compare the colors actually used together.
const escapeCharacter = "\u001b";
const nativeColor = new RegExp(
  String.raw`${escapeCharacter}\[(?:[34]8;(?:2;\d{1,3};\d{1,3};\d{1,3}|5;\d{1,3})|49|0)m`,
  "g",
);
const nativePairs = new Map<string, string>();

function decodeColor(ansi: string): Color | undefined {
  const channels = ansi.slice(7, -1).split(";").map(Number);
  if (channels.some((n) => n > 255)) return;
  if (channels.length === 3) return rgbColor(channels[0], channels[1], channels[2]);
  // The terminal owner can redefine the first sixteen colors.
  if (channels[0] >= 16) return parseColor(channels[0]);
}

function readableForeground(ink: string, surface: string): string {
  const key = surface + ink;
  const cached = nativePairs.get(key);
  if (cached) return cached;
  const original = decodeColor(ink);
  const background = decodeColor(surface);
  if (!original || !background) return ink;
  const base = contrastLuminance(background);
  const readable = (color: Color) => {
    const value = contrastLuminance(color);
    return Math.max(base, value) / Math.min(base, value) >= 4.5;
  };
  let result = ink;
  if (!readable(original)) {
    const mode = ink.startsWith("\u001b[38;2;") ? "truecolor" : "256color";
    const tint = parseColor(base / 0.05 > 1.05 / base ? "#000000" : "#ffffff");
    for (let step = 1; step <= 10; step++) {
      result = foregroundAnsi(mixColors(original, tint, step / 10, "srgb"), mode);
      // Test the actual terminal color after rounding or quantization.
      const candidate = decodeColor(result);
      if (candidate && readable(candidate)) break;
    }
  }
  if (nativePairs.size >= 256) nativePairs.clear();
  nativePairs.set(key, result);
  return result;
}

export function nativeRows(rows: string[], paint: Paint): string[] {
  const { canvas } = paint;
  if (!canvas) return rows;
  return rows.map((row) => {
    if (!row.includes("\u001b[38;")) return row;
    let surface = canvas;
    return row.replace(nativeColor, (code) => {
      if (code.startsWith("\u001b[38;")) return readableForeground(code, surface);
      surface = code.startsWith("\u001b[48;") ? code : canvas;
      return code;
    });
  });
}

function namedPaint(swatches: Swatches, mode: TerminalColorMode): Paint {
  const color = (role: keyof Swatches) => parseColor(swatches[role][mode === "truecolor" ? 0 : 1]);
  const background = backgroundAnsi(color("background"), mode);
  const selection = backgroundAnsi(color("selection"), mode);
  const textColor = color("text");
  const foreground = foregroundAnsi(textColor, mode);
  const baseInk = contrastLuminance(color("background"));
  const selectionInk = contrastLuminance(color("selection"));
  const tint = parseColor(contrastLuminance(textColor) > baseInk ? "#ffffff" : "#000000");
  const selectedOverrides = new Set<string>();
  const styles = new Map<string, string>();
  for (const [token, role] of Object.entries(names)) {
    const original = color(role);
    let swatch = original;
    let ink = contrastLuminance(swatch);
    const readableOn = (surface: number) => Math.max(ink, surface) / Math.min(ink, surface) >= 4.5;
    // Retain each accent's hue even on low contrast palettes.
    // Indexed terminals use only the swatch's tested xterm values.
    if (mode === "truecolor") {
      for (
        let step = 1;
        step <= 10 && (!readableOn(baseInk) || !readableOn(selectionInk));
        step++
      ) {
        swatch = mixColors(original, tint, step / 10, "srgb");
        ink = contrastLuminance(swatch);
      }
    }
    const ansi = foregroundAnsi(swatch, mode);
    styles.set(token, readableOn(baseInk) ? ansi : foreground);
    if (readableOn(baseInk) && !readableOn(selectionInk)) selectedOverrides.add(ansi);
    styles.set("marker." + token, readableOn(baseInk) ? ansi : foreground);
  }
  const paint: Paint = (token, text) => {
    if (token === "background") {
      return `${background}${foreground}${text.replaceAll("\u001b[39m", foreground).replaceAll("\u001b[49m", background)}\u001b[39m\u001b[49m`;
    }
    if (token === "selection") {
      // A selected row already contains the foreground sequences of its cells.
      let row = text;
      for (const ansi of selectedOverrides) row = row.replaceAll(ansi, foreground);
      return `${selection}${row}\u001b[49m`;
    }
    const start = token.startsWith("#")
      ? foregroundAnsi(parseColor(token), mode)
      : (styles.get(token) ?? foreground);
    return `${start}${text}\u001b[39m`;
  };
  paint.canvas = background;
  return paint;
}

const named = new Map<string, Paint>();
export function createPaint(name: PaletteName, options: PaintOptions = {}): Paint {
  const mode = options.mode ?? "truecolor";
  if (
    options.enabled === false ||
    options.noColor ||
    options.terminal === "dumb" ||
    mode === "plain" ||
    name === "terminal-default"
  )
    return plain;
  let paint: Paint;
  if (name === "inherit") {
    const inherit = options.inherit;
    if (!inherit) return plain;
    paint = (token, text) => {
      if (token === "background") return text;
      if (token.startsWith("#"))
        return `${foregroundAnsi(parseColor(token), mode)}${text}\u001b[39m`;
      return inherit(token.replace(/^marker\./, "") as SemanticToken, text);
    };
  } else {
    const key = name + "/" + mode;
    let cached = named.get(key);
    if (!cached) {
      cached = namedPaint(swatches[name], mode);
      named.set(key, cached);
    }
    paint = cached;
  }
  const styled: Paint = (token, text) => {
    if (token === "focus") return `\u001b[1;7m${text}\u001b[27;22m`;
    if (token === "strong") return `\u001b[1m${text}\u001b[22m`;
    return paint(token, text);
  };
  styled.canvas = paint.canvas;
  return styled;
}

const accents: SemanticToken[] = [
  "accent.blue",
  "accent.cyan",
  "accent.green",
  "accent.yellow",
  "accent.orange",
  "accent.red",
  "accent.pink",
  "accent.purple",
];

export function modelAccent(name: string, models: readonly string[]): SemanticToken {
  const distinct = [...new Set(models)].sort();
  return accents[Math.max(0, distinct.indexOf(name)) % accents.length];
}

export function agentAccent(name: string): SemanticToken {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  return accents[hash % accents.length];
}
