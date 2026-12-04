/**
 * A Swagger 2.0 description in OpenAPI 3.0 form, so one reader serves both.
 * It covers what a call needs: servers from schemes, host and basePath,
 * parameters, a body parameter and form fields as a request body, and
 * definitions as component schemas. Anything else stays as it was.
 */
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const strings = (value: unknown): readonly string[] | undefined => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
const methods = ["get", "put", "post", "delete", "patch", "head", "options"];
const schemaKeys = ["type", "format", "items", "enum", "default", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "pattern", "minItems", "maxItems", "uniqueItems", "multipleOf", "description"];

/* Every local reference moves to where OpenAPI 3 keeps the same thing. */
const moved = (value: unknown, depth = 0): unknown => {
  if (depth > 64) return value;
  if (Array.isArray(value)) return value.map((item) => moved(item, depth + 1));
  const object = record(value);
  if (object === undefined) return value;
  return Object.fromEntries(Object.entries(object).map(([key, member]) => [key, key === "$ref" && typeof member === "string"
    ? member.replace(/^#\/definitions\//, "#/components/schemas/").replace(/^#\/parameters\//, "#/components/parameters/")
    : moved(member, depth + 1)]));
};

const fieldSchema = (parameter: Record<string, unknown>): Record<string, unknown> => {
  if (parameter.type === "file") return { type: "string", format: "binary", ...(typeof parameter.description === "string" ? { description: parameter.description } : {}) };
  return Object.fromEntries(schemaKeys.filter((key) => parameter[key] !== undefined).map((key) => [key, key === "items" && record(parameter.items)?.type === "file" ? { type: "string", format: "binary" } : parameter[key]]));
};

export const fromSwagger2 = (document: Record<string, unknown>, source: string): Record<string, unknown> => {
  const shared = record(document.parameters) ?? {};
  const resolve = (value: unknown): Record<string, unknown> | undefined => {
    const entry = record(value);
    const reference = typeof entry?.$ref === "string" ? entry.$ref : undefined;
    if (reference === undefined) return entry;
    return reference.startsWith("#/parameters/") ? record(shared[reference.slice(13).replaceAll("~1", "/").replaceAll("~0", "~")]) : undefined;
  };
  const sourceScheme = new URL(source).protocol.slice(0, -1);
  const schemes = strings(document.schemes) ?? [sourceScheme];
  const ordered = [...schemes].sort((one, two) => Number(two === "https") - Number(one === "https"));
  const base = typeof document.basePath === "string" ? document.basePath.replace(/\/$/, "") : "";
  const servers = typeof document.host === "string" ? ordered.map((scheme) => ({ url: `${scheme}://${document.host}${base}` })) : [{ url: base.length === 0 ? "/" : base }];
  const consumesAll = strings(document.consumes) ?? ["application/json"];
  const paths: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(record(document.paths) ?? {})) {
    const item = record(value);
    if (item === undefined) { paths[path] = value; continue; }
    const shape = (raw: readonly unknown[], consumes: readonly string[]) => {
      const parameters: unknown[] = [];
      let body: Record<string, unknown> | undefined;
      const form: Record<string, Record<string, unknown>> = {};
      const formRequired: string[] = [];
      for (const each of raw) {
        const parameter = resolve(each);
        if (parameter === undefined) { parameters.push(each); continue; }
        if (parameter.in === "body") { body = { required: parameter.required === true, content: Object.fromEntries(consumes.map((type) => [type, { schema: parameter.schema ?? {} }])) }; continue; }
        if (parameter.in === "formData" && typeof parameter.name === "string") { form[parameter.name] = fieldSchema(parameter); if (parameter.required === true) formRequired.push(parameter.name); continue; }
        const { type: _type, format: _format, items: _items, enum: _enum, default: _default, collectionFormat: _collection, ...rest } = parameter;
        parameters.push({ ...rest, schema: fieldSchema(parameter) });
      }
      if (body === undefined && Object.keys(form).length > 0) {
        const multipart = consumes.includes("multipart/form-data") || Object.values(form).some((field) => field.format === "binary" || record(field.items)?.format === "binary");
        body = { required: formRequired.length > 0, content: { [multipart ? "multipart/form-data" : "application/x-www-form-urlencoded"]: { schema: { type: "object", properties: form, ...(formRequired.length === 0 ? {} : { required: formRequired }) } } } };
      }
      return { parameters, body };
    };
    paths[path] = Object.fromEntries(Object.entries(item).filter(([key]) => key !== "parameters").map(([key, member]) => {
      const operation = record(member);
      if (!methods.includes(key) || operation === undefined) return [key, member];
      // The body and form fields an operation inherits from its path are part of its own body.
      const shaped = shape([...list(item.parameters), ...list(operation.parameters)], strings(operation.consumes) ?? consumesAll);
      const { parameters: _parameters, consumes: _consumes, produces: _produces, ...rest } = operation;
      return [key, { ...rest, parameters: shaped.parameters, ...(shaped.body === undefined ? {} : { requestBody: shaped.body }) }];
    }));
  }
  return moved({ openapi: "3.0.3", info: document.info, servers, paths, components: { schemas: record(document.definitions) ?? {} } }) as Record<string, unknown>;
};
