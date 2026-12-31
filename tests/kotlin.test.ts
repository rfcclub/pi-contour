import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { ContourEngine } from "../src/core/engine.js";
import { extractKotlinMetrics, tokenizeKotlin } from "../src/core/kotlin.js";
import { extractMetrics, MetricsCache } from "../src/core/metrics.js";
import { buildModel } from "../src/core/model.js";
import { renderReport } from "../src/core/render.js";
import { optionsFor, reviewModels } from "../src/core/review.js";
import { digest } from "../src/core/util.js";
import { snapshot } from "./helpers.js";

const tempRoots: string[] = [];
const kt = (text: string, file = "src/Sample.kt") => extractMetrics({ file, text, hash: digest(text) });

function initRepo(files: Record<string, string>): { root: string; baseSha: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-contour-kt-"));
  tempRoots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["add", "."]);
  git(["commit", "-qm", "base"]);
  return { root, baseSha: git(["rev-parse", "HEAD"]) };
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

afterEach(() => {
  while (tempRoots.length) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

describe("Kotlin tokenizer", () => {
  it("handles nested block comments, char literals, string templates, raw strings, and backticks", () => {
    const source = [
      "package demo.lex",
      "/* outer /* inner if (a) while (b) */ still comment catch */",
      "class Demo {",
      "  fun `should handle spaces and if`(flag: Boolean, name: String?): String {",
      "    val ch = '\\''",
      "    val esc = '\\n'",
      "    val uni = '\\u0041'",
      "    val tpl = \"hello $name: ${if (flag && name != null) \"yes\" else \"no\"}\"",
      "    val raw = \"\"\"",
      "      if (ignored) while (ignored) \"quote\"\"\"",
      "    val rawTpl = \"\"\"${name ?: \"fallback\"}\"\"\"",
      "    return \"$ch$esc$uni$tpl$raw$rawTpl\"",
      "  }",
      "}",
    ].join("\n");
    const lex = tokenizeKotlin(source);
    expect(lex.diagnostics).toEqual([]);
    const idents = lex.tokens.filter(t => t.kind === "ident").map(t => t.text);
    expect(idents).toContain("`should handle spaces and if`");
    expect(idents).not.toContain("ignored");
    const chars = lex.tokens.filter(t => t.kind === "char").map(t => t.text);
    expect(chars).toEqual(["'\\''", "'\\n'", "'\\u0041'"]);
    const templates = lex.tokens.filter(t => t.kind === "template").map(t => t.text);
    expect(templates).toContain("$name");
    expect(templates).toContain("${");
    const analysis = extractKotlinMetrics({ file: "Demo.kt", text: source, hash: digest(source) });
    // `if` + `&&` in normal string template, plus `?:` in raw string template = 3 decisions.
    expect(analysis.decisions).toBe(3);
    expect(analysis.callables[0]!.name).toBe("Demo.should handle spaces and if");
    expect(analysis.callables[0]!.cc).toBe(4);
  });

  it("reports diagnostics for malformed syntax so coverage becomes incomplete", () => {
    expect(tokenizeKotlin("/* outer /* inner */").diagnostics.some(d => d.includes("unclosed block comment"))).toBe(true);
    expect(tokenizeKotlin("fun a() = \"unterminated").diagnostics.some(d => d.includes("unclosed string"))).toBe(true);
    expect(tokenizeKotlin("fun a() = \"${1 + 2").diagnostics.some(d => d.includes("unclosed string template"))).toBe(true);
    expect(tokenizeKotlin("fun a() = 'ab'").diagnostics.some(d => d.includes("unclosed character literal"))).toBe(true);
    expect(tokenizeKotlin("fun `unclosed\n() = 1").diagnostics.some(d => d.includes("unclosed backtick"))).toBe(true);
    expect(tokenizeKotlin("fun a() { return 1").diagnostics.some(d => d.includes("unclosed delimiter"))).toBe(true);
  });
});

describe("Kotlin metrics and clones", () => {
  it("counts decisions across block bodies, expression bodies, when branches, and nested functions", () => {
    const source = [
      "package demo.calc",
      "fun classify(x: Int, y: Int?): String {",
      "  fun inner(v: Int) = if (v > 0) 1 else 0",
      "  val z = y ?: 0",
      "  return when (x) {",
      "    1 -> if (z > 0) \"one\" else \"neg\"",
      "    2 -> \"two\"",
      "    else -> \"${inner(x)}\"",
      "  }",
      "}",
    ].join("\n");
    const result = kt(source);
    expect(result.diagnostics).toEqual([]);
    // inner: if (1); classify: ?: (1) + 2 non-else when arrows (2) + if (1) = 4; file total = 5.
    expect(result.decisions).toBe(5);
    const byName = new Map(result.callables.map(c => [c.name, c]));
    expect(byName.get("inner")!.decisions).toBe(1);
    expect(byName.get("classify")!.decisions).toBe(4);
    expect(byName.get("classify")!.cc).toBe(5);
  });

  it("detects exact-token clones >= 30 tokens and >= 4 lines while preserving identifiers and literals", async () => {
    const body = [
      "{",
      "  var total = base + offset",
      "  if (total > 10 && limit > 0) {",
      "    total = total + step * 2",
      "  }",
      "  return total - 1",
      "}",
    ].join("\n");
    const sameWithComments = body.replace("var total", "/* note */ var total").replace("return", "// end\n  return");
    const renamed = body.replaceAll("total", "sum");
    const literalDiff = body.replace("10", "11");

    const cloned = await buildModel(snapshot({
      "a/A.kt": `package a\nfun first(base: Int, offset: Int, limit: Int, step: Int): Int ${body}`,
      "b/B.kt": `package b\nfun second(base: Int, offset: Int, limit: Int, step: Int): Int ${sameWithComments}`,
    }), new MetricsCache());
    expect(cloned.clones).toHaveLength(1);
    expect(cloned.clones[0]![0]!.callable.tokenCount).toBeGreaterThanOrEqual(30);
    expect(cloned.clones[0]![0]!.callable.cloneLines.length).toBeGreaterThanOrEqual(4);

    const notClonedRename = await buildModel(snapshot({
      "a/A.kt": `package a\nfun first(base: Int, offset: Int, limit: Int, step: Int): Int ${body}`,
      "b/B.kt": `package b\nfun second(base: Int, offset: Int, limit: Int, step: Int): Int ${renamed}`,
    }), new MetricsCache());
    expect(notClonedRename.clones).toHaveLength(0);

    const notClonedLiteral = await buildModel(snapshot({
      "a/A.kt": `package a\nfun first(base: Int, offset: Int, limit: Int, step: Int): Int ${body}`,
      "b/B.kt": `package b\nfun second(base: Int, offset: Int, limit: Int, step: Int): Int ${literalDiff}`,
    }), new MetricsCache());
    expect(notClonedLiteral.clones).toHaveLength(0);
  });

  it("ignores clones shorter than 30 tokens or 4 lines", async () => {
    const shortBody = "{ val x = a + 1\n val y = x + 2\n return y }";
    const model = await buildModel(snapshot({
      "a/A.kt": `package a\nfun f(a: Int) ${shortBody}`,
      "b/B.kt": `package b\nfun g(a: Int) ${shortBody}`,
    }), new MetricsCache());
    expect(model.clones).toHaveLength(0);
  });

  it("lists unresolved Kotlin imports as omissions without dropping file metrics", async () => {
    const model = await buildModel(snapshot({
      "src/App.kt": "package app\nimport java.util.UUID\nimport app.core.Helper\nfun id(x: Int) = if (x > 0) UUID.randomUUID().toString() else Helper().tag()\n",
      "src/core/Helper.kt": "package app.core\nclass Helper { fun tag() = \"ok\" }\n",
    }), new MetricsCache());
    expect(model.files.has("src/App.kt")).toBe(true);
    expect(model.omissions.some(o => o.file === "src/App.kt" && o.reason.includes("java.util.UUID"))).toBe(true);
    expect(model.kotlinImports).toHaveLength(1);
    expect(model.kotlinImports![0]!.pkg).toBe("app.core");
    expect(model.kotlinImports![0]!.to).toBe("src/core/Helper.kt");
  });
});

describe("Kotlin review witnesses, --base, coverage, and determinism", () => {
  const cloneBody = [
    "{",
    "  var total = base + offset",
    "  if (total > 10 && limit > 0) {",
    "    total = total + step * 2",
    "  }",
    "  return total - 1",
    "}",
  ].join("\n");

  const complexBase = [
    "package app.logic",
    "fun decide(a: Int, b: Int, c: Int, d: Int, e: Int): Int {",
    "  var out = 0",
    "  if (a > 0) out += 1",
    "  if (b > 0) out += 2",
    "  if (c > 0) out += 4",
    "  if (d > 0) out += 8",
    "  if (e > 0) out += 16",
    "  if (a > b) out += 1",
    "  if (b > c) out += 1",
    "  if (c > d) out += 1",
    "  if (d > e) out += 1",
    "  if (a > e) out += 1",
    "  return out",
    "}",
  ].join("\n");

  it("reports witnesses for added branching, duplication, and new cross-package imports; rename stays clean", async () => {
    const { root, baseSha } = initRepo({
      "src/app/logic/Decider.kt": complexBase,
      "src/app/logic/SamePkg.kt": "package app.logic\nfun helper() = 1\n",
      "src/app/net/Client.kt": "package app.net\nclass Client { fun ping() = \"pong\" }\n",
      "src/app/service/Worker.kt": `package app.service\nfun runOne(base: Int, offset: Int, limit: Int, step: Int): Int ${cloneBody}\nfun oldName(x: Int) = x + 1\n`,
    });

    writeFiles(root, {
      "src/app/logic/Decider.kt": complexBase.replace("return out", "if (a + b > 5 && c > 0) out += 32\n  return out"),
      "src/app/service/Worker.kt": [
        "package app.service",
        "import app.net.Client",
        "import kotlin.math.max",
        `fun runOne(base: Int, offset: Int, limit: Int, step: Int): Int ${cloneBody}`,
        `fun runTwo(base: Int, offset: Int, limit: Int, step: Int): Int ${cloneBody}`,
        "fun newName(x: Int) = x + 1",
        "fun useClient() = max(1, Client().ping().length)",
      ].join("\n"),
    });

    let firstJson = "";
    let secondJson = "";
    const out1 = { out: (t: string) => { firstJson += t; return true; }, error: () => true };
    const out2 = { out: (t: string) => { secondJson += t; return true; }, error: () => true };

    expect(await main(["review", "--working-tree", "--base", baseSha, "--json", "--root", root], out1)).toBe(0);
    expect(await main(["review", "--working-tree", "--base", baseSha, "--json", "--root", root], out2)).toBe(0);
    expect(firstJson).toBe(secondJson);

    const report = JSON.parse(firstJson);
    expect(report.baseline).toBe(baseSha);
    expect(report.findings.some((f: { category: string; title: string }) => f.category === "complexity" && f.title.includes("decide"))).toBe(true);
    expect(report.findings.some((f: { category: string }) => f.category === "duplication")).toBe(true);
    const coupling = report.findings.filter((f: { category: string }) => f.category === "coupling");
    expect(coupling).toHaveLength(1);
    expect(coupling[0].title).toContain("app.net");
    expect(coupling[0].evidence[0].line).toBe(2);
    expect(report.coverage.after.some((o: { reason: string }) => o.reason.includes("kotlin.math.max"))).toBe(true);
    // Pure rename of `oldName` -> `newName` creates no finding.
    expect(report.findings.some((f: { title: string }) => f.title.includes("newName") || f.title.includes("oldName"))).toBe(false);
  });

  it("reports nothing for a pure rename outside a clone and marks unreadable Kotlin files coverage incomplete", async () => {
    const renameRepo = initRepo({
      "src/app/Simple.kt": "package app\nfun greet(value: Int) = if (value > 0) \"hi\" else \"bye\"\n",
    });
    writeFiles(renameRepo.root, {
      "src/app/Simple.kt": "package app\nfun welcome(amount: Int) = if (amount > 0) \"hi\" else \"bye\"\n",
    });
    const renameReport = await new ContourEngine().review(renameRepo.root, "working-tree", {}, undefined, renameRepo.baseSha);
    expect(renameReport.totalFindings).toBe(0);

    const brokenRepo = initRepo({
      "src/app/Clean.kt": "package app\nfun ok() = 1\n",
    });
    writeFiles(brokenRepo.root, {
      "src/app/Broken.kt": "package app\n/* unclosed comment\nfun broken() = 1\n",
    });
    const brokenReport = await new ContourEngine().review(brokenRepo.root, "working-tree", {}, undefined, brokenRepo.baseSha);
    expect(brokenReport.totalFindings).toBe(0);
    expect(brokenReport.coverage.after.some(o => o.file === "src/app/Broken.kt")).toBe(true);
    expect(renderReport(brokenReport).text).toContain("Coverage incomplete");
  });

  it("does not re-report a cross-package import when importing another symbol from the same base package", async () => {
    const before = await buildModel(snapshot({
      "src/a/Caller.kt": "package a\nimport b.One\nfun f() = One().v()\n",
      "src/b/One.kt": "package b\nclass One { fun v() = 1 }\n",
      "src/b/Two.kt": "package b\nclass Two { fun v() = 2 }\n",
    }), new MetricsCache());
    const after = await buildModel(snapshot({
      "src/a/Caller.kt": "package a\nimport b.One\nimport b.Two\nfun f() = One().v() + Two().v()\n",
      "src/b/One.kt": "package b\nclass One { fun v() = 1 }\n",
      "src/b/Two.kt": "package b\nclass Two { fun v() = 2 }\n",
    }), new MetricsCache());
    const report = await reviewModels(
      { root: "/tmp/x", target: "working-tree", before: before.snapshot, after: after.snapshot, changed: ["src/a/Caller.kt"] },
      before,
      after,
      optionsFor(),
    );
    expect(report.findings.filter(f => f.category === "coupling")).toHaveLength(0);
  });

  it("keeps complexity and duplication findings when baseline has unresolved external Kotlin imports", async () => {
    const before = await buildModel(snapshot({
      "src/App.kt": "package app\nimport java.time.Instant\nfun nowLabel(): String = Instant.now().toString()\n",
    }), new MetricsCache());
    const after = await buildModel(snapshot({
      "src/App.kt": [
        "package app",
        "import java.time.Instant",
        "fun nowLabel(): String = Instant.now().toString()",
        "fun branchy(a: Int, b: Int, c: Int, d: Int, e: Int, f: Int): Int {",
        "  var out = 0",
        "  if (a > 0) out += 1",
        "  if (b > 0) out += 2",
        "  if (c > 0) out += 4",
        "  if (d > 0) out += 8",
        "  if (e > 0) out += 16",
        "  if (f > 0) out += 32",
        "  if (a > b) out += 1",
        "  if (b > c) out += 1",
        "  if (c > d) out += 1",
        "  if (d > e) out += 1",
        "  if (e > f) out += 1",
        "  return out",
        "}",
        `fun copyOne(base: Int, offset: Int, limit: Int, step: Int): Int ${cloneBody}`,
        `fun copyTwo(base: Int, offset: Int, limit: Int, step: Int): Int ${cloneBody}`,
      ].join("\n"),
    }), new MetricsCache());

    const report = await reviewModels(
      { root: "/tmp/x", target: "working-tree", before: before.snapshot, after: after.snapshot, changed: ["src/App.kt"] },
      before,
      after,
      optionsFor(),
    );
    expect(report.coverage.before.some(o => o.reason.includes("java.time.Instant"))).toBe(true);
    expect(report.findings.some(f => f.category === "complexity" && f.title.includes("branchy"))).toBe(true);
    expect(report.findings.some(f => f.category === "duplication")).toBe(true);
  });

  it("does not attribute a modified or annotated function to a preceding bodyless class", async () => {
    const body11 = [
      "private fun g(a: Int, b: Int, c: Int, d: Int, e: Int, f: Int): Int {",
      "  var out = 0",
      "  if (a > 0) out += 1",
      "  if (b > 0) out += 2",
      "  if (c > 0) out += 4",
      "  if (d > 0) out += 8",
      "  if (e > 0) out += 16",
      "  if (f > 0) out += 32",
      "  if (a > b) out += 1",
      "  if (b > c) out += 1",
      "  if (c > d) out += 1",
      "  if (d > e) out += 1",
      "  if (e > f) out += 1",
      "  return out",
      "}",
    ].join("\n");
    const before = await buildModel(snapshot({
      "src/Sample.kt": `package app\nclass A\n${body11}\n`,
    }), new MetricsCache());
    const after = await buildModel(snapshot({
      "src/Sample.kt": `package app\nclass A\nclass B\n${body11}\n@Deprecated("x")\nfun annotated() { }\nclass Outer {\n  class Marker\n}\nfun afterOuter() { }\n`,
    }), new MetricsCache());

    const gBefore = before.files.get("src/Sample.kt")!.callables.find(c => c.name.endsWith("g"));
    const gAfter = after.files.get("src/Sample.kt")!.callables.find(c => c.name.endsWith("g"));
    expect(gBefore?.name).toBe("g");
    expect(gAfter?.name).toBe("g");
    expect(after.files.get("src/Sample.kt")!.callables.find(c => c.name.endsWith("annotated"))?.name).toBe("annotated");
    expect(after.files.get("src/Sample.kt")!.callables.find(c => c.name.endsWith("afterOuter"))?.name).toBe("afterOuter");

    const report = await reviewModels(
      { root: "/tmp/x", target: "working-tree", before: before.snapshot, after: after.snapshot, changed: ["src/Sample.kt"] },
      before,
      after,
      optionsFor(),
    );
    expect(report.findings.some(f => f.title.includes("B.g"))).toBe(false);
  });

  it("keeps newline-leading else / else if branches inside expression bodies", () => {
    const src = [
      "package app",
      "fun classify(x: Int): String = if (x > 10) \"high\"",
      "  else if (x > 0) \"low\"",
      "  else if (x == 0) \"zero\"",
      "  else \"neg\"",
    ].join("\n");
    const analysis = extractKotlinMetrics({ file: "src/Expr.kt", text: src, hash: digest(src) });
    const fn = analysis.callables.find(c => c.name === "classify");
    expect(fn?.decisions).toBe(3);
  });
});
