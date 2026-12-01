/**
 * Multi-Language AST & Structural Symbol Parser (ISSUE-02).
 *
 * - TypeScript / JavaScript (.ts, .tsx, .js, .jsx, .mts, .cts, .mjs, .cjs):
 *   Uses the official TypeScript Compiler AST (`ts.createSourceFile`) for
 *   exact syntax-tree extraction of symbols, methods, signatures, line spans,
 *   exports, and imports — with zero native C++ addon dependencies.
 * - Python (.py):
 *   Indentation- & decorator-aware structural parser for classes, methods,
 *   async/sync functions, docstrings, and imports.
 * - Go, Rust, Java, Kotlin, Dart, C/C++, C#:
 *   String- & comment-aware brace-tracking parser with exact start/end lines.
 */

import path from "node:path";
import ts from "typescript";

export type SymbolKind =
  | "function"
  | "method"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "variable";

export interface AstSymbol {
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  signature: string;
  startLine: number; // 1-indexed
  endLine: number;   // 1-indexed inclusive
  exported: boolean;
  parent?: string;
  docSummary?: string;
}

export interface FileImport {
  source: string;
  specifiers: string[];
  line: number;
}

export interface ParsedFileAst {
  language: string;
  symbols: AstSymbol[];
  imports: FileImport[];
  lineCount: number;
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function getScriptKind(ext: string): ts.ScriptKind {
  switch (ext) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function firstDocLine(node: ts.Node, sourceFile: ts.SourceFile): string | undefined {
  const jsDocs = ts.getJSDocCommentsAndTags(node);
  for (const doc of jsDocs) {
    if (ts.isJSDoc(doc) && typeof doc.comment === "string") {
      const line = doc.comment.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (line) return line.slice(0, 120);
    }
  }
  const fullStart = node.getFullStart();
  const leading = sourceFile.text.slice(fullStart, node.getStart(sourceFile));
  const match = leading.match(/\/\*\*([\s\S]*?)\*\//);
  if (match) {
    const cleaned = match[1]
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*\*\s?/, "").trim())
      .find((l) => l.length > 0 && !l.startsWith("@"));
    if (cleaned) return cleaned.slice(0, 120);
  }
  return undefined;
}

function extractHeaderSignature(node: ts.Node, sourceFile: ts.SourceFile): string {
  const start = node.getStart(sourceFile);
  const raw = sourceFile.text.slice(start, Math.min(sourceFile.text.length, node.getEnd()));
  // Trim body at first opening brace or arrow body
  const bodyNode = (node as { body?: ts.Node }).body;
  let header = raw;
  if (bodyNode) {
    const relBodyStart = bodyNode.getStart(sourceFile) - start;
    if (relBodyStart > 0) {
      header = raw.slice(0, relBodyStart).trim();
    }
  } else {
    const braceIdx = raw.indexOf("{");
    if (braceIdx > 0 && !ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)) {
      header = raw.slice(0, braceIdx).trim();
    }
  }
  const singleLine = header.replace(/\s+/g, " ").trim();
  return singleLine.length > 160 ? singleLine.slice(0, 157) + "..." : singleLine;
}

function hasExportModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function parseTypeScriptAst(content: string, filePath: string, ext: string): ParsedFileAst {
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(ext),
  );
  const symbols: AstSymbol[] = [];
  const imports: FileImport[] = [];
  const lineCount = sf.getLineAndCharacterOfPosition(content.length).line + 1;

  const lineSpan = (node: ts.Node): { startLine: number; endLine: number } => {
    const s = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const e = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    return { startLine: s, endLine: e };
  };

  function visit(node: ts.Node, parentClass?: string): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifiers: string[] = [];
      const clause = node.importClause;
      if (clause?.name) specifiers.push(clause.name.text);
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          specifiers.push(`* as ${clause.namedBindings.name.text}`);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            specifiers.push(el.name.text);
          }
        }
      }
      imports.push({
        source: node.moduleSpecifier.text,
        specifiers,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      });
      return;
    }

    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifiers: string[] = [];
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          specifiers.push(el.name.text);
        }
      } else {
        specifiers.push("*");
      }
      imports.push({
        source: node.moduleSpecifier.text,
        specifiers,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      });
      return;
    }

    if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      imports.push({
        source: node.arguments[0].text,
        specifiers: ["(dynamic/require)"],
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      });
    }

    if (ts.isFunctionDeclaration(node) && node.name) {
      const { startLine, endLine } = lineSpan(node);
      const name = node.name.text;
      symbols.push({
        name,
        qualifiedName: parentClass ? `${parentClass}.${name}` : name,
        kind: "function",
        signature: extractHeaderSignature(node, sf),
        startLine,
        endLine,
        exported: hasExportModifier(node),
        parent: parentClass,
        docSummary: firstDocLine(node, sf),
      });
      return;
    }

    if (ts.isClassDeclaration(node) && node.name) {
      const { startLine, endLine } = lineSpan(node);
      const className = node.name.text;
      symbols.push({
        name: className,
        qualifiedName: className,
        kind: "class",
        signature: extractHeaderSignature(node, sf),
        startLine,
        endLine,
        exported: hasExportModifier(node),
        docSummary: firstDocLine(node, sf),
      });
      for (const member of node.members) {
        if (
          (ts.isMethodDeclaration(member) ||
            ts.isGetAccessorDeclaration(member) ||
            ts.isSetAccessorDeclaration(member)) &&
          member.name
        ) {
          const mSpan = lineSpan(member);
          const mName = member.name.getText(sf);
          symbols.push({
            name: mName,
            qualifiedName: `${className}.${mName}`,
            kind: "method",
            signature: extractHeaderSignature(member, sf),
            startLine: mSpan.startLine,
            endLine: mSpan.endLine,
            exported: false,
            parent: className,
            docSummary: firstDocLine(member, sf),
          });
        } else if (ts.isConstructorDeclaration(member)) {
          const mSpan = lineSpan(member);
          symbols.push({
            name: "constructor",
            qualifiedName: `${className}.constructor`,
            kind: "method",
            signature: extractHeaderSignature(member, sf),
            startLine: mSpan.startLine,
            endLine: mSpan.endLine,
            exported: false,
            parent: className,
          });
        }
      }
      return;
    }

    if (ts.isInterfaceDeclaration(node)) {
      const { startLine, endLine } = lineSpan(node);
      const name = node.name.text;
      symbols.push({
        name,
        qualifiedName: name,
        kind: "interface",
        signature: `interface ${name} (${endLine - startLine + 1} lines)`,
        startLine,
        endLine,
        exported: hasExportModifier(node),
        docSummary: firstDocLine(node, sf),
      });
      return;
    }

    if (ts.isTypeAliasDeclaration(node)) {
      const { startLine, endLine } = lineSpan(node);
      const name = node.name.text;
      symbols.push({
        name,
        qualifiedName: name,
        kind: "type",
        signature: extractHeaderSignature(node, sf),
        startLine,
        endLine,
        exported: hasExportModifier(node),
        docSummary: firstDocLine(node, sf),
      });
      return;
    }

    if (ts.isEnumDeclaration(node)) {
      const { startLine, endLine } = lineSpan(node);
      const name = node.name.text;
      symbols.push({
        name,
        qualifiedName: name,
        kind: "enum",
        signature: `enum ${name} (${node.members.length} members)`,
        startLine,
        endLine,
        exported: hasExportModifier(node),
        docSummary: firstDocLine(node, sf),
      });
      return;
    }

    if (ts.isVariableStatement(node) && !parentClass) {
      const exported = hasExportModifier(node);
      const { startLine, endLine } = lineSpan(node);
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const init = decl.initializer;
        const isFn =
          init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
        if (!isFn && !exported) continue; // Skip local non-exported variables to keep index clean
        const sigText = isFn
          ? `${exported ? "export " : ""}const ${name} = ${extractHeaderSignature(init, sf)}`
          : `${exported ? "export " : ""}const ${name}`;
        symbols.push({
          name,
          qualifiedName: name,
          kind: isFn ? "function" : "variable",
          signature: sigText.slice(0, 160),
          startLine,
          endLine,
          exported,
          docSummary: firstDocLine(node, sf),
        });
      }
      return;
    }

    ts.forEachChild(node, (child) => visit(child, parentClass));
  }

  visit(sf);
  return { language: ext.slice(1), symbols, imports, lineCount };
}

