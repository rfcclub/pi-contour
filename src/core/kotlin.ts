import { digest } from "./util.js";
import type { Callable, FileAnalysis, KotlinImport, SourceFile } from "./types.js";

export const isKotlinFile = (file: string): boolean => /\.kts?$/i.test(file);

interface KotlinToken {
  kind: "ident" | "number" | "string" | "char" | "punct" | "template";
  text: string;
  start: number;
  end: number;
  line: number;
  endLine: number;
}

export interface KotlinLexResult {
  tokens: KotlinToken[];
  diagnostics: string[];
}

const MULTI_PUNCT = ["===", "!==", "..<", "==", "!=", "<=", ">=", "&&", "||", "?.", "?:", "->", "::", "..", "!!", "+=", "-=", "*=", "/=", "%="];
const SINGLE_PUNCT = new Set(["(", ")", "{", "}", "[", "]", ",", ".", ";", ":", "=", "+", "-", "*", "/", "%", "<", ">", "!", "?", "&", "|", "@", "#", "~", "^"]);
const DECISION_KEYWORDS = new Set(["if", "for", "while", "do", "catch"]);
const TOP_DECL_KEYWORDS = new Set(["class", "interface", "object", "fun", "typealias", "val", "var"]);
const MODIFIER_KEYWORDS = new Set([
  "public", "private", "protected", "internal", "open", "final", "abstract", "override",
  "inline", "noinline", "crossinline", "infix", "operator", "suspend", "tailrec", "external",
  "data", "sealed", "enum", "inner", "value", "annotation", "expect", "actual", "const", "lateinit",
]);

const isIdentStart = (ch: string): boolean => /[A-Za-z_]/.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";

/**
 * Lexes Kotlin source into tokens while preserving identifier names, literal
 * values, and template expression tokens. Comments and whitespace are skipped.
 * Handles nested block comments, char literals, normal and raw triple-quoted
 * string templates (`$name` and `${...}`), and backtick identifiers.
 */
