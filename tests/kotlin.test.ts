import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasAstGrep } from "../src/core/astgrep.js";
import { cachePathFor, clearPersistTimer } from "../src/core/build.js";
import {
  kotlinEnumEntries,
  kotlinFacts,
  kotlinHeader,
  kotlinReceiverTypes,
} from "../src/core/kotlin.js";
import { ensureState, evictState, focus } from "../src/core/ops.js";
import { resetSessions } from "../src/core/session.js";

const roots: string[] = [];
const fixture = (sources: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "pi-fovea-kotlin-"));
  roots.push(root);
  for (const [file, text] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
};
afterEach(() => {
  resetSessions();
  for (const root of roots.splice(0)) {
    evictState(root);
    clearPersistTimer(root);
    rmSync(root, { recursive: true, force: true });
    rmSync(cachePathFor(root), { force: true });
  }
});

describe("kotlin source facts", () => {
  it("reads the package and imports, with aliases and star imports", () => {
    const header = kotlinHeader(
      [
        "package a.b.c",
        "",
        "import x.y.Thing",
        "import x.y.Other as Renamed",
        "import x.z.*",
        "",
        "class C",
      ].join("\n"),
    );
    expect(header.pkg).toBe("a.b.c");
    expect(header.imports).toEqual([
      { spec: "x.y.Thing", alias: undefined, line: 3 },
      { spec: "x.y.Other", alias: "Renamed", line: 4 },
      { spec: "x.z.*", alias: undefined, line: 5 },
    ]);
  });

  it("types receivers from declarations and drops names declared with two types", () => {
    const types = kotlinReceiverTypes(
      [
        "class S(private val pipeline: Pipeline, val store: Store) {",
        "  fun run(judge: Judge) { val local = Builder(); val x: A = a(); }",
        "  fun other() { val x: B = b() }",
        "}",
      ].join("\n"),
    );
    expect(types.get("pipeline")).toBe("Pipeline");
    expect(types.get("store")).toBe("Store");
    expect(types.get("judge")).toBe("Judge");
    expect(types.get("local")).toBe("Builder");
    expect(types.has("x")).toBe(false);
  });

  it("lists enum entries, skipping arguments, annotations and bodies", () => {
    const entries = kotlinEnumEntries(
      "f.kt",
      [
        "enum class Verdict { ACCEPT, REVISE, BLOCK }",
        "enum class Level(val n: Int) {",
        '  @Deprecated("old") LOW(1),',
        '  HIGH(2) { override fun toString() = "h, i" };',
        "  fun up() = HIGH",
        "}",
      ].join("\n"),
    );
    expect(entries.map((e) => e.name)).toEqual([
      "Verdict.ACCEPT",
      "Verdict.REVISE",
      "Verdict.BLOCK",
      "Level.LOW",
      "Level.HIGH",
    ]);
    expect(entries.find((e) => e.name === "Level.HIGH")?.line).toBe(4);
  });

  it("annotates simple and type-named receivers only", () => {
    const { imports, calls } = kotlinFacts(
      "s.kt",
      "package p\nimport q.R\nclass S(val pipeline: Pipeline) {}",
      [
        { file: "s.kt", line: 3, callee: "evaluate", receiver: "pipeline" },
        { file: "s.kt", line: 3, callee: "evaluate", receiver: "this.pipeline" },
        { file: "s.kt", line: 3, callee: "of", receiver: "Paths" },
        { file: "s.kt", line: 3, callee: "map", receiver: "a.b()" },
        { file: "s.kt", line: 3, callee: "judge", receiver: 'Judge(llm("a (b"))' },
        { file: "s.kt", line: 3, callee: "x", receiver: "Judge(a).other()" },
        { file: "s.kt", line: 3, callee: "bare" },
      ],
    );
    expect(imports.map((i) => [i.form, i.spec])).toEqual([
      ["kotlin-package", "p"],
      ["kotlin", "q.R"],
    ]);
    expect(calls.map((c) => c.receiverType)).toEqual([
      "Pipeline",
      "Pipeline",
      "Paths",
      undefined,
      "Judge",
      undefined,
      undefined,
    ]);
  });
});

