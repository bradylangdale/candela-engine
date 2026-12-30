import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  DevReloadController,
  ErrorOverlay,
  formatPythonError,
  type OverlayElement,
  parsePythonError,
} from "./reload";
import { buildWorkerSource, CANDELA_PYTHON_PRELUDE } from "./worker-source";

// Two script versions run in sequence headless (python3, same semantics
// as the Pyodide worker). V1 registers an animate handler + input
// handler; _clear_handlers() then V2 registers its own. After the
// reload only V2's handler may fire — no duplicates.
const V1 = `
fired = []
candela.animate(lambda dt: fired.append("v1"))
candela.input.on("ping", lambda p: fired.append("v1-input"))
`;
const V2 = `
fired2 = []
candela.animate(lambda dt: fired2.append("v2"))
candela.input.on("ping", lambda p: fired2.append("v2-input"))
`;
const SCENARIO = `
import json
report = {}
exec(V1)
candela._tick(1/60)
report["after_v1_tick"] = list(fired)
report["v1_input"] = candela.input.emit("ping")
candela._clear_handlers()
exec(V2)
candela._tick(1/60)
report["after_v2_tick"] = list(fired2)
report["v1_still_firing"] = list(fired)
report["v2_input"] = candela.input.emit("ping")
report["v1_input_after"] = list(fired)
print(json.dumps(report))
`;

describe("hot reload (#178)", () => {
  it("prelude exposes _clear_handlers and worker handles clear-handlers", () => {
    expect(CANDELA_PYTHON_PRELUDE).toContain("_clear_handlers");
    expect(buildWorkerSource()).toContain("clear-handlers");
  });

  it("reload unregisters old handlers: v2 only, no duplicates", () => {
    const out = execFileSync(
      "python3",
      [
        "-c",
        `V1=${JSON.stringify(V1)}\nV2=${JSON.stringify(V2)}\n` +
          CANDELA_PYTHON_PRELUDE +
          SCENARIO,
      ],
      { encoding: "utf8" },
    );
    const report = JSON.parse(out.trim());
    expect(report.after_v1_tick).toEqual(["v1"]);
    expect(report.v1_input).toBe(1);
    expect(report.after_v2_tick).toEqual(["v2"]);
    expect(report.v1_still_firing).toEqual(["v1", "v1-input"]); // v1 fired once (tick + input), not again after clear
    expect(report.v2_input).toBe(1); // exactly one input handler after reload
    expect(report.v1_input_after).toEqual(["v1", "v1-input"]);
  });

  it("parsePythonError extracts name, message, and last user frame line", () => {
    const tb =
      'Traceback (most recent call last):\n  File "<stdin>", line 2, in <module>\n    raise ValueError("boom")\nValueError: boom';
    expect(parsePythonError(tb)).toEqual({
      name: "ValueError",
      message: "boom",
      line: 2,
    });
    expect(parsePythonError("plain failure")).toEqual({
      message: "plain failure",
    });
    expect(formatPythonError(parsePythonError(tb))).toBe(
      "ValueError: boom (line 2)",
    );
  });

  it("DevReloadController: first load, unchanged skip, changed reload, prod once", () => {
    const gate = new DevReloadController();
    expect(gate.decide("v1", true)).toEqual({
      action: "load",
      reason: "first load",
    });
    expect(gate.decide("v1", true).action).toBe("skip");
    expect(gate.decide("v2", true).action).toBe("load");
    expect(gate.reloadCount).toBe(1);
    expect(gate.decide("v3", false).action).toBe("skip"); // production
    expect(gate.reloadCount).toBe(1);
  });

  it("ErrorOverlay shows formatted error, hides on success", () => {
    const el: OverlayElement = { textContent: "", hidden: true };
    const overlay = new ErrorOverlay(el);
    expect(overlay.visible).toBe(false);
    const shown = overlay.show("ValueError: boom");
    expect(shown).toBe("ValueError: boom");
    expect(el.textContent).toBe("ValueError: boom");
    expect(el.hidden).toBe(false);
    expect(overlay.visible).toBe(true);
    overlay.hide();
    expect(el.hidden).toBe(true);
    expect(overlay.visible).toBe(false);
  });
});