export function tokenizeKotlin(text: string): KotlinLexResult {
  const tokens: KotlinToken[] = [];
  const diagnostics: string[] = [];
  let i = 0;
  let line = 1;
  const len = text.length;

  const advance = (): string => {
    const ch = text[i++]!;
    if (ch === "\n") line++;
    return ch;
  };

  const push = (kind: KotlinToken["kind"], start: number, startLine: number, value: string): void => {
    tokens.push({ kind, text: value, start, end: i, line: startLine, endLine: line });
  };

  const readTemplateExpr = (): void => {
    const start = i;
    const startLine = line;
    // Caller already consumed `${`. Track braces so nested blocks/strings work.
    let depth = 1;
    push("template", start - 2, startLine, "${");
    while (i < len && depth > 0) {
      const ch = text[i]!;
      if (ch === "}") {
        const s = i, sl = line;
        advance();
        depth--;
        if (depth === 0) {
          push("template", s, sl, "}");
          return;
        }
        push("punct", s, sl, "}");
        continue;
      }
      if (ch === "{") {
        const s = i, sl = line;
        advance();
        depth++;
        push("punct", s, sl, "{");
        continue;
      }
      readOne();
    }
    if (depth > 0) diagnostics.push(`line ${startLine}: unclosed string template expression`);
  };

  const readNormalString = (): void => {
    const start = i, startLine = line;
    advance(); // opening "
    let chunkStart = i;
    let buf = "";
    const flushChunk = (): void => {
      if (buf.length > 0 || chunkStart < i) {
        push("string", chunkStart, startLine, buf);
        buf = "";
      }
    };
    while (i < len) {
      const ch = text[i]!;
      if (ch === '"') {
        flushChunk();
        advance();
        push("string", start, startLine, '"');
        return;
      }
      if (ch === "\n") {
        diagnostics.push(`line ${startLine}: unclosed string literal`);
        return;
      }
      if (ch === "\\") {
        buf += advance();
        if (i < len && text[i] !== "\n") buf += advance();
        else { diagnostics.push(`line ${startLine}: unclosed escape sequence in string literal`); return; }
        continue;
      }
      if (ch === "$") {
        if (text[i + 1] === "{") {
          flushChunk();
          advance(); advance();
          readTemplateExpr();
          chunkStart = i;
          continue;
        }
        if (i + 1 < len && isIdentStart(text[i + 1]!)) {
          flushChunk();
          const s = i, sl = line;
          advance();
          let name = "";
          while (i < len && isIdentPart(text[i]!)) name += advance();
          push("template", s, sl, "$" + name);
          chunkStart = i;
          continue;
        }
      }
      buf += advance();
    }
    diagnostics.push(`line ${startLine}: unclosed string literal`);
  };

  const readRawString = (): void => {
    const start = i, startLine = line;
    advance(); advance(); advance(); // opening """
    let chunkStart = i;
    let buf = "";
    const flushChunk = (): void => {
      if (buf.length > 0) {
        push("string", chunkStart, startLine, buf);
        buf = "";
      }
    };
    while (i < len) {
      if (text.startsWith('"""', i)) {
        // In Kotlin, 4+ trailing quotes leave extra quotes as string content.
        let run = 0;
        while (i + run < len && text[i + run] === '"') run++;
        for (let k = 0; k < run - 3; k++) buf += advance();
        flushChunk();
        advance(); advance(); advance();
        push("string", start, startLine, '"""');
        return;
      }
      const ch = text[i]!;
      if (ch === "$") {
        if (text[i + 1] === "{") {
          flushChunk();
          advance(); advance();
          readTemplateExpr();
          chunkStart = i;
          continue;
        }
        if (i + 1 < len && isIdentStart(text[i + 1]!)) {
          flushChunk();
          const s = i, sl = line;
          advance();
          let name = "";
          while (i < len && isIdentPart(text[i]!)) name += advance();
          push("template", s, sl, "$" + name);
          chunkStart = i;
          continue;
        }
      }
      buf += advance();
    }
    diagnostics.push(`line ${startLine}: unclosed raw string literal`);
  };

  const readCharLiteral = (): void => {
    const start = i, startLine = line;
    advance(); // opening '
    let raw = "'";
    if (i >= len || text[i] === "\n" || text[i] === "'") {
      diagnostics.push(`line ${startLine}: invalid character literal`);
      if (i < len && text[i] === "'") advance();
      return;
    }
    if (text[i] === "\\") {
      raw += advance();
      if (i >= len || text[i] === "\n") {
        diagnostics.push(`line ${startLine}: unclosed character literal`);
        return;
      }
      if (text[i] === "u") {
        raw += advance();
        for (let k = 0; k < 4; k++) {
          if (i >= len || !/[0-9A-Fa-f]/.test(text[i]!)) {
            diagnostics.push(`line ${startLine}: invalid unicode escape in character literal`);
            return;
          }
          raw += advance();
        }
      } else {
        raw += advance();
      }
    } else {
      raw += advance();
    }
    if (i >= len || text[i] !== "'") {
      diagnostics.push(`line ${startLine}: unclosed character literal`);
      return;
    }
    raw += advance();
    push("char", start, startLine, raw);
  };

  const readBacktickIdent = (): void => {
    const start = i, startLine = line;
    advance(); // opening `
    let name = "";
    while (i < len) {
      const ch = text[i]!;
      if (ch === "`") {
        advance();
        if (!name.length) diagnostics.push(`line ${startLine}: empty backtick identifier`);
        else push("ident", start, startLine, `\`${name}\``);
        return;
      }
      if (ch === "\n" || ch === "\r") {
        diagnostics.push(`line ${startLine}: unclosed backtick identifier`);
        return;
      }
      name += advance();
    }
    diagnostics.push(`line ${startLine}: unclosed backtick identifier`);
  };

  const readBlockComment = (): void => {
    const startLine = line;
    advance(); advance(); // opening /*
    let depth = 1;
    while (i < len && depth > 0) {
      if (text[i] === "/" && text[i + 1] === "*") {
        advance(); advance();
        depth++;
      } else if (text[i] === "*" && text[i + 1] === "/") {
        advance(); advance();
        depth--;
      } else {
        advance();
      }
    }
    if (depth > 0) diagnostics.push(`line ${startLine}: unclosed block comment`);
  };

  const readNumber = (): void => {
    const start = i, startLine = line;
    let raw = "";
    if (text[i] === "0" && (text[i + 1] === "x" || text[i + 1] === "X")) {
      raw += advance() + advance();
      while (i < len && /[0-9A-Fa-f_]/.test(text[i]!)) raw += advance();
    } else if (text[i] === "0" && (text[i + 1] === "b" || text[i + 1] === "B")) {
      raw += advance() + advance();
      while (i < len && /[01_]/.test(text[i]!)) raw += advance();
    } else {
      while (i < len && (isDigit(text[i]!) || text[i] === "_")) raw += advance();
      if (text[i] === "." && i + 1 < len && isDigit(text[i + 1]!)) {
        raw += advance();
        while (i < len && (isDigit(text[i]!) || text[i] === "_")) raw += advance();
      }
      if ((text[i] === "e" || text[i] === "E") && i + 1 < len && /[0-9+-]/.test(text[i + 1]!)) {
        raw += advance();
        if (text[i] === "+" || text[i] === "-") raw += advance();
        while (i < len && (isDigit(text[i]!) || text[i] === "_")) raw += advance();
      }
    }
    while (i < len && /[LuUfFdD]/.test(text[i]!)) raw += advance();
    push("number", start, startLine, raw);
  };

  const readOne = (): void => {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\uFEFF") {
      advance();
      return;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < len && text[i] !== "\n") advance();
      return;
    }
    if (ch === "/" && text[i + 1] === "*") {
      readBlockComment();
      return;
    }
    if (text.startsWith('"""', i)) {
      readRawString();
      return;
    }
    if (ch === '"') {
      readNormalString();
      return;
    }
    if (ch === "'") {
      readCharLiteral();
      return;
    }
    if (ch === "`") {
      readBacktickIdent();
      return;
    }
    if (isDigit(ch)) {
      readNumber();
      return;
    }
    if (isIdentStart(ch)) {
      const start = i, startLine = line;
      let raw = "";
      while (i < len && isIdentPart(text[i]!)) raw += advance();
      push("ident", start, startLine, raw);
      return;
    }
    for (const op of MULTI_PUNCT) {
      if (text.startsWith(op, i)) {
        const start = i, startLine = line;
        for (let k = 0; k < op.length; k++) advance();
        push("punct", start, startLine, op);
        return;
      }
    }
    if (SINGLE_PUNCT.has(ch)) {
      const start = i, startLine = line;
      advance();
      push("punct", start, startLine, ch);
      return;
    }
    const startLine = line;
    const bad = advance();
    diagnostics.push(`line ${startLine}: unexpected character ${JSON.stringify(bad)}`);
  };

  while (i < len) readOne();

  // Check balanced delimiters across non-template tokens (template `${` / `}` already tracked).
  const stack: Array<{ ch: string; line: number }> = [];
  const match: Record<string, string> = { ")": "(", "}": "{", "]": "[" };
  for (const tok of tokens) {
    if (tok.kind !== "punct") continue;
    if (tok.text === "(" || tok.text === "{" || tok.text === "[") {
      stack.push({ ch: tok.text, line: tok.line });
    } else if (tok.text in match) {
      const top = stack.pop();
      if (!top || top.ch !== match[tok.text]) {
        diagnostics.push(`line ${tok.line}: unmatched delimiter '${tok.text}'`);
        break;
      }
    }
  }
  if (stack.length > 0 && !diagnostics.some(d => d.includes("unmatched") || d.includes("unclosed"))) {
    const top = stack[stack.length - 1]!;
    diagnostics.push(`line ${top.line}: unclosed delimiter '${top.ch}'`);
  }

  return { tokens, diagnostics };
}