const project = {
  "core/src/main/kotlin/a/review/Pipeline.kt": [
    "package a.review",
    "",
    "import a.domain.Verdict",
    "",
    "class Pipeline {",
    "    suspend fun evaluate(ctx: String): Verdict = Verdict.ACCEPT",
    "}",
  ].join("\n"),
  "core/src/main/kotlin/a/review/PlanService.kt": [
    "package a.review",
    "",
    "class PlanService(private val acceptance: Pipeline, private val names: List<String>) {",
    "    fun decide(ctx: String) {",
    "        acceptance.evaluate(ctx)",
    "        names.filter { it.isNotEmpty() }",
    "        helper()",
    "    }",
    "    private fun helper() = Unrelated().evaluate(1)",
    "}",
  ].join("\n"),
  "core/src/main/kotlin/a/other/Unrelated.kt": [
    "package a.other",
    "",
    "class Unrelated {",
    "    fun evaluate(n: Int) = n",
    "    fun filter() = 0",
    "}",
    "class Shadow {",
    "    fun evaluate(s: String) = s",
    "}",
  ].join("\n"),
  "core/src/main/kotlin/a/domain/Types.kt": [
    "package a.domain",
    "",
    "enum class Verdict { ACCEPT, REVISE, BLOCK }",
  ].join("\n"),
  "core/src/test/kotlin/a/review/PipelineTest.kt": [
    "package a.review",
    "",
    "import a.domain.Verdict",
    "",
    "class PipelineTest {",
    "    private val pipeline = Pipeline()",
    "",
    "    @Test",
    "    fun `should accept a clean report`() {",
    '        pipeline.evaluate("x")',
    "    }",
    "}",
  ].join("\n"),
};

describe.skipIf(!hasAstGrep())("kotlin graph resolution", () => {
  it("binds receiver-typed calls across same-package files and keeps backtick tests", async () => {
    const root = fixture(project);
    const g = (await ensureState(root)).graph;
    const idx = (name: string) => g.nodes.findIndex((n) => n.name === name);
    const callers = (name: string) =>
      g.edges
        .filter((e) => e.kind === "invokes" && e.b === idx(name))
        .map((e) => `${g.nodes[e.a]!.name}:${e.evidence?.strategy}`);

    expect(callers("Pipeline.evaluate").sort()).toEqual([
      "PipelineTest.`should accept a clean report`:receiver-type",
      "PlanService.decide:receiver-type",
    ]);
    // `Unrelated().evaluate(1)` has a complex receiver; `Shadow.evaluate` is
    // never called. Neither may be bound to the typed Pipeline call.
    expect(callers("Shadow.evaluate")).toEqual([]);
    // A receiver of a library type (`List`) never binds to a repo method.
    expect(callers("Unrelated.filter")).toEqual([]);
    expect(idx("Verdict.REVISE")).toBeGreaterThanOrEqual(0);
  });

  it("resolves imports by FQN into file edges", async () => {
    const root = fixture(project);
    const g = (await ensureState(root)).graph;
    const fileIdx = (file: string) =>
      g.nodes.findIndex((n) => n.kind === "file" && n.file === file);
    const imports = g.edges
      .filter((e) => e.kind === "imports" && e.evidence?.strategy === "kotlin-import")
      .map((e) => `${g.nodes[e.a]!.file} -> ${g.nodes[e.b]!.file}`);
    expect(imports).toContain(
      "core/src/main/kotlin/a/review/Pipeline.kt -> core/src/main/kotlin/a/domain/Types.kt",
    );
    expect(fileIdx("core/src/main/kotlin/a/domain/Types.kt")).toBeGreaterThanOrEqual(0);
    expect(g.importCoverage?.unsupportedLanguages).not.toContain("Kotlin");
  });

  it("ranks a multi-word question by where its words meet", async () => {
    const root = fixture(project);
    const out = await focus(root, "accept revise block verdict", 800);
    expect(out.text.split("\n")[1]).toContain("Types.kt");
  });
});
