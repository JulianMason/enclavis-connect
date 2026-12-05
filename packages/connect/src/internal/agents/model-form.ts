/* A model call sent as a form upload, as OpenAI's transcription and image edit endpoints take one.
   Its text fields are read to route it; its parts go upstream as they came, with the model renamed. */
import type { WireObject } from "./wire-value.js";

export interface ModelFormV1 { readonly bytes: Buffer; readonly data: FormData }

/** The form and its text fields, or undefined when the bytes are not a form. A stream asked for in a field counts as asked. */
export const readModelForm = async (bytes: Buffer, type: string): Promise<{ readonly asked: WireObject; readonly form: ModelFormV1 } | undefined> => {
  let data: FormData;
  try { data = await new Response(new Uint8Array(bytes), { headers: { "content-type": type } }).formData(); } catch { return undefined; }
  const asked: Record<string, string | boolean> = {};
  for (const [name, value] of data) if (typeof value === "string" && !(name in asked)) asked[name] = name === "stream" ? value === "true" : value;
  return { asked, form: { bytes, data } };
};

/** The form as it goes upstream, naming the upstream's model. */
export const modelFormFor = async (form: ModelFormV1, model: string): Promise<{ readonly type: string; readonly bytes: Buffer }> => {
  const data = new FormData();
  for (const [name, value] of form.data) data.append(name, value);
  data.set("model", model);
  const sent = new Response(data);
  return { type: sent.headers.get("content-type")!, bytes: Buffer.from(await sent.arrayBuffer()) };
};
