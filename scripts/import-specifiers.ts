import ts from "typescript";

const literal = (node: ts.Node | undefined): string | undefined =>
  node && ts.isStringLiteralLike(node) ? node.text : undefined;

function specifierOf(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return literal(node.moduleSpecifier);
  }
  if (ts.isExternalModuleReference(node)) return literal(node.expression);
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return literal(node.argument.literal);
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
    const required = ts.isIdentifier(callee) && callee.text === "require";
    if (dynamicImport || required) return literal(node.arguments[0]);
  }
  return undefined;
}

export function importSpecifiers(fileName: string, code: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const specifier = specifierOf(node);
    if (specifier !== undefined) found.push(specifier);
    ts.forEachChild(node, visit);
  };
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest);
  visit(source);
  if (!ts.isExternalModule(source)) return found;
  for (const statement of source.statements) {
    const augmented = ts.isModuleDeclaration(statement) ? literal(statement.name) : undefined;
    if (augmented !== undefined) found.push(augmented);
  }
  return found;
}
