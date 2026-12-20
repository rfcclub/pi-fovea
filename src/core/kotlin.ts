// Kotlin source facts that ast-grep's generic call patterns cannot carry:
// the file's package, its imports, and the declared type of simple call
// receivers. Kotlin resolves names through packages (same-package names need
// no import) and calls through receiver types (`acceptance.evaluate()` means
// `AcceptancePipeline.evaluate` when `acceptance: AcceptancePipeline`), so a
// name-only resolver either drops these calls or binds them to the wrong
// same-named method. Everything here is a bounded regex read of the source;
// nothing is evaluated and no type inference beyond a declared name is tried.

import type { CallSite, ImportSite, SymbolRec } from "./types.js";

export const isKotlinFile = (file: string): boolean => /\.kts?$/i.test(file);

const PACKAGE_RE = /^\s*package\s+([A-Za-z_][\w.]*)/m;
const IMPORT_RE =
  /^[ \t]*import\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?:\.\*)?)(?:\s+as\s+([A-Za-z_]\w*))?/gm;

export interface KotlinHeader {
  pkg: string;
  imports: Array<{ spec: string; alias?: string; line: number }>;
}

const lineAt = (text: string, offset: number): number => {
  let line = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
};

/** Package and import directives. Imports end at the first declaration. */
export const kotlinHeader = (text: string): KotlinHeader => {
  const pkg = PACKAGE_RE.exec(text)?.[1] ?? "";
  const imports: KotlinHeader["imports"] = [];
  IMPORT_RE.lastIndex = 0;
  for (let m; (m = IMPORT_RE.exec(text));) {
    imports.push({ spec: m[1]!, alias: m[2], line: lineAt(text, m.index) });
  }
  return { pkg, imports };
};

// `name: Type` covers properties, constructor and function parameters, and
// lambda parameters; `val name = Type(` covers constructor-initialized locals.
const TYPED_RE = /\b([a-z_][\w]*)\s*:\s*([A-Z][\w]*)/g;
const INIT_RE = /\b(?:val|var)\s+([a-z_][\w]*)\s*=\s*([A-Z][\w]*)\s*[(<{]/g;

/**
 * Declared type of each identifier in the file. A name declared with two
 * different types (shadowing, unrelated scopes) is ambiguous and omitted:
 * a wrong receiver type is worse than none.
 */
export const kotlinReceiverTypes = (text: string): Map<string, string> => {
  const seen = new Map<string, string | null>();
  const note = (name: string, type: string): void => {
    const prior = seen.get(name);
    if (prior === undefined) seen.set(name, type);
    else if (prior !== type) seen.set(name, null);
  };
  for (const re of [TYPED_RE, INIT_RE]) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(text));) note(m[1]!, m[2]!);
  }
  const out = new Map<string, string>();
  for (const [name, type] of seen) if (type) out.set(name, type);
  return out;
};

const SIMPLE_RECEIVER = /^(?:this\.)?([A-Za-z_]\w*)$/;
// `Type(...)` / `Type<T>(...)`: a call on a freshly constructed object.
const CONSTRUCTED_HEAD = /^([A-Z]\w*)\s*(?:<[^()]*>)?\s*\(/;

/** Type of a `Type(...)` receiver whose argument list closes at the very end. */
const constructedType = (receiver: string): string | undefined => {
  const head = CONSTRUCTED_HEAD.exec(receiver);
  if (!head) return undefined;
  let depth = 0;
  for (let i = head[0].length - 1; i < receiver.length; i++) {
    const c = receiver[i];
    if (c === '"') {
      // Skip a string literal, honouring escapes (parens inside strings).
      for (i++; i < receiver.length && receiver[i] !== '"'; i++) if (receiver[i] === "\\") i++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i === receiver.length - 1 ? head[1] : undefined;
  }
  return undefined;
};

/**
 * Kotlin imports and package as ImportSites, and calls annotated with the
 * receiver's declared type. The package travels as a `kotlin-package` site so
 * the graph can resolve same-package names without a schema change.
 */
export const kotlinFacts = (
  file: string,
  text: string,
  calls: CallSite[],
): { imports: ImportSite[]; calls: CallSite[]; symbols: SymbolRec[] } => {
  const header = kotlinHeader(text);
  const imports: ImportSite[] = [];
  if (header.pkg) imports.push({ file, spec: header.pkg, line: 1, form: "kotlin-package" });
  for (const imp of header.imports) {
    imports.push({ file, spec: imp.spec, line: imp.line, alias: imp.alias, form: "kotlin" });
  }
  const types = kotlinReceiverTypes(text);
  const annotated = calls.map((call) => {
    if (call.receiver === undefined) return call;
    const receiver = call.receiver.trim();
    const constructed = constructedType(receiver);
    if (constructed) return { ...call, receiverType: constructed };
    const m = SIMPLE_RECEIVER.exec(receiver);
    if (!m) return call;
    const name = m[1]!;
    // `Type.method()`: an object, companion, or static-style call.
    const receiverType = /^[A-Z]/.test(name) ? name : types.get(name);
    return receiverType ? { ...call, receiverType } : call;
  });
  return { imports, calls: annotated, symbols: kotlinEnumEntries(file, text) };
};

const ENUM_RE = /\benum\s+class\s+([A-Za-z_]\w*)[^{]*\{/g;

/** Enum entries as `Enum.ENTRY` fields; the outline lists the enum but not its entries. */
export const kotlinEnumEntries = (file: string, text: string): SymbolRec[] => {
  const out: SymbolRec[] = [];
  ENUM_RE.lastIndex = 0;
  for (let m; (m = ENUM_RE.exec(text));) {
    const owner = m[1]!;
    let depth = 0;
    let segStart = m.index + m[0].length;
    const take = (end: number): void => {
      const seg = text.slice(segStart, end);
      const name = /^\s*(?:@\w+(?:\([^)]*\))?\s*)*([A-Za-z_]\w*)/.exec(
        seg.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ""),
      );
      if (name) {
        const at = segStart + seg.indexOf(name[1]!);
        out.push({
          name: `${owner}.${name[1]}`,
          kind: "field",
          file,
          line: lineAt(text, at),
          sig: `${owner}.${name[1]}`,
          lang: "Kotlin",
        });
      }
    };
    for (let i = segStart; i < text.length && i < segStart + 20_000; i++) {
      const c = text[i];
      if (c === "(" || c === "{" || c === "<") depth++;
      else if (c === ")" || c === ">" || (c === "}" && depth > 0)) depth--;
      else if (depth === 0 && (c === "," || c === ";" || c === "}")) {
        take(i);
        segStart = i + 1;
        if (c !== ",") break;
      }
    }
  }
  return out;
};