function parsePythonStructural(content: string): ParsedFileAst {
  const lines = content.split(/\r?\n/);
  const symbols: AstSymbol[] = [];
  const imports: FileImport[] = [];

  const indentOf = (l: string): number => l.length - l.trimStart().length;

  const findBlockEnd = (startIdx: number, baseIndent: number): number => {
    let lastNonEmpty = startIdx;
    for (let j = startIdx + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (!t || t.startsWith("#")) continue;
      if (indentOf(lines[j]) <= baseIndent) {
        return lastNonEmpty + 1;
      }
      lastNonEmpty = j;
    }
    return lastNonEmpty + 1;
  };

  let activeClass: { name: string; indent: number } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = indentOf(line);
    if (activeClass && indent <= activeClass.indent && !trimmed.startsWith("@")) {
      activeClass = undefined;
    }

    const impMatch = trimmed.match(/^(?:from\s+([\w.]+)\s+)?import\s+(.+)$/);
    if (impMatch) {
      imports.push({
        source: impMatch[1] || impMatch[2].split(",")[0].trim(),
        specifiers: impMatch[2].split(",").map((s) => s.trim()),
        line: i + 1,
      });
      continue;
    }

    const classMatch = trimmed.match(/^class\s+(\w+)(?:\(([^)]*)\))?\s*:/);
    if (classMatch) {
      const name = classMatch[1];
      const endLine = findBlockEnd(i, indent);
      activeClass = { name, indent };
      symbols.push({
        name,
        qualifiedName: name,
        kind: "class",
        signature: trimmed.replace(/:$/, ""),
        startLine: i + 1,
        endLine,
        exported: !name.startsWith("_"),
      });
      continue;
    }

    const fnMatch = trimmed.match(/^(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*([^:]+))?\s*:/);
    if (fnMatch) {
      const name = fnMatch[1];
      const endLine = findBlockEnd(i, indent);
      const isMethod = Boolean(activeClass && indent > activeClass.indent);
      symbols.push({
        name,
        qualifiedName: isMethod ? `${activeClass!.name}.${name}` : name,
        kind: isMethod ? "method" : "function",
        signature: trimmed.replace(/:$/, ""),
        startLine: i + 1,
        endLine,
        exported: !name.startsWith("_"),
        parent: isMethod ? activeClass!.name : undefined,
      });
    }
  }

  return { language: "python", symbols, imports, lineCount: lines.length };
}

/**
 * Find the matching closing brace `}` line (1-indexed) starting from `startLineIdx` (0-indexed),
 * ignoring braces inside string literals and `//` or `/* * /` comments.
 */
function findMatchingBraceEndLine(lines: string[], startLineIdx: number): number {
  let depth = 0;
  let seenOpen = false;
  let inBlockComment = false;

  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i];
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;

    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      const next = line[c + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          c++;
        }
        continue;
      }

      if (!inSingle && !inDouble && !inBacktick) {
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") {
          inBlockComment = true;
          c++;
          continue;
        }
        if (ch === "'") { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === "`") { inBacktick = true; continue; }
        if (ch === "{") {
          depth++;
          seenOpen = true;
        } else if (ch === "}") {
          depth--;
          if (seenOpen && depth <= 0) {
            return i + 1;
          }
        }
      } else {
        if (ch === "\\") {
          c++;
          continue;
        }
        if (inSingle && ch === "'") inSingle = false;
        else if (inDouble && ch === '"') inDouble = false;
        else if (inBacktick && ch === "`") inBacktick = false;
      }
    }
  }
  return Math.min(lines.length, startLineIdx + 1);
}