const stripBackticks = (segment: string): string =>
  segment.length >= 2 && segment.startsWith("`") && segment.endsWith("`") ? segment.slice(1, -1) : segment;

/** Package portion of a Kotlin import specifier: `a.b` for `a.b.Foo` and `a.b.*`. */
function kotlinImportPackage(spec: string): string {
  const idx = spec.lastIndexOf(".");
  return idx < 0 ? "" : spec.slice(0, idx);
}

function readQualifiedName(tokens: KotlinToken[], start: number): { parts: string[]; next: number } {
  const parts: string[] = [];
  let idx = start;
  if (idx >= tokens.length || tokens[idx]!.kind !== "ident") return { parts, next: idx };
  parts.push(stripBackticks(tokens[idx]!.text));
  idx++;
  while (idx + 1 < tokens.length && tokens[idx]!.kind === "punct" && tokens[idx]!.text === ".") {
    const next = tokens[idx + 1]!;
    if (next.kind === "ident") {
      parts.push(stripBackticks(next.text));
      idx += 2;
    } else if (next.kind === "punct" && next.text === "*") {
      parts.push("*");
      idx += 2;
      break;
    } else {
      break;
    }
  }
  return { parts, next: idx };
}

function skipBalanced(tokens: KotlinToken[], start: number, open: string, close: string): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "punct" && t.text === open) depth++;
    else if (t.kind === "punct" && t.text === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return tokens.length;
}

