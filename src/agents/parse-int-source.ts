import { dirname, join } from "node:path";
import ts from "typescript";

// Bind a single snapshot, not the checkout. No tsconfig, imports, type roots or
// reference directives can add files to this fixed set. This is not a project build.
export function parseIntSource(text: string) {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022, strict: true, noEmit: true, noResolve: true, noLib: true, types: []
  };
  const lib = dirname(ts.getDefaultLibFilePath(options));
  const files = new Map([
    ["/input.ts", text],
    ["/lib.es5.d.ts", ts.sys.readFile(join(lib, "lib.es5.d.ts"))],
    ["/lib.es2015.core.d.ts", ts.sys.readFile(join(lib, "lib.es2015.core.d.ts"))]
  ]);
  const host: ts.CompilerHost = {
    getSourceFile(name, version) {
      const source = files.get(name);
      return source === undefined ? undefined : ts.createSourceFile(name, source, version, true);
    },
    readFile: name => files.get(name), fileExists: name => files.has(name),
    getDefaultLibFileName: () => "/lib.es5.d.ts", getCurrentDirectory: () => "/",
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n", writeFile() { throw new Error("No compiler writes permitted."); }
  };
  const program = ts.createProgram([...files.keys()], options, host);
  const file = program.getSourceFile("/input.ts");
  if (!file || program.getSyntacticDiagnostics(file).length) return;
  return { file, checker: program.getTypeChecker() };
}

export function declaredIn(symbol: ts.Symbol | undefined, lib: string): boolean {
  // Number merges its value with multiple interfaces in lib.es5; no source augmentations are allowed.
  return symbol?.valueDeclaration?.getSourceFile().fileName === lib &&
    symbol.declarations?.every(declaration => declaration.getSourceFile().fileName === lib) === true;
}

export function standardGlobals(checker: ts.TypeChecker, callee: ts.Identifier): boolean {
  const number = checker.resolveName("Number", callee, ts.SymbolFlags.Value, false);
  if (!number || !declaredIn(number, "/lib.es5.d.ts") ||
      !declaredIn(checker.getSymbolAtLocation(callee), "/lib.es5.d.ts")) return false;
  const constructor = checker.getTypeOfSymbolAtLocation(number, callee);
  return declaredIn(checker.getPropertyOfType(constructor, "parseInt"), "/lib.es2015.core.d.ts");
}

// Even a standard declaration does not rule out rebinding at runtime. Keep this
// fixture subset free of dynamic scope, global-object access and builtin aliases/writes.
const dynamic = new Set(["eval", "Function", "globalThis", "global", "window", "self", "NumberConstructor"]);
function called(node: ts.Node): boolean {
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

export function unsafeBinding(node: ts.Node): boolean {
  if (ts.isWithStatement(node) || ts.isModuleDeclaration(node) || node.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (!ts.isIdentifier(node)) return false;
  if (dynamic.has(node.text)) return true;
  if (node.text === "parseInt") return !called(node);
  if (node.text !== "Number") return false;
  const access = node.parent;
  return !(ts.isPropertyAccessExpression(access) && access.expression === node && called(access));
}

export function staticArguments(checker: ts.TypeChecker, call: ts.CallExpression): boolean {
  const [value, radix] = call.arguments;
  if (!value || call.arguments.length > 2 || call.questionDotToken || call.typeArguments) return false;
  if (radix && !(ts.isNumericLiteral(radix) && /^(?:[2-9]|[12]\d|3[0-6])$/.test(radix.getText()))) return false;
  if (ts.isStringLiteral(value)) return true;
  const stringValue = (node: ts.Expression) => (checker.getTypeAtLocation(node).flags & ts.TypeFlags.StringLike) !== 0;
  if (ts.isIdentifier(value)) return stringValue(value);
  return ts.isElementAccessExpression(value) && !value.questionDotToken && ts.isIdentifier(value.expression) &&
    ts.isNumericLiteral(value.argumentExpression) && /^(?:0|[1-9]\d*)$/.test(value.argumentExpression.getText()) &&
    stringValue(value.expression) && stringValue(value);
}