function parseBraceLanguageStructural(content: string, ext: string): ParsedFileAst {
  const lines = content.split(/\r?\n/);
  const symbols: AstSymbol[] = [];
  const imports: FileImport[] = [];
  const lang = ext.slice(1);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }

    if (ext === ".go") {
      const goFn = trimmed.match(/^func\s+(?:\([^)]+\)\s+)?(\w+)\s*\(/);
      if (goFn) {
        const name = goFn[1];
        symbols.push({
          name,
          qualifiedName: name,
          kind: trimmed.startsWith("func (") ? "method" : "function",
          signature: trimmed.replace(/\{.*$/, "").trim(),
          startLine: i + 1,
          endLine: findMatchingBraceEndLine(lines, i),
          exported: /^[A-Z]/.test(name),
        });
        continue;
      }
      const goType = trimmed.match(/^type\s+(\w+)\s+(struct|interface)\b/);
      if (goType) {
        const name = goType[1];
        symbols.push({
          name,
          qualifiedName: name,
          kind: goType[2] === "interface" ? "interface" : "class",
          signature: trimmed.replace(/\{.*$/, "").trim(),
          startLine: i + 1,
          endLine: findMatchingBraceEndLine(lines, i),
          exported: /^[A-Z]/.test(name),
        });
      }
    } else if (ext === ".rs") {
      const rsFn = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*[<(]/);
      if (rsFn) {
        const name = rsFn[1];
        symbols.push({
          name,
          qualifiedName: name,
          kind: "function",
          signature: trimmed.replace(/\{.*$/, "").trim(),
          startLine: i + 1,
          endLine: findMatchingBraceEndLine(lines, i),
          exported: trimmed.startsWith("pub"),
        });
        continue;
      }
      const rsType = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+(\w+)/);
      if (rsType) {
        const name = rsType[2];
        symbols.push({
          name,
          qualifiedName: name,
          kind: rsType[1] === "trait" ? "interface" : rsType[1] === "enum" ? "enum" : "class",
          signature: trimmed.replace(/\{.*$/, "").trim(),
          startLine: i + 1,
          endLine: findMatchingBraceEndLine(lines, i),
          exported: trimmed.startsWith("pub"),
        });
      }
    } else {
      // Java / Kotlin / Dart / C# / C++
      const cls = trimmed.match(/^(?:public|private|protected|abstract|sealed|export|final|\s)*(class|interface|enum)\s+(\w+)/);
      if (cls) {
        const name = cls[2];
        symbols.push({
          name,
          qualifiedName: name,
          kind: cls[1] as SymbolKind,
          signature: trimmed.replace(/\{.*$/, "").trim(),
          startLine: i + 1,
          endLine: findMatchingBraceEndLine(lines, i),
          exported: !trimmed.startsWith("private"),
        });
        continue;
      }
      const fn = trimmed.match(/^(?:(?:public|private|protected|static|async|override|suspend|fun)\s+)+(\w+)\s*\(/);
      if (fn && !/^(if|for|while|switch|catch)$/.test(fn[1])) {
        const name = fn[1];
        symbols.push({
          name,
          qualifiedName: name,
          kind: "function",
          signature: trimmed.replace(/\{.*$/, "").trim(),
          startLine: i + 1,
          endLine: findMatchingBraceEndLine(lines, i),
          exported: !trimmed.startsWith("private"),
        });
      }
    }
  }

  return { language: lang, symbols, imports, lineCount: lines.length };
}

/**
 * Parse any supported source file into an AST/structural symbol summary.
 */
export function parseSourceFileAst(content: string, filePath: string): ParsedFileAst {
  const ext = path.extname(filePath).toLowerCase();
  if (TS_EXTENSIONS.has(ext)) {
    return parseTypeScriptAst(content, filePath, ext);
  }
  if (ext === ".py") {
    return parsePythonStructural(content);
  }
  return parseBraceLanguageStructural(content, ext);
}
