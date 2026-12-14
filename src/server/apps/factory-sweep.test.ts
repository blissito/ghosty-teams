import { AsyncLocalStorage } from "node:async_hooks";
import { describe, it, expect, vi } from "vitest";

vi.mock("../../dbq.server", () => ({ dbq: async () => [] }));

import { addSweepTenantForTest, runLimited, sweep } from "./factory-schedules.server";

const deferred = () => {
  let resolve!: () => void;
  const p = new Promise<void>((r) => (resolve = r));
  return { p, resolve };
};

describe("runLimited", () => {
  it("nunca pasa del límite y un error no detiene a los demás", async () => {
    let live = 0;
    let peak = 0;
    const res = await runLimited([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (n) => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5));
      live--;
      if (n === 3) throw new Error("x");
    });
    expect(peak).toBe(4);
    expect(res.map((r) => r.ok)).toEqual([true, true, false, true, true, true, true, true, true]);
  });

  it("un item lento no bloquea a los otros carriles", async () => {
    const slow = deferred();
    const done: string[] = [];
    const run = runLimited(["lento", "a", "b", "c", "d"], 2, async (x) => {
      if (x === "lento") await slow.p;
      done.push(x);
    });
    await vi.waitFor(() => expect(done).toEqual(["a", "b", "c", "d"]));
    slow.resolve();
    await run;
    expect(done).toContain("lento");
  });

  it("en paralelo, AsyncLocalStorage (como withNamespace) no cruza tenants", async () => {
    const als = new AsyncLocalStorage<string>();
    const mismatches: string[] = [];
    await runLimited(["t1", "t2", "t3", "t4", "t5", "t6"], 4, (ns) =>
      als.run(ns, async () => {
        for (let i = 0; i < 3; i++) {
          await new Promise((r) => setTimeout(r, Math.random() * 5));
          if (als.getStore() !== ns) mismatches.push(ns);
        }
      }),
    );
    expect(mismatches).toEqual([]);
  });

  it("lista vacía no truena", async () => {
    expect(await runLimited([], 4, async () => {})).toEqual([]);
  });
});

describe("sweep", () => {
  it("salta el tick si el barrido anterior sigue; un tenant lento o caído no frena a los demás", async () => {
    const slow = deferred();
    const seen: string[] = [];
    const runTenant = async (ns: string) => {
      seen.push(ns);
      if (ns === "boom") throw new Error("tenant caído");
      if (ns === "lento") await slow.p;
    };
    for (const ns of ["lento", "boom", "a", "b", "c"]) addSweepTenantForTest(ns);

    const first = sweep(runTenant);
    // con «lento» colgado y «boom» caído, los demás se barren
    await vi.waitFor(() => expect(seen.sort()).toEqual(["a", "b", "boom", "c", "lento"]));
    // traslape: el tick siguiente no corre mientras el primero siga
    expect(await sweep(runTenant)).toBe(false);
    expect(seen).toHaveLength(5);

    slow.resolve();
    expect(await first).toBe(true);
    // ya libre, el siguiente tick sí corre
    expect(await sweep(async () => {})).toBe(true);
  });

  it("avisa si el barrido pasa de 25 s, con el tenant más lento", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const run = sweep(async (ns) => {
        if (ns === "lento") vi.setSystemTime(Date.now() + 26_000);
      });
      await run;
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0][0])).toMatch(/barrido lento: \d+ ms.*lento \(\d+ ms\)/);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});
