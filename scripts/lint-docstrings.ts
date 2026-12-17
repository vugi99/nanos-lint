import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, type Comment } from "oxc-parser";
import { globSync } from "glob";

interface DocstringException {
  minPercentage: number;
  reason: string;
}

const DEFAULT_MIN_PERCENTAGE = 90.0;

const EXCEPTIONS: Record<string, DocstringException> = {
  // If an exception is required, specify normalized relative path:
  // "src/example.ts": {
  //   minPercentage: 80.0,
  //   reason: "Small internal helper utility"
  // }
};

interface FunctionInfo {
  name: string;
  line: number;
  hasDoc: boolean;
}

interface FileDocStats {
  file: string;
  totalFunctions: number;
  documentedFunctions: number;
  coverage: number;
  minAllowed: number;
  passed: boolean;
  undocumented: FunctionInfo[];
  exceptionReason?: string;
}

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function hasJSDocBefore(pos: number, comments: Comment[], sourceText: string): boolean {
  let cursor = pos;
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i]!;
    if (comment.end > cursor) continue;
    const gap = sourceText.slice(comment.end, cursor);
    if (gap.trim().length > 0) break;
    if (
      comment.type === "Block" &&
      sourceText.slice(comment.start, comment.end).startsWith("/**")
    ) {
      return true;
    }
    cursor = comment.start;
  }
  return false;
}

export function analyzeDocstringCoverage(filePath: string, content: string): FileDocStats {
  const { program, comments } = parseSync(filePath, content);
  const functions: FunctionInfo[] = [];

  const lineStarts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") lineStarts.push(i + 1);
  }

  function getLine(pos: number): number {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (lineStarts[mid]! <= pos) low = mid + 1;
      else high = mid - 1;
    }
    return high + 1;
  }

  function nodeName(node: unknown, fallback: string): string {
    if (!isAstNode(node)) return fallback;
    if (node.type === "Identifier" && typeof node.name === "string") return node.name;
    return content.slice(node.start, node.end) || fallback;
  }

  function visit(node: AstNode, isTopLevel: boolean, exportStart?: number) {
    if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
      if (isAstNode(node.declaration)) {
        visit(node.declaration, isTopLevel, node.start);
      }
      return;
    }

    if (node.type === "FunctionDeclaration") {
      const start = exportStart ?? node.start;
      functions.push({
        name: nodeName(node.id, "<anonymous_function>"),
        line: getLine(node.start),
        hasDoc:
          hasJSDocBefore(start, comments, content) || hasJSDocBefore(node.start, comments, content),
      });
    } else if (node.type === "VariableDeclaration" && (isTopLevel || exportStart !== undefined)) {
      const declarations = Array.isArray(node.declarations) ? node.declarations : [];
      const stmtStart = exportStart ?? node.start;
      for (const decl of declarations) {
        if (!isAstNode(decl) || !isAstNode(decl.init)) continue;
        if (
          decl.init.type === "ArrowFunctionExpression" ||
          decl.init.type === "FunctionExpression"
        ) {
          functions.push({
            name: nodeName(decl.id, "<anonymous_function>"),
            line: getLine(decl.start),
            hasDoc:
              hasJSDocBefore(stmtStart, comments, content) ||
              hasJSDocBefore(decl.start, comments, content),
          });
        }
      }
    } else if (node.type === "MethodDefinition" && node.kind !== "constructor") {
      functions.push({
        name: nodeName(node.key, "<anonymous_method>"),
        line: getLine(node.start),
        hasDoc: hasJSDocBefore(node.start, comments, content),
      });
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) visit(item, false);
        }
      } else if (isAstNode(value)) {
        visit(value, false);
      }
    }
  }

  for (const stmt of program.body) {
    visit(stmt as unknown as AstNode, true);
  }

  const totalFunctions = functions.length;
  const documentedFunctions = functions.filter((f) => f.hasDoc).length;
  const coverage = totalFunctions === 0 ? 100 : (documentedFunctions / totalFunctions) * 100;

  const normalizedRelPath = filePath.replace(/\\/g, "/");
  const exception = EXCEPTIONS[normalizedRelPath];
  const minAllowed = exception ? exception.minPercentage : DEFAULT_MIN_PERCENTAGE;
  const passed = totalFunctions === 0 || coverage >= minAllowed;

  return {
    file: normalizedRelPath,
    totalFunctions,
    documentedFunctions,
    coverage,
    minAllowed,
    passed,
    undocumented: functions.filter((f) => !f.hasDoc),
    exceptionReason: exception?.reason,
  };
}

export function runDocstringLint(): boolean {
  const files = globSync("src/**/*.ts", {
    ignore: ["**/*.d.ts", "**/node_modules/**"],
  }).map((f) => f.replace(/\\/g, "/"));

  let failed = false;
  const analyzed: FileDocStats[] = [];

  for (const file of files) {
    const content = fs.readFileSync(file, "utf-8");
    const stats = analyzeDocstringCoverage(file, content);
    analyzed.push(stats);
    if (!stats.passed) {
      failed = true;
    }
  }

  // Sort ascending by coverage
  analyzed.sort((a, b) => a.coverage - b.coverage);

  console.log("\n--- Docstring Coverage Quality Gate Report ---");
  for (const stat of analyzed) {
    const status = stat.passed ? "PASS" : "FAIL";
    const exceptionText = stat.exceptionReason
      ? ` (Exception: >= ${stat.minAllowed.toFixed(1)}% - ${stat.exceptionReason})`
      : "";
    console.log(
      `[${status}] ${stat.file.padEnd(30)} ${stat.coverage.toFixed(1).padStart(5)}% (${stat.documentedFunctions}/${stat.totalFunctions} functions)${exceptionText}`,
    );
    if (!stat.passed && stat.undocumented.length > 0) {
      for (const u of stat.undocumented) {
        console.log(`       -> Undocumented: ${u.name} (line ${u.line})`);
      }
    }
  }

  if (failed) {
    console.error("\n[ERROR] One or more files in src/ have docstring coverage below 90.0%.");
    return false;
  }

  console.log("\n[SUCCESS] All files satisfy docstring coverage requirements.");
  return true;
}

const isMain =
  process.argv[1] &&
  (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
    process.argv[1].endsWith("lint-docstrings.ts"));

if (isMain) {
  const ok = runDocstringLint();
  if (!ok) {
    process.exit(1);
  }
}
