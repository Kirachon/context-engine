/**
 * One syntax parse per authorized source string; isolated binding only.
 * The compiler host cannot read any other file, package or compiler project.
 */
import type * as TsTypes from 'typescript';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let ts: typeof TsTypes;
import path from 'node:path';

const MAX_AST_BYTES = 2 * 1024 * 1024;
export const supportsTypeScriptGraph = (file: string): boolean => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file);

export interface SyntaxSymbol { name: string; kind: string; line: number; column: number; endLine: number; key: number; callable: boolean; exported: boolean; exportedConcreteClass?: boolean; instanceClassKey?: number; }
export interface SyntaxImport { line: number; source: string; local: string; imported: string; }
export interface SyntaxOccurrence {
  line: number; column: number; name: string; localKey?: number; imported?: SyntaxImport;
  ownerKey?: number; ownerIdentity: string; ownerName?: string;
}
export interface MemberCall extends Omit<SyntaxOccurrence, 'imported' | 'localKey'> {
  receiverImport?: { source: string; imported: string };
  localMethodKey?: number;
}
export interface SyntaxAnalysis {
  symbols: SyntaxSymbol[]; imports: SyntaxImport[]; references: SyntaxOccurrence[]; calls: SyntaxOccurrence[]; memberCalls: MemberCall[]; complete: boolean;
}
const empty = (): SyntaxAnalysis => ({ symbols: [], imports: [], references: [], calls: [], memberCalls: [], complete: false });
function isNamedDeclaration(node: TsTypes.Node): node is TsTypes.Declaration & { name: TsTypes.Identifier } {
  const name = (node as TsTypes.NamedDeclaration).name;
  return !!name && ts.isIdentifier(name) && (
    ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isVariableDeclaration(node) ||
    ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)
  );
}
function kind(node: TsTypes.Node): string {
  if (ts.isFunctionDeclaration(node)) return 'function';
  if (ts.isClassDeclaration(node)) return 'class';
  if (ts.isInterfaceDeclaration(node)) return 'interface';
  if (ts.isTypeAliasDeclaration(node)) return 'type';
  if (ts.isEnumDeclaration(node)) return 'enum';
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) return 'method';
  return 'const';
}
function callable(node: TsTypes.Node): boolean {
  return ts.isFunctionDeclaration(node) && !!node.body ||
    ts.isVariableDeclaration(node) && !!node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer));
}
function declarationIdentifier(node: TsTypes.Identifier): boolean {
  const p = node.parent;
  return (p as TsTypes.NamedDeclaration).name === node && (
    ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isInterfaceDeclaration(p) ||
    ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p) || ts.isVariableDeclaration(p) ||
    ts.isParameter(p) || ts.isBindingElement(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) ||
    ts.isPropertySignature(p) || ts.isImportSpecifier(p) || ts.isImportClause(p) ||
    ts.isNamespaceImport(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isPropertyAssignment(p)
  ) || ts.isImportSpecifier(p) || ts.isExportSpecifier(p) ||
    ts.isPropertyAccessExpression(p) && p.name === node;
}
export function analyzeTypeScriptGraphs(inputs: readonly { file: string; content: string }[]): Map<string, SyntaxAnalysis> {
  const results = new Map<string, SyntaxAnalysis>();
  if (!inputs.some(input => supportsTypeScriptGraph(input.file))) return results;
  ts ??= require('typescript') as typeof TsTypes;
  const parsed = inputs.flatMap((input, i) => {
    if (!supportsTypeScriptGraph(input.file) || Buffer.byteLength(input.content, 'utf8') > MAX_AST_BYTES) {
      results.set(input.file, empty()); return [];
    }
    const filename = '/' + i + '/' + path.posix.basename(input.file.replace(/\\/g, '/'));
    return [{ ...input, filename, source: ts.createSourceFile(filename, input.content, ts.ScriptTarget.Latest, true) }];
  });
  const run = (group: typeof parsed): void => {
    if (!group.length) return;
    const sources = new Map(group.map(row => [row.filename, row.source]));
    const opts: TsTypes.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
      noLib: true, noResolve: true, types: [], allowJs: true, skipLibCheck: true };
    const host: TsTypes.CompilerHost = {
      getSourceFile: name => sources.get(name),
      getDefaultLibFileName: () => '/no-lib.d.ts', writeFile: () => {}, getCurrentDirectory: () => '/',
      getDirectories: () => [], fileExists: name => sources.has(name),
      readFile: name => sources.get(name)?.text,
      getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n', resolveModuleNames: names => names.map(() => undefined),
      resolveTypeReferenceDirectives: names => names.map(() => undefined),
    };
    const program = ts.createProgram(group.map(row => row.filename), opts, host);
    const checker = program.getTypeChecker();
    for (const row of group) {
      results.set(row.file, analyzeSyntaxSource(row.source, checker, program.getSyntacticDiagnostics(row.source).length === 0));
    }
  };
  // Modules have separate lexical bindings. Keep script files isolated so
  // identical globals in unrelated scripts cannot become cross-file matches.
  run(parsed.filter(row => ts.isExternalModule(row.source)));
  for (const row of parsed) if (!ts.isExternalModule(row.source)) run([row]);
  return results;
}
export function analyzeTypeScriptGraph(file: string, content: string): SyntaxAnalysis {
  return analyzeTypeScriptGraphs([{file,content}]).get(file) ?? empty();
}
function analyzeSyntaxSource(source: TsTypes.SourceFile, checker: TsTypes.TypeChecker, complete: boolean): SyntaxAnalysis {
  const result = empty(); result.complete = complete;
  const records = new Map<TsTypes.Node, SyntaxSymbol>(), functions = new Map<TsTypes.Node, SyntaxSymbol>();
  const imports = new Map<TsTypes.Node, SyntaxImport>();
  const typeImports = new Map<TsTypes.Node, {source: string; imported: string}>();
  const has = (node: TsTypes.Node, flag: TsTypes.SyntaxKind): boolean =>
    ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(m => m.kind === flag);
  const where = (node: TsTypes.Node) => {
    const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { line: pos.line + 1, column: pos.character + 1 };
  };
  const declarations = (node: TsTypes.Node): void => {
    if (isNamedDeclaration(node)) {
      const info: SyntaxSymbol = { name: node.name.text, kind: kind(node), ...where(node.name),
        endLine: source.getLineAndCharacterOfPosition(Math.max(node.getStart(source), node.getEnd()-1)).line + 1,
        key: node.name.getStart(source), callable: callable(node), exported: ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) || ts.isVariableDeclaration(node) && ts.isVariableStatement(node.parent.parent) && !!ts.getModifiers(node.parent.parent)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) };
      // Overload signatures have no executable body; the implementation owns calls.
      if (ts.isMethodDeclaration(node) && !node.body) {
        ts.forEachChild(node, declarations); return;
      }
      if (ts.isClassDeclaration(node) && node.parent === source && info.exported &&
          !has(node, ts.SyntaxKind.DefaultKeyword)) info.exportedConcreteClass = true;
      if (ts.isMethodDeclaration(node) && node.body && ts.isClassDeclaration(node.parent) &&
          node.parent.name && !has(node, ts.SyntaxKind.StaticKeyword) &&
          !has(node, ts.SyntaxKind.PrivateKeyword) && !has(node, ts.SyntaxKind.ProtectedKeyword)) {
        info.instanceClassKey = node.parent.name.getStart(source);
      }
      records.set(node, info); result.symbols.push(info);
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) {
        functions.set(node, info);
      } else if (ts.isVariableDeclaration(node) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) functions.set(node.initializer, info);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings) && /^\.{1,2}\//.test(node.moduleSpecifier.text)) {
        for (const spec of clause.namedBindings.elements) typeImports.set(spec, {
          source: node.moduleSpecifier.text, imported: (spec.propertyName ?? spec.name).text
        });
      }
      if (clause && !clause.isTypeOnly && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const spec of clause.namedBindings.elements) {
          if (spec.isTypeOnly) continue;
          const entry = { line: where(spec.name).line, source: node.moduleSpecifier.text,
            local: spec.name.text, imported: (spec.propertyName ?? spec.name).text };
          result.imports.push(entry); imports.set(spec, entry);
        }
      }
    }
    ts.forEachChild(node, declarations);
  };
  declarations(source);
  const owner = (node: TsTypes.Node) => {
    for (let p = node.parent; p; p = p.parent) {
      if (!ts.isFunctionLike(p)) continue;
      const defined = functions.get(p);
      if (defined) return { ownerKey: defined.key, ownerName: defined.name, ownerIdentity: String(defined.key) };
      return { ownerIdentity: 'anonymous:' + p.getStart(source) };
    }
    return { ownerIdentity: 'module' };
  };
  const binding = (node: TsTypes.Identifier, forCall: boolean) => {
    const declarations = checker.getSymbolAtLocation(node)?.declarations;
    // Ambiguous/merged declarations and arbitrary indirect calls aren't proven.
    if (!declarations || declarations.length !== 1) return undefined;
    const decl = declarations[0], local = records.get(decl);
    if (local && (!forCall || callable(decl))) return { localKey: local.key };
    const imported = imports.get(decl);
    if (imported && /^\.{1,2}\//.test(imported.source)) return { imported };
    return undefined;
  };
  const knownNames = new Set([...result.symbols.map(row => row.name), ...result.imports.map(row => row.local)]);
  const occurrences = (node: TsTypes.Node): void => {
    if (ts.isIdentifier(node) && knownNames.has(node.text) && !declarationIdentifier(node)) {
      const b = binding(node, false);
      if (b) result.references.push({ name: node.text, ...where(node), ...b, ...owner(node) });
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.name) && ts.isIdentifier(node.expression.expression)) {
      const member = node.expression.name, receiver = node.expression.expression;
      const decls = checker.getSymbolAtLocation(receiver)?.declarations;
      const decl = decls?.length === 1 ? decls[0] : undefined;
      // Never infer dispatch from a method name or the spelling of its receiver.
      // Accept explicitly annotated parameters/variables, not arbitrary objects,
      // calls, element access, interfaces, dynamic values or type assertions.
      if (decl && (ts.isParameter(decl) || ts.isVariableDeclaration(decl)) && decl.type) {
        const type = decl.type;
        const names = ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)
          ? checker.getSymbolAtLocation(type.typeName)?.declarations : undefined;
        const reference = names?.length === 1 ? typeImports.get(names[0]) : undefined;
        const occurrence = {name:member.text,...where(member),...owner(node)};
        if (reference) {
          result.memberCalls.push({...occurrence, receiverImport:reference});
        } else {
          // The isolated checker can follow local aliases, inherited members and
          // overloads. Union arms must resolve to the same concrete method body.
          const t = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
          const parts = t.isUnion() ? t.types : [t];
          const targets = parts.map(part => {
            if (!(part.flags & ts.TypeFlags.Object) || part.isIntersection()) return undefined;
            const ds = checker.getPropertyOfType(part, member.text)?.declarations ?? [];
            if (!ds.length || ds.some(d => !ts.isMethodDeclaration(d))) return undefined;
            const bodies = ds.filter(d => ts.isMethodDeclaration(d) && !!d.body);
            return bodies.length === 1 ? records.get(bodies[0])?.key : undefined;
          });
          if (targets[0] !== undefined && targets.every(id=>id===targets[0])) {
            result.memberCalls.push({...occurrence, localMethodKey:targets[0]});
          }
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && knownNames.has(node.expression.text)) {
      const callee = node.expression, b = binding(callee, true);
      if (b) result.calls.push({ name: callee.text, ...where(callee), ...b, ...owner(node) });
    }
    ts.forEachChild(node, occurrences);
  };
  occurrences(source);
  return result;
}