function isDecisionToken(tokens: KotlinToken[], idx: number, whenDepths: number[]): boolean {
  const tok = tokens[idx]!;
  if (tok.kind === "ident" && DECISION_KEYWORDS.has(tok.text)) return true;
  if (tok.kind === "punct" && (tok.text === "&&" || tok.text === "||" || tok.text === "?:")) return true;
  // Count non-else branches directly inside a `when { ... }` block.
  if (tok.kind === "punct" && tok.text === "->" && whenDepths.length > 0 && whenDepths[whenDepths.length - 1] === 0) {
    const prev = tokens[idx - 1];
    if (!prev || prev.kind !== "ident" || prev.text !== "else") return true;
  }
  return false;
}

interface ParsedCallable {
  id: string;
  name: string;
  startIdx: number;
  bodyStartIdx: number;
  bodyEndIdx: number; // exclusive
  sigEndOffset: number;
}

function countDecisionsInRange(tokens: KotlinToken[], start: number, end: number): number {
  let decisions = 0;
  // Each entry tracks brace nesting inside an active `when { ... }` block (0 = top of `when`).
  const whenStack: number[] = [];
  let awaitingWhenBrace = false;
  let pendingParen = 0;
  for (let idx = start; idx < end; idx++) {
    const tok = tokens[idx]!;
    if (tok.kind === "ident" && tok.text === "when") {
      awaitingWhenBrace = true;
      pendingParen = 0;
      continue;
    }
    if (awaitingWhenBrace) {
      if (tok.kind === "punct" && tok.text === "(") pendingParen++;
      else if (tok.kind === "punct" && tok.text === ")") pendingParen = Math.max(0, pendingParen - 1);
      else if (tok.kind === "punct" && tok.text === "{" && pendingParen === 0) {
        whenStack.push(0);
        awaitingWhenBrace = false;
        continue;
      } else if (tok.kind === "punct" && tok.text === ";" && pendingParen === 0) {
        awaitingWhenBrace = false;
      }
    }
    if (tok.kind === "punct" && tok.text === "{" && whenStack.length > 0) {
      whenStack[whenStack.length - 1] = whenStack[whenStack.length - 1]! + 1;
    } else if (tok.kind === "punct" && tok.text === "}" && whenStack.length > 0) {
      if (whenStack[whenStack.length - 1] === 0) whenStack.pop();
      else whenStack[whenStack.length - 1] = whenStack[whenStack.length - 1]! - 1;
    }
    if (isDecisionToken(tokens, idx, whenStack)) decisions++;
  }
  return decisions;
}

function exprBodyEnd(tokens: KotlinToken[], start: number): number {
  let paren = 0, brace = 0, bracket = 0;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "punct") {
      if (t.text === "(") paren++;
      else if (t.text === ")") paren = Math.max(0, paren - 1);
      else if (t.text === "{") brace++;
      else if (t.text === "}") {
        if (brace === 0) return i;
        brace--;
      } else if (t.text === "[") bracket++;
      else if (t.text === "]") bracket = Math.max(0, bracket - 1);
      else if (t.text === ";" && paren === 0 && brace === 0 && bracket === 0) return i;
    }
    if (i > start && paren === 0 && brace === 0 && bracket === 0) {
      const prev = tokens[i - 1]!;
      if (t.line > prev.endLine) {
        // New line starting a new declaration or annotation ends the expression body.
        if ((t.kind === "ident" && (TOP_DECL_KEYWORDS.has(t.text) || MODIFIER_KEYWORDS.has(t.text)))
          || (t.kind === "punct" && t.text === "@")) {
          return i;
        }
        // Continuation operators on the previous or current line keep the expression open.
        const prevCont = prev.kind === "punct" && (prev.text === "." || prev.text === "?." || prev.text === "=" || prev.text === "{" || prev.text === "," || prev.text === "+" || prev.text === "-" || prev.text === "*" || prev.text === "/" || prev.text === "&&" || prev.text === "||" || prev.text === "?:" || prev.text === "->");
        const curCont = (t.kind === "punct" && (t.text === "." || t.text === "?." || t.text === "{" || t.text === "&&" || t.text === "||" || t.text === "?:"))
          || (t.kind === "ident" && t.text === "else");
        if (!prevCont && !curCont && !(prev.kind === "ident" && prev.text === "return")) {
          return i;
        }
      }
    }
  }
  return tokens.length;
}

