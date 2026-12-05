import { randomUUID } from "node:crypto";

/**
 * The request body kinds an OpenAPI operation may take, and how each is sent.
 * A small file may travel in the input as base64 text, the way Executor takes
 * it. A larger one is named by an artifact the caller can already read, so its
 * bytes never pass through the tool input; the whole upload is still bounded.
 */
export type BodyMedia = "json" | "form" | "multipart";
/** Reads one artifact for this call, or undefined when it is gone or this caller may not read artifacts. */
export type ArtifactReader = (artifactId: string) => { readonly bytes: Buffer; readonly mediaType: string } | undefined;
/** The most file bytes one call sends, the same as the largest request Connect itself accepts. */
export const maximumUploadBytes = 32 * 1024 * 1024;

const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const jsonMedia = (type: string): boolean => type === "application/json" || /^application\/[^;]*\+json$/.test(type);

/** The media type Connect sends for a body: JSON first, then a form, then multipart. */
export const bodyMediaOf = (content: Record<string, unknown> | undefined): { readonly media: BodyMedia; readonly entry: Record<string, unknown> } | undefined => {
  if (content === undefined) return undefined;
  const types = Object.keys(content).map((type) => [type.split(";")[0]!.trim().toLowerCase(), type] as const);
  const pick = (test: (type: string) => boolean) => types.find(([type]) => test(type))?.[1];
  const json = pick(jsonMedia);
  const form = pick((type) => type === "application/x-www-form-urlencoded");
  const multipart = pick((type) => type === "multipart/form-data");
  const chosen = json !== undefined ? ["json", json] as const : form !== undefined ? ["form", form] as const : multipart !== undefined ? ["multipart", multipart] as const : undefined;
  const entry = chosen === undefined ? undefined : record(content[chosen[1]]);
  return chosen === undefined || entry === undefined ? undefined : { media: chosen[0], entry };
};

const isFileSchema = (schema: Record<string, unknown> | undefined): boolean =>
  schema !== undefined && ((schema.type === "string" && schema.format === "binary") || (typeof schema.contentMediaType === "string" && schema.contentEncoding === undefined));
const fileText = { anyOf: [
  { type: "string", contentEncoding: "base64", description: "The file's bytes in base64, for a small file. Connect sends the bytes, named after this field." },
  { type: "object", required: ["artifactId"], additionalProperties: false, properties: { artifactId: { type: "string", description: "An artifact you made with artifact_create. Connect sends its bytes, up to 32 MiB for the whole call." } } },
] };

/**
 * The fields of a multipart body that carry files, and the body schema with
 * each file field asked for as base64 text. Only top level fields count, which
 * is where OpenAPI's own encoding rules apply.
 */
export const multipartFiles = (schema: Record<string, unknown>, defs: Record<string, unknown>): { readonly files: readonly string[]; readonly schema: Record<string, unknown> } => {
  const reference = typeof schema.$ref === "string" && schema.$ref.startsWith("#/$defs/") ? schema.$ref.slice(8) : undefined;
  const object = reference === undefined ? schema : record(defs[reference]);
  const properties = record(object?.properties);
  if (properties === undefined) return { files: [], schema };
  const files: string[] = [];
  const changed = Object.fromEntries(Object.entries(properties).map(([name, value]) => {
    const property = record(value);
    if (isFileSchema(property)) { files.push(name); return [name, fileText]; }
    if (property?.type === "array" && isFileSchema(record(property.items))) { files.push(name); return [name, { ...property, items: fileText }]; }
    return [name, value];
  }));
  if (files.length === 0) return { files, schema };
  const { $ref: _reference, ...rest } = schema;
  return { files, schema: { ...rest, ...(reference === undefined ? {} : object), properties: changed } };
};

const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const asText = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value);
/* A field name goes into a quoted header value, so a quote or a line break in it is escaped as browsers do. */
const quoted = (name: string): string => name.replaceAll("\"", "%22").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const partType = (type: string): string => /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream";

/** The body to send and its content type, or why the input cannot be one. */
export const encodeBody = (media: BodyMedia, body: unknown, files: readonly string[], readArtifact?: ArtifactReader): { readonly body: string | Buffer; readonly type: string } | { readonly refused: string } => {
  if (media === "json") return { body: JSON.stringify(body), type: "application/json" };
  const fields = record(body);
  if (fields === undefined) return { refused: "The OpenAPI operation takes a form, so body must be an object of its fields." };
  const pairs = Object.entries(fields).flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).filter((item) => item !== undefined && item !== null).map((item) => [name, item] as const));
  if (media === "form") return { body: new URLSearchParams(pairs.map(([name, value]) => [name, asText(value)])).toString(), type: "application/x-www-form-urlencoded" };
  const boundary = `EnclavisConnect${randomUUID().replaceAll("-", "")}`;
  const parts: Buffer[] = [];
  let uploaded = 0;
  for (const [name, value] of pairs) {
    const isFile = files.includes(name);
    const reference = isFile ? record(value) : undefined;
    let file: { readonly bytes: Buffer; readonly mediaType: string } | undefined;
    if (reference !== undefined) {
      if (typeof reference.artifactId !== "string") return { refused: `The OpenAPI operation takes a file in field ${name}. Name an artifact as { artifactId }, or send the bytes as base64 text.` };
      if (readArtifact === undefined) return { refused: `Only an agent on this Mac can send a saved artifact as a file. Send the bytes for field ${name} as base64 text.` };
      file = readArtifact(reference.artifactId);
      if (file === undefined) return { refused: `The artifact named in field ${name} is not available. It may have been deleted.` };
    } else if (isFile) {
      if (typeof value !== "string" || !base64.test(value)) return { refused: `The OpenAPI operation takes a file in field ${name}. Send its bytes as base64 text, or name an artifact as { artifactId }.` };
      file = { bytes: Buffer.from(value, "base64"), mediaType: "application/octet-stream" };
    }
    uploaded += file?.bytes.byteLength ?? 0;
    if (uploaded > maximumUploadBytes) return { refused: "The files in this call come to more than 32 MiB, the most Connect sends in one call." };
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(name)}"${file !== undefined ? `; filename="${quoted(name)}"\r\nContent-Type: ${partType(file.mediaType)}` : typeof value === "object" ? "\r\nContent-Type: application/json" : ""}\r\n\r\n`;
    parts.push(Buffer.from(head), file?.bytes ?? Buffer.from(asText(value)), Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
};
