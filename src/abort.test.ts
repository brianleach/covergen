import { chmodSync, existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { plant, rollback, signalExitCode, snapshot, stoppable, stoppableGenerators, Stopped, watched, watchForAbort, type SignalSource } from "./abort.js";
import type { RunResult, Runner } from "./types.js";

/** A stand-in for `process`, so no test ever installs a real signal handler. */
function fakeSource(): SignalSource & { raise: (signal: NodeJS.Signals) => void; installed: () => number } {
  const handlers = new Set<(signal: NodeJS.Signals) => void>();
  return {
    on: (_signal, handler) => handlers.add(handler),
    off: (_signal, handler) => handlers.delete(handler),
    // Raised once per test: a second signal re-raises on the real process by
    // design, which would take the test runner with it.
    raise: (signal) => {
      for (const handler of [...handlers]) handler(signal);
    },
    installed: () => handlers.size,
  };
}

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "covergen-abort-"));
}

describe("rollback", () => {
  it("puts changed files back and deletes the ones that did not exist", async () => {
    const dir = await scratch();
    const existing = join(dir, "foo.rb");
    const created = join(dir, "foo_spec.rb");
    await writeFile(existing, "class Foo\nend\n", "utf8");
    await writeFile(created, "generated\n", "utf8");

    await writeFile(existing, "class Foo # mutant\nend\n", "utf8");
    rollback([
      { path: existing, original: "class Foo\nend\n" },
      { path: created, original: undefined },
    ]);

    expect(await readFile(existing, "utf8")).toBe("class Foo\nend\n");
    expect(existsSync(created)).toBe(false);
  });

  it("puts back the exact bytes of a file that is not UTF-8", async () => {
    const path = join(await scratch(), "foo.rb");
    const original = Buffer.from("# caf\xe9\n", "latin1");
    await writeFile(path, "mutant\n", "utf8");
    rollback([{ path, original }]);
    expect((await readFile(path)).equals(original)).toBe(true);
  });

  it("leaves a file alone when it no longer holds what the run planted", async () => {
    const path = join(await scratch(), "foo.rb");
    const file = { path, original: Buffer.from("before\n"), planted: Buffer.from("bug\n") };
    await writeFile(path, "someone's edit\n", "utf8");
    rollback([file]);
    expect(await readFile(path, "utf8")).toBe("someone's edit\n");
    await writeFile(path, "bug\n", "utf8");
    rollback([file]);
    expect(await readFile(path, "utf8")).toBe("before\n");
  });

  it("does not throw on a file that is already gone", () => {
    expect(() => rollback([{ path: join(tmpdir(), "covergen-not-here.rb"), original: undefined }])).not.toThrow();
  });
});

describe("watchForAbort", () => {
  it("restores the guarded files on the first signal and reports it", async () => {
    const dir = await scratch();
    const source = join(dir, "foo.rb");
    const spec = join(dir, "foo_spec.rb");
    await writeFile(source, "original source\n", "utf8");
    const host = fakeSource();
    const watch = watchForAbort(host);

    expect(watch.aborted()).toBe(false);
    watch.guard([
      { path: source, original: "original source\n" },
      { path: spec, original: undefined },
    ]);
    // The gate is mid-candidate: a mutant in the source, a candidate in the spec.
    await writeFile(source, "mutated source\n", "utf8");
    await writeFile(spec, "candidate under test\n", "utf8");

    host.raise("SIGTERM");

    expect(watch.aborted()).toBe(true);
    expect(watch.signal()).toBe("SIGTERM");
    expect(await readFile(source, "utf8")).toBe("original source\n");
    expect(existsSync(spec)).toBe(false);
    watch.release();
    expect(host.installed()).toBe(0);
  });

  it("listens for an interrupt, a termination, a closed terminal and a quit", () => {
    const heard: NodeJS.Signals[] = [];
    watchForAbort({ on: (signal) => heard.push(signal), off: () => undefined });
    expect(heard).toEqual(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]);
  });

  it("rolls nothing back when nothing is in flight", async () => {
    const dir = await scratch();
    const kept = join(dir, "accepted_spec.rb");
    await writeFile(kept, "accepted test\n", "utf8");
    const host = fakeSource();
    const watch = watchForAbort(host);
    watch.guard([]);

    host.raise("SIGINT");

    expect(watch.signal()).toBe("SIGINT");
    expect(await readFile(kept, "utf8")).toBe("accepted test\n");
    watch.release();
  });
});

  it("removes the handlers and re-raises on a second signal", () => {
    const host = fakeSource();
    const watch = watchForAbort(host);
    const kills: Array<[number, string | number | undefined]> = [];
    const realKill = process.kill;
    process.kill = ((pid: number, signal?: string | number) => {
      kills.push([pid, signal]);
      return true;
    }) as typeof process.kill;
    try {
      host.raise("SIGINT");
      host.raise("SIGTERM");
    } finally {
      process.kill = realKill;
    }

    expect(kills).toEqual([[process.pid, "SIGTERM"]]);
    expect(host.installed()).toBe(0);
    expect(watch.signal()).toBe("SIGINT");
  });

  it("hands a second signal to whoever holds the process, until they let go", () => {
    const host = fakeSource();
    const watch = watchForAbort(host);
    const seen: string[] = [];
    const realKill = process.kill;
    process.kill = (() => seen.push("killed")) as unknown as typeof process.kill;
    try {
      const lift = watch.hold(() => seen.push("again"));
      host.raise("SIGINT");
      expect(seen).toEqual([]);
      host.raise("SIGINT");
      expect(seen).toEqual(["again"]);
      lift();
      host.raise("SIGINT");
    } finally {
      process.kill = realKill;
    }
    expect(seen).toEqual(["again", "killed"]);
  });