function lineSpanSet(tokens: KotlinToken[], start: number, end: number): Set<number> {
  const out = new Set<number>();
  for (let i = start; i < end; i++) {
    const t = tokens[i]!;
    for (let ln = t.line; ln <= t.endLine; ln++) out.add(ln);
  }
  return out;
}

/**
 * Extracts Kotlin metrics, callables, exact-token clones, package/imports, and
 * top-level declared symbols using the self-contained Kotlin tokenizer.
 */
export function extractKotlinMetrics(input: SourceFile): FileAnalysis {
  const { tokens, diagnostics } = tokenizeKotlin(input.text);
  const sourceLines = [...lineSpanSet(tokens, 0, tokens.length)].sort((a, b) => a - b);
  const facts: FileAnalysis["facts"] = { sha1: input.hash, symbols: [], imports: [], calls: [], literals: [], anchors: [] };
  const fileDecisions = countDecisionsInRange(tokens, 0, tokens.length);

  if (diagnostics.length > 0) {
    return { facts, callables: [], sloc: sourceLines.length, sourceLines, patterns: [], diagnostics, decisions: fileDecisions };
  }

  let pkg = "";
  const kotlinImports: KotlinImport[] = [];
  const declaredTopLevel = new Set<string>();
  const callablesParsed: ParsedCallable[] = [];
  const nameCounts = new Map<string, number>();

  // Track enclosing type owners by brace depth for `Owner.method` naming.
  const ownerStack: Array<{ name: string; depth: number }> = [];
  let braceDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "punct" && tok.text === "{") {
      braceDepth++;
      continue;
    }
    if (tok.kind === "punct" && tok.text === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      while (ownerStack.length > 0 && ownerStack[ownerStack.length - 1]!.depth > braceDepth) {
        ownerStack.pop();
      }
      continue;
    }

    if (braceDepth === 0 && tok.kind === "ident" && tok.text === "package" && !pkg) {
      const { parts, next } = readQualifiedName(tokens, i + 1);
      if (parts.length > 0) {
        pkg = parts.join(".");
        i = next - 1;
        continue;
      }
    }
    if (braceDepth === 0 && tok.kind === "ident" && tok.text === "import") {
      const impLine = tok.line;
      const { parts, next } = readQualifiedName(tokens, i + 1);
      if (parts.length > 0) {
        const spec = parts.join(".");
        let alias: string | undefined;
        let endIdx = next;
        if (next + 1 < tokens.length && tokens[next]!.kind === "ident" && tokens[next]!.text === "as" && tokens[next + 1]!.kind === "ident") {
          alias = stripBackticks(tokens[next + 1]!.text);
          endIdx = next + 2;
        }
        const impPkg = kotlinImportPackage(spec);
        kotlinImports.push({ spec, pkg: impPkg, ...(alias ? { alias } : {}), line: impLine });
        facts.imports.push({ file: input.file, spec, line: impLine, ...(alias ? { alias } : {}) });
        i = endIdx - 1;
        continue;
      }
    }

    // Track top-level types/properties for in-repository import resolution.
    if (tok.kind === "ident" && (tok.text === "class" || tok.text === "interface" || tok.text === "object")) {
      const prev = tokens[i - 1];
      const isObjectExpr = tok.text === "object" && tokens[i + 1]?.kind === "punct" && (tokens[i + 1]!.text === ":" || tokens[i + 1]!.text === "{");
      const isCompanion = tok.text === "object" && prev?.kind === "ident" && prev.text === "companion";
      const isClassRef = prev?.kind === "punct" && prev.text === "::";
      if (!isObjectExpr && !isCompanion && !isClassRef && tokens[i + 1]?.kind === "ident") {
        const rawName = tokens[i + 1]!.text;
        const name = stripBackticks(rawName);
        if (braceDepth === 0) declaredTopLevel.add(name);
        facts.symbols.push({
          file: input.file,
          name: ownerStack.length ? `${ownerStack[ownerStack.length - 1]!.name}.${name}` : name,
          kind: tok.text === "interface" ? "interface" : "class",
          line: tok.line,
          sig: `${tok.text} ${name}`,
          lang: "Kotlin",
        });
        // Wait for the opening `{` if present; push at braceDepth + 1 so closing `}` pops it.
        let look = i + 2;
        let paren = 0, angle = 0;
        while (look < tokens.length) {
          const lt = tokens[look]!;
          if (lt.kind === "punct") {
            if (lt.text === "(") paren++;
            else if (lt.text === ")") paren = Math.max(0, paren - 1);
            else if (lt.text === "<") angle++;
            else if (lt.text === ">") angle = Math.max(0, angle - 1);
            else if (lt.text === "{" && paren === 0 && angle === 0) {
              ownerStack.push({ name, depth: braceDepth + 1 });
              break;
            } else if ((lt.text === ";" || lt.text === "}") && paren === 0 && angle === 0) break;
            else if (lt.text === "@" && paren === 0 && angle === 0 && lt.line > tokens[look - 1]!.endLine) break;
          } else if (
            paren === 0 && angle === 0 && lt.line > tokens[look - 1]!.endLine
            && (TOP_DECL_KEYWORDS.has(lt.text) || MODIFIER_KEYWORDS.has(lt.text))
          ) {
            break;
          }
          look++;
        }
      }
      continue;
    }

    if (braceDepth === 0 && tok.kind === "ident" && (tok.text === "typealias" || tok.text === "val" || tok.text === "var")) {
      let idx = i + 1;
      if (idx < tokens.length && tokens[idx]!.kind === "punct" && tokens[idx]!.text === "<") {
        idx = skipBalanced(tokens, idx, "<", ">");
      }
      const nameTok = tokens[idx];
      if (nameTok?.kind === "ident") {
        // Skip extension receiver `val Foo.bar`.
        let finalTok = nameTok;
        while (tokens[idx + 1]?.kind === "punct" && tokens[idx + 1]!.text === "." && tokens[idx + 2]?.kind === "ident") {
          idx += 2;
          finalTok = tokens[idx]!;
        }
        const name = stripBackticks(finalTok.text);
        declaredTopLevel.add(name);
        facts.symbols.push({ file: input.file, name, kind: tok.text === "typealias" ? "type" : "field", line: tok.line, sig: `${tok.text} ${name}`, lang: "Kotlin" });
      }
      continue;
    }

    // Callable `fun` declarations (block body `{...}` or expression body `= ...`).
    if (tok.kind === "ident" && tok.text === "fun") {
      let idx = i + 1;
      if (idx < tokens.length && tokens[idx]!.kind === "punct" && tokens[idx]!.text === "<") {
        idx = skipBalanced(tokens, idx, "<", ">");
      }
      if (idx >= tokens.length || tokens[idx]!.kind !== "ident") continue;
      let fnNameTok = tokens[idx]!;
      idx++;
      // Extension function: `fun Receiver.name(...)` or `fun pkg.Receiver<T>.name(...)`.
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t.kind === "punct" && t.text === "<") {
          idx = skipBalanced(tokens, idx, "<", ">");
          continue;
        }
        if (t.kind === "punct" && t.text === "." && tokens[idx + 1]?.kind === "ident") {
          fnNameTok = tokens[idx + 1]!;
          idx += 2;
          continue;
        }
        break;
      }
      if (idx >= tokens.length || tokens[idx]!.kind !== "punct" || tokens[idx]!.text !== "(") continue;
      idx = skipBalanced(tokens, idx, "(", ")");
      // Skip optional return type and `where` clause until `{`, `=`, or declaration end.
      let bodyStart = -1;
      let bodyEnd = -1;
      let paren = 0, angle = 0;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t.kind === "punct") {
          if (t.text === "(") paren++;
          else if (t.text === ")") paren = Math.max(0, paren - 1);
          else if (t.text === "<") angle++;
          else if (t.text === ">") angle = Math.max(0, angle - 1);
          else if (t.text === "{" && paren === 0 && angle === 0) {
            bodyStart = idx;
            bodyEnd = skipBalanced(tokens, idx, "{", "}");
            break;
          } else if (t.text === "=" && paren === 0 && angle === 0) {
            bodyStart = idx + 1;
            bodyEnd = exprBodyEnd(tokens, bodyStart);
            break;
          } else if (t.text === ";" && paren === 0 && angle === 0) {
            break;
          } else if (t.text === "}" && paren === 0 && angle === 0) {
            break;
          } else if (t.text === "@" && paren === 0 && angle === 0 && t.line > tokens[idx - 1]!.endLine) {
            break;
          }
        } else if (
          paren === 0 && angle === 0 && t.line > tokens[idx - 1]!.endLine
          && (TOP_DECL_KEYWORDS.has(t.text) || MODIFIER_KEYWORDS.has(t.text))
        ) {
          break;
        }
        idx++;
      }
      if (bodyStart < 0 || bodyEnd <= bodyStart) continue;
      const bareName = stripBackticks(fnNameTok.text);
      if (braceDepth === 0) declaredTopLevel.add(bareName);
      const qualified = ownerStack.length ? `${ownerStack[ownerStack.length - 1]!.name}.${bareName}` : bareName;
      const ordinal = nameCounts.get(qualified) ?? 0;
      nameCounts.set(qualified, ordinal + 1);
      const id = ordinal ? `${qualified}#${ordinal + 1}` : qualified;
      callablesParsed.push({
        id,
        name: qualified,
        startIdx: i,
        bodyStartIdx: bodyStart,
        bodyEndIdx: bodyEnd,
        sigEndOffset: tokens[bodyStart]!.start,
      });
    }
  }

  // Separate own decisions per callable (exclude nested `fun` bodies).
  const callables: Callable[] = callablesParsed.map((parsed, selfIdx) => {
    const ownedLines = lineSpanSet(tokens, parsed.startIdx, parsed.bodyEndIdx);
    const bodyTokens = tokens.slice(parsed.bodyStartIdx, parsed.bodyEndIdx);
    const cloneLines = [...lineSpanSet(tokens, parsed.bodyStartIdx, parsed.bodyEndIdx)];
    const nested = callablesParsed.filter((other, j) => j !== selfIdx && other.startIdx >= parsed.bodyStartIdx && other.bodyEndIdx <= parsed.bodyEndIdx);
    let ownDecisions = countDecisionsInRange(tokens, parsed.bodyStartIdx, parsed.bodyEndIdx);
    for (const child of nested) {
      // Only subtract direct nested callables to avoid double-subtracting grandchildren.
      const isDirect = !nested.some(parent => parent !== child && child.startIdx >= parent.bodyStartIdx && child.bodyEndIdx <= parent.bodyEndIdx);
      if (isDirect) ownDecisions -= countDecisionsInRange(tokens, child.bodyStartIdx, child.bodyEndIdx);
    }
    ownDecisions = Math.max(0, ownDecisions);
    const sloc = ownedLines.size;
    const cc = ownDecisions + 1;
    const startTok = tokens[parsed.startIdx]!;
    const endTok = tokens[parsed.bodyEndIdx - 1]!;
    facts.symbols.push({
      file: input.file,
      name: parsed.id,
      kind: parsed.name.includes(".") ? "method" : "function",
      line: startTok.line,
      sig: input.text.slice(startTok.start, parsed.sigEndOffset).replace(/\s+/g, " ").trim().slice(0, 180),
      lang: "Kotlin",
    });
    return {
      id: parsed.id,
      name: parsed.name,
      line: startTok.line,
      endLine: endTok.endLine,
      sloc,
      decisions: ownDecisions,
      cc,
      mass: cc * Math.sqrt(sloc),
      cloneHash: digest(JSON.stringify(bodyTokens.map(t => `${t.kind}:${t.text}`))),
      cloneLines,
      tokenCount: bodyTokens.length,
    };
  });

  return {
    facts,
    callables,
    sloc: sourceLines.length,
    sourceLines,
    patterns: [],
    diagnostics,
    decisions: fileDecisions,
    kotlin: { pkg, imports: kotlinImports, declared: [...declaredTopLevel].sort() },
  };
}
