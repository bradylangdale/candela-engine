// M4-3 (#178): dev hot reload + error overlay for the Python bridge.
// Pure, DOM-light helpers: error parsing, the dev-only reload gate, and
// the overlay controller a page wires to a DOM element.

/** A Python failure parsed for display: exception name, message, source line. */
export interface PythonBridgeError {
  /** Exception class name, e.g. "ValueError", when present. */
  name?: string;
  /** Message text after "Name: ". */
  message: string;
  /** 1-based source line from the last `File ..., line N` frame. */
  line?: number;
}

/**
 * Parse a Pyodide / CPython traceback (or a bare error string) into
 * name + message + line. Pyodide's `runPythonAsync` rejection carries
 * the full traceback text; the last `File "...", line N` frame is the
 * user-code frame and the final `Name: message` line is the exception.
 */
export function parsePythonError(text: string): PythonBridgeError {
  const lines = text.split(/\r?\n/);
  let line: number | undefined;
  for (const raw of lines) {
    const m = raw.match(/File ".*?", line (\d+)/);
    if (m) line = Number(m[1]);
  }
  const tail = [...lines].reverse().find((l) => l.trim().length > 0) ?? "";
  const exc = tail.match(/^([A-Za-z_][\w.]*)\s*:\s*(.*)$/);
  const result: PythonBridgeError = { message: tail.trim() || text.trim() };
  if (line !== undefined) result.line = line;
  if (
    exc &&
    !tail.startsWith("File ") &&
    exc[1] !== undefined &&
    exc[2] !== undefined
  ) {
    result.name = exc[1];
    result.message = exc[2].trim();
  }
  return result;
}

/** One-line display form: "ValueError: boom (line 3)" or "boom". */
export function formatPythonError(error: PythonBridgeError): string {
  const head = error.name ? `${error.name}: ${error.message}` : error.message;
  return error.line ? `${head} (line ${error.line})` : head;
}

/**
 * Dev-only reload gate. In dev, a changed source reloads (handlers
 * cleared first by the client); an unchanged source is a no-op so a
 * file watcher firing twice does not double-register handlers. In
 * production reloads never re-run — the bundled script loads once.
 */
export class DevReloadController {
  private currentHash: string | null = null;
  /** Reloads actually performed (first load counts as a load, not a reload). */
  reloadCount = 0;
  /** Loads performed (first load + each reload). */
  loadCount = 0;

  /** Decide whether `source` should (re)load under `dev`. */
  decide(
    source: string,
    dev: boolean,
  ): { action: "load" | "skip"; reason: string } {
    if (this.currentHash === null) {
      this.currentHash = source;
      this.loadCount += 1;
      return { action: "load", reason: "first load" };
    }
    if (!dev) {
      return {
        action: "skip",
        reason: "production: bundled script loads once",
      };
    }
    if (source === this.currentHash) {
      return { action: "skip", reason: "unchanged source" };
    }
    this.currentHash = source;
    this.loadCount += 1;
    this.reloadCount += 1;
    return { action: "load", reason: "changed source (dev reload)" };
  }

  /** Has anything loaded yet? */
  get hasLoaded(): boolean {
    return this.currentHash !== null;
  }
}

/** Minimal element shape the overlay needs (a real HTMLElement fits). */
export interface OverlayElement {
  textContent: string;
  hidden: boolean;
}

/**
 * Error overlay: shows the latest Python error above the canvas and
 * hides on the next successful load/run/tick. The render loop is
 * never touched — the overlay is pure presentation, so a bad script
 * leaves rendering running.
 */
export class ErrorOverlay {
  private readonly el: OverlayElement;
  visible = false;

  constructor(el: OverlayElement) {
    this.el = el;
    this.el.hidden = true;
  }

  /** Show `error` (parsed) or a raw string; returns the display line. */
  show(error: PythonBridgeError | string): string {
    const parsed = typeof error === "string" ? parsePythonError(error) : error;
    const display = formatPythonError(parsed);
    this.el.textContent = display;
    this.el.hidden = false;
    this.visible = true;
    return display;
  }

  /** Hide the overlay (successful load/run/tick). */
  hide(): void {
    this.el.hidden = true;
    this.visible = false;
  }
}
