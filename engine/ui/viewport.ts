// A page can have a known height before it is painted. Materialize
// those rows only when they intersect the viewport.
export type TranscriptPage = string[] | { length: number; render(): string[] };
type Layout = (
  from: number,
  end: number,
  measuring: boolean,
  defer?: (pages: Generator<TranscriptPage>) => void,
) => { rows: string[]; skipped: number };

// Lay out a suffix of complete entries. Align blocks to the start of
// the transcript so appending an entry doesn't move earlier boundaries.
export class TranscriptRows {
  private readonly layout: Layout;
  private readonly blocks: TranscriptPage[] = [];
  // A block can contain several large results. Consume their pages
  // from newest to oldest before asking for the preceding entries.
  private readonly earlier: Generator<TranscriptPage>[] = [];
  private remaining: number;
  length = 0;

  constructor(entries: number, layout: Layout) {
    this.remaining = entries;
    this.layout = layout;
  }

  ensure(lines: number, purpose: "display" | "measure" = "display"): void {
    while ((this.remaining || this.earlier.length) && this.length < lines) {
      const pages = this.earlier.at(-1);
      if (pages) {
        const page = pages.next();
        if (page.done) {
          this.earlier.pop();
          continue;
        }
        this.blocks.push(page.value);
        this.length += page.value.length;
        continue;
      }
      const end = this.remaining;
      const from = end - 1 - ((end - 1) % 24);
      const defer =
        purpose === "display" && lines !== Infinity
          ? (pages: Generator<TranscriptPage>) => {
              this.earlier.push(pages);
            }
          : undefined;
      const { rows, skipped } = this.layout(from, end, purpose === "measure", defer);
      const length = rows.length + skipped;
      this.blocks.push(
        skipped ? { length, render: () => this.layout(from, end, false).rows } : rows,
      );
      this.length += length;
      this.remaining = from;
    }
  }

  slice(start: number, end: number): string[] {
    const visible: string[] = [];
    for (let index = this.blocks.length - 1; index >= 0 && end > 0; index--) {
      const block = this.blocks[index];
      if (start < block.length) {
        const rows = Array.isArray(block) ? block : block.render();
        this.blocks[index] = rows;
        const until = Math.min(block.length, end);
        for (let row = Math.max(0, start); row < until; row++) visible.push(rows[row]);
      }
      start -= block.length;
      end -= block.length;
    }
    return visible;
  }
}

// While following or paging up, positions are relative to the measured
// suffix. Reading an absolute position or moving a scroll anchor between
// layouts requires the exact height of the hidden prefix.
export class ConversationViewport {
  private top = 0;
  private bottom?: number;
  private measured?: { rows: TranscriptRows; count: number; before: number };

  private extend(required: number): void {
    const previous = this.measured;
    if (!previous || this.bottom === undefined) return;
    previous.rows.ensure(required, required === Infinity ? "measure" : "display");
    const added = previous.rows.length - previous.count;
    this.top += added;
    this.bottom += added;
    previous.count = previous.rows.length;
  }

  get scroll(): number {
    this.extend(Infinity);
    return this.top;
  }

  set scroll(position: number) {
    this.extend(Infinity);
    this.top = position;
  }

  get maxScroll(): number | undefined {
    this.extend(Infinity);
    return this.bottom;
  }

  move(lines: number): { moved: boolean; atBottom: boolean } {
    if (this.measured && lines < 0)
      this.extend(this.measured.count + this.measured.before - this.top - lines);
    const next = Math.min(this.bottom ?? Infinity, Math.max(0, this.top + lines));
    const moved = next !== this.top;
    this.top = next;
    return { moved, atBottom: this.bottom !== undefined && next >= this.bottom };
  }

  visible(blocks: (TranscriptRows | string[])[], available: number, follow: boolean): string[] {
    const rows = blocks.find((block) => block instanceof TranscriptRows);
    let before = 0;
    for (const block of blocks) {
      if (block === rows) break;
      before += block.length;
    }
    if (!follow && this.measured && this.measured.rows !== rows) this.extend(Infinity);
    if (rows) {
      if (follow) rows.ensure(available);
      else if (rows !== this.measured?.rows) rows.ensure(Infinity, "measure");
      else this.extend(Math.max(available, this.measured.count + before - this.top));
    }
    this.measured = rows && { rows, count: rows.length, before };
    const count = blocks.reduce((total, block) => total + block.length, 0);
    this.bottom = Math.max(0, count - available);
    this.top = follow ? this.bottom : Math.min(this.top, this.bottom);
    const visible: string[] = [];
    let skip = this.top;
    for (const block of blocks) {
      if (skip >= block.length) {
        skip -= block.length;
        continue;
      }
      visible.push(...block.slice(skip, skip + available - visible.length));
      if (visible.length === available) break;
      skip = 0;
    }
    return visible;
  }
}
