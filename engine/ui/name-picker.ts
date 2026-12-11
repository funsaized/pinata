import { Input, SelectList, type Component } from "@earendil-works/pi-tui";
import type { Paint, PaletteName } from "./palette.ts";
import { paletteSchema } from "../contracts/config.ts";
import { asciiMode, fit, padded, productName } from "./text.ts";
import { activityIndicator, activityStepMs, paintActivity } from "./tree.ts";
import type { Config } from "../contracts/index.ts";

// Shared by Pi's command overlay and the standalone conversation viewer.
export function namePicker(options: {
  title: string;
  ascii?: boolean;
  names: readonly string[];
  current?: string;
  height(): number;
  preview?(name: string, width: number): string[];
  done(name?: string): void;
}): Component {
  const ascii = options.ascii ?? asciiMode();
  const search = new Input({ prompt: "Filter: " });
  search.focused = true;
  const plain = (text: string) => text;
  const showPreview = () => options.preview && options.height() >= 10;
  const visibleRows = () =>
    Math.max(1, Math.min(16, options.height() - 4 - (showPreview() ? 3 : 0)));
  let pageSize = 0;
  function choices(selected?: string) {
    pageSize = visibleRows();
    const query = search.getValue().trim().toLowerCase();
    const items = options.names
      .filter((name) => name.includes(query))
      .map((name) => ({
        value: name,
        label: name,
        description: name === options.current ? "current" : undefined,
      }));
    const list = new SelectList(
      items,
      pageSize,
      {
        selectedPrefix: plain,
        selectedText: ascii ? (text) => text.replace(/^→ /, "> ") : plain,
        description: plain,
        scrollInfo: plain,
        noMatch: () => "No matches",
      },
      { maxPrimaryColumnWidth: 60 },
    );
    list.setSelectedIndex(
      Math.max(
        0,
        items.findIndex((item) => item.value === selected),
      ),
    );
    list.onSelect = (item) => options.done(item.value);
    list.onCancel = () => options.done();
    return list;
  }
  let list = choices(options.current);
  return {
    capturesViewportInput: true,
    invalidate() {
      search.invalidate();
      list.invalidate();
    },
    render(width) {
      if (pageSize !== visibleRows()) list = choices(list.getSelectedItem()?.value);
      const selected = list.getSelectedItem();
      return [
        options.title,
        ...search.render(width),
        ...list.render(width),
        ...(selected && showPreview() ? (options.preview?.(selected.value, width) ?? []) : []),
        ascii ? "Up/Down | Enter choose | Esc back" : "↑↓ select · Enter choose · Esc back",
      ]
        .slice(0, options.height())
        .map((row) => fit(row, width));
    },
    handleInput(data) {
      const before = search.getValue();
      search.handleInput(data);
      if (before === search.getValue()) list.handleInput(data);
      else list = choices();
    },
    handleMouse(event) {
      if (event.y === 1) return search.handleMouse({ ...event, y: 0 });
      if (event.y >= 2 && event.y < 2 + pageSize)
        return list.handleMouse({ ...event, y: event.y - 2 });
      return undefined;
    },
  };
}

export function palettePicker(options: {
  current: PaletteName;
  height(): number;
  paint(name: PaletteName): Paint;
  motion(): Config["ui"]["motion"];
  requestRender(): void;
  ascii?: boolean;
  now?(): number;
  done(name?: PaletteName): void;
}): Component & { dispose(): void } {
  const ascii = options.ascii ?? asciiMode();
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  function dispose() {
    disposed = true;
    clearTimeout(timer);
  }
  const picker = namePicker({
    title: productName(ascii) + " palette",
    ascii,
    names: paletteSchema.options,
    current: options.current,
    height: options.height,
    done(name) {
      dispose();
      options.done(name ? paletteSchema.parse(name) : undefined);
    },
    preview(name, width) {
      const paint = options.paint(paletteSchema.parse(name));
      const motion = options.motion();
      const running = activityIndicator(
        motion,
        options.now?.() ?? performance.now(),
        "",
        0,
        5,
        ascii,
      );
      if (!disposed && motion === "full")
        timer = setTimeout(options.requestRender, activityStepMs).unref();
      const active =
        paintActivity(running, paint) +
        "  " +
        paint("accent.pink", "builder/1") +
        paint("accent.cyan", "   Running");
      const warning =
        paint("marker.warning", "  ?  ") +
        "  " +
        paint("accent.orange", "reviewer/1") +
        paint("warning", "  Waiting for answer");
      const finished =
        paint("marker.success", ascii ? "  +  " : "  ✓  ") +
        "  " +
        paint("accent.purple", "scout/1") +
        paint("success", "     Completed");
      return [
        paint("background", paint("selection", padded("> " + active, width))),
        paint("background", padded("  " + warning, width)),
        paint("background", padded("  " + finished, width)),
      ];
    },
  });
  return {
    ...picker,
    render(width) {
      clearTimeout(timer);
      return picker.render(width);
    },
    dispose,
  };
}