describe("putting back a spec a person edited while a test was in it", () => {
  const WAS = "one();\ntwo();\n";
  const TEST = 'it("new", () => {\n  expect(1).toBe(1);\n});\n';
  const TRIED = `${WAS}\n${TEST}`;
  /** What the file holds once the test is taken out of `saved`. */
  async function after(saved: string | undefined, by: "undo" | "signal" = "undo", was: string | null = WAS, tried = TRIED): Promise<string | undefined> {
    const path = join(await mkdtemp(join(tmpdir(), "covergen-splice-")), "a.test.ts");
    if (was !== null) await writeFile(path, was);
    const signals = fakeSource();
    const watch = watchForAbort(signals);
    const planted = plant(watch, { ...snapshot(path), spliced: tried }, tried);
    if (saved === undefined) await rm(path);
    else await writeFile(path, saved);
    if (by === "signal") signals.raise("SIGTERM");
    planted.undo();
    watch.release();
    return existsSync(path) ? readFile(path, "utf8") : undefined;
  }

  it("takes out only the test, by an undo and by a signal", async () => {
    for (const by of ["undo", "signal"] as const) {
      expect(await after(TRIED, by)).toBe(WAS);
      expect(await after(`// note\n${TRIED}// end\n`, by)).toBe(`// note\n${WAS}// end\n`);
      // An editor that still had the file without the test in it saved over it.
      expect(await after(`${WAS}// end\n`, by)).toBe(`${WAS}// end\n`);
    }
  });

  it("keeps an edit when the test went in before the end of a block, and bytes that are not UTF-8", async () => {
    const was = "describe Foo do\n  it 'a' do\n  end\nend\n";
    const tried = "describe Foo do\n  it 'a' do\n  end\n\n  it 'b' do\n  end\nend\n";
    expect(await after(`# note\n${tried}`, "undo", was, tried)).toBe(`# note\n${was}`);
    const path = join(await mkdtemp(join(tmpdir(), "covergen-splice-")), "a.rb");
    const bytes = Buffer.from("# caf\xe9\n", "latin1");
    await writeFile(path, bytes);
    const planted = plant(watchForAbort(fakeSource()), { ...snapshot(path), spliced: "# caf\n\nit 'b'\n" }, "# caf\n\nit 'b'\n");
    await writeFile(path, Buffer.concat([bytes, Buffer.from("# more\n")]));
    planted.undo();
    expect(await readFile(path)).toEqual(Buffer.concat([bytes, Buffer.from("# more\n")]));
  });

  it("puts the file back as it was when the test itself changed, or the file is gone", async () => {
    expect(await after(TRIED.replace("toBe(1)", "toMatchInlineSnapshot(`1`)"))).toBe(WAS);
    expect(await after(undefined)).toBe(WAS);
  });

  it("removes a file that was not there, unless a person wrote in it", async () => {
    expect(await after(TEST, "undo", null, TEST)).toBeUndefined();
    expect(await after(`${TEST}// note\n`, "undo", null, TEST)).toBe("// note\n");
    expect(await after("// mine\n", "undo", null, TEST)).toBe("// mine\n");
  });
});

