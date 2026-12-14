import { writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

// Turns the input types named in control-inputs.ts into JSON Schema, one line per action.
const root = new URL("..", import.meta.url).pathname;
const folder = join(root, "packages/connect/src/internal/control");
const source = join(folder, "control-inputs.ts");
const program = ts.createProgram([source], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, skipLibCheck: true, noEmit: true });
const file = program.getSourceFile(source);
const problems = ts.getPreEmitDiagnostics(program, file);
if (problems.length > 0) throw new Error(ts.formatDiagnostics(problems, { getCanonicalFileName: (name) => name, getCurrentDirectory: () => root, getNewLine: () => "\n" }));
const checker = program.getTypeChecker();
const map = file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === "ControlInputTypesV1");

const literal = (type) => type.isStringLiteral() || type.isNumberLiteral() ? { value: type.value } : type.flags & ts.TypeFlags.BooleanLiteral ? { value: checker.typeToString(type) === "true" } : undefined;
const schemaOf = (type, seen) => {
  if (type.aliasSymbol?.name === "WireValue" || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) || seen.includes(type)) return {};
  if (type.symbol?.name === "WireObject") return { type: "object" };
  if (type.flags & ts.TypeFlags.Null) return { type: "null" };
  const single = literal(type);
  if (single !== undefined) return { const: single.value };
  if (type.flags & ts.TypeFlags.StringLike) return { type: "string" };
  if (type.flags & ts.TypeFlags.NumberLike) return { type: "number" };
  const next = [...seen, type];
  if (type.isUnion()) {
    const parts = type.types.filter((part) => !(part.flags & ts.TypeFlags.Undefined));
    const values = parts.map(literal).filter((item) => item !== undefined).map((item) => item.value);
    const both = values.includes(true) && values.includes(false);
    const kept = values.filter((value) => !both || typeof value !== "boolean");
    const schemas = [...both ? [{ type: "boolean" }] : [], ...kept.length > 0 ? [kept.length === 1 ? { const: kept[0] } : { enum: kept }] : [], ...parts.filter((part) => literal(part) === undefined).map((part) => schemaOf(part, next))];
    return schemas.length === 1 ? schemas[0] : { anyOf: schemas };
  }
  if (checker.isArrayType(type)) return { type: "array", items: schemaOf(checker.getTypeArguments(type)[0], next) };
  const properties = {};
  const required = [];
  for (const property of checker.getPropertiesOfType(type)) {
    const said = ts.displayPartsToString(property.getDocumentationComment(checker)).trim();
    properties[property.name] = { ...schemaOf(checker.getTypeOfSymbol(property), next), ...said === "" ? {} : { description: said } };
    if (!(property.flags & ts.SymbolFlags.Optional)) required.push(property.name);
  }
  const index = checker.getIndexInfosOfType(type)[0];
  const rest = index === undefined ? {} : schemaOf(index.type, next);
  return { type: "object", ...required.length > 0 ? { required } : {}, properties, ...Object.keys(rest).length > 0 ? { additionalProperties: rest } : {} };
};

const lines = checker.getPropertiesOfType(checker.getTypeAtLocation(map.name)).map((entry) => {
  const schema = schemaOf(checker.getTypeOfSymbol(entry), []);
  if (entry.name === "enclavis.room_wake commit") {
    // parseRoomWakeChange requires exact keys on every variant.
    for (const variant of schema.anyOf) {
      variant.additionalProperties = false;
      const fields = variant.properties;
      if (fields.agentKey) fields.agentKey.pattern = "^[A-Za-z0-9._:-]{1,128}$";
      if (fields.projectId) fields.projectId.pattern = "^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$";
      if (fields.folder) Object.assign(fields.folder, { minLength: 1, maxLength: 4096 });
      if (fields.audience) fields.audience.pattern = fields.remove ? "^account:[A-Za-z0-9._:@-]{1,128}$" : "^(teammates|own|account:[A-Za-z0-9._:@-]{1,128})$";
      if (fields.proposalId) fields.proposalId.pattern = "^[a-f0-9-]{36}$";
      if (fields.landingId) fields.landingId.pattern = "^[a-f0-9-]{36}$";
      if (fields.publish) {
        fields.publish.pattern = "^enclavis/wake/[a-f0-9]{10}$";
        fields.review.pattern = "^[a-f0-9]{64}$";
      }
      const recovery = fields.abandonLanding ?? fields.abandonProposal;
      if (recovery) {
        recovery.pattern = "^[a-f0-9-]{36}$";
        fields.resultCommit.pattern = "^[a-f0-9]{40}$";
      }
    }
  }
  return `  ${JSON.stringify(entry.name)}: ${JSON.stringify(schema)},`;
});
writeFileSync(join(folder, "control-input-schemas.ts"), [
  "/* Written by scripts/generate-control-inputs.mjs from the types in control-inputs.ts. Do not edit. */",
  "import type { Schema } from \"./control-openapi.js\";",
  "",
  "export const CONTROL_INPUT_SCHEMAS: { readonly [key: string]: Schema } = {",
  ...lines,
  "};",
  "",
].join("\n"));