describe("plant", () => {
  async function planted() {
    const path = join(await scratch(), "foo.rb");
    const original = Buffer.from("# caf\xe9\r\n", "latin1");
    await writeFile(path, original);
    chmodSync(path, 0o640);
    const host = fakeSource();
    return { path, original, host, watch: watchForAbort(host) };
  }
  const mode = (path: string): number => statSync(path).mode & 0o777;

  it("changes the file, and puts the exact bytes and mode back", async () => {
    const { path, original, watch } = await planted();
    const bug = plant(watch, snapshot(path), "bug\n");
    expect(await readFile(path, "utf8")).toBe("bug\n");
    bug.undo();
    expect(await readFile(path)).toEqual(original);
    expect(mode(path)).toBe(0o640);
  });

  it("gives a file that was taken away its bytes and mode back", async () => {
    const { path, original, watch } = await planted();
    const cut = plant(watch, snapshot(path), undefined);
    expect(existsSync(path)).toBe(false);
    cut.undo();
    expect(await readFile(path)).toEqual(original);
    expect(mode(path)).toBe(0o640);
  });

  it("writes nothing once a signal has arrived", async () => {
    const { path, original, host, watch } = await planted();
    host.raise("SIGTERM");
    expect(() => plant(watch, snapshot(path), "bug\n")).toThrow(new Stopped("SIGTERM"));
    expect(await readFile(path)).toEqual(original);
  });

  it("puts back a file changed twice as it first was, newest change first", async () => {
    const { path, original, host, watch } = await planted();
    // A test inside its source file: the candidate goes in, then a bug on top of it.
    const candidate = plant(watch, snapshot(path), "candidate\n");
    const bug = plant(watch, snapshot(path), "bug\n");
    host.raise("SIGINT");
    expect(await readFile(path)).toEqual(original);
    bug.undo();
    candidate.undo();
    expect(await readFile(path)).toEqual(original);
  });

  it("does not write over an edit made after the signal put the file back", async () => {
    const { path, host, watch } = await planted();
    const bug = plant(watch, snapshot(path), "bug\n");
    host.raise("SIGINT");
    await writeFile(path, "someone's edit\n");
    bug.undo();
    expect(await readFile(path, "utf8")).toBe("someone's edit\n");
  });

  it("does not go on guarding a file it could not write", async () => {
    const { path, host, watch } = await planted();
    const spec = join(path, "..", "specs", "foo_spec.rb");
    expect(() => plant(watch, snapshot(spec), "candidate\n")).toThrow(/ENOENT/);
    await mkdir(join(path, "..", "specs"));
    await writeFile(spec, "someone's file\n");
    host.raise("SIGINT");
    expect(await readFile(spec, "utf8")).toBe("someone's file\n");
  });

  it("stops guarding a file once its change is undone or kept", async () => {
    const { path, host, watch } = await planted();
    plant(watch, snapshot(path), "bug\n").undo();
    plant(watch, snapshot(path), "kept\n").keep();
    host.raise("SIGINT");
    expect(await readFile(path, "utf8")).toBe("kept\n");
  });
});

describe("stoppable", () => {
  const ok: RunResult = { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
  function runnerOn(run: () => Promise<RunResult>) {
    const host = fakeSource();
    const inner = { name: "vitest", preflight: async () => undefined, run, specPathFor: (_r: unknown, s: string) => s } as unknown as Runner;
    const runner = stoppable(inner, watchForAbort(host));
    return { host, go: () => runner.run({} as never, {} as never), preflight: () => runner.preflight({} as never) };
  }

  it("starts nothing after a signal", async () => {
    let runs = 0;
    const r = runnerOn(async () => ((runs += 1), ok));
    expect(await r.go()).toBe(ok);
    r.host.raise("SIGINT");
    await expect(r.go()).rejects.toThrow(Stopped);
    await expect(r.preflight()).rejects.toThrow(Stopped);
    expect(runs).toBe(1);
  });

  it("gives no result, and no other error, of a run a signal landed in", async () => {
    const passed = runnerOn(async () => (passed.host.raise("SIGINT"), ok));
    await expect(passed.go()).rejects.toThrow(Stopped);
    const broke = runnerOn(async () => {
      broke.host.raise("SIGINT");
      throw new Error("the spec is gone");
    });
    await expect(broke.go()).rejects.toThrow(Stopped);
  });
});

describe("stoppableGenerators", () => {
  it("makes no model call after a signal, and keeps one generator used for both jobs one", async () => {
    const calls: string[] = [];
    const generator = { generate: async () => void calls.push("generate"), continueChat: async () => (calls.push("chat"), "reply"), usage: () => 7 } as never;
    const host = fakeSource();
    const gens = stoppableGenerators<{ generate(): Promise<void>; continueChat(): Promise<string>; usage(): number } & never, never>({ generator, repairer: generator } as never, watchForAbort(host)) as unknown as {
      generator: { generate(): Promise<void>; usage(): number };
      repairer: { continueChat(): Promise<string> };
    };
    expect(gens.generator).toBe(gens.repairer);
    expect(gens.generator.usage()).toBe(7);
    await gens.generator.generate();
    await gens.repairer.continueChat();
    host.raise("SIGINT");
    await expect(gens.generator.generate()).rejects.toThrow(Stopped);
    await expect(gens.repairer.continueChat()).rejects.toThrow(Stopped);
    expect(calls).toEqual(["generate", "chat"]);
  });
});

describe("watched", () => {
  it("leaves the caller's watch on, since the command goes on after this step", async () => {
    const host = fakeSource();
    const given = watchForAbort(host);
    expect(await watched(given, async (watch) => watch)).toBe(given);
    expect(host.installed()).toBe(1);
  });

  it("takes its own watch off, after a failure too", async () => {
    const before = process.listenerCount("SIGINT");
    await expect(
      watched(undefined, async () => {
        expect(process.listenerCount("SIGINT")).toBe(before + 1);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("signalExitCode", () => {
  it("is 128 and the signal's number", () => {
    expect((["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const).map(signalExitCode)).toEqual([130, 143, 129, 131]);
  });
});
