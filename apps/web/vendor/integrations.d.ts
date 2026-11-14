/** Shapes for the vendored service registry. The data is carried whole from
 *  integrations.sh, so it is described here rather than rewritten. */
export type ServiceCounts = [mcp: number, openapi: number, graphql: number, cli: number];
export type ServiceRow = [
  name: string,
  address: string,
  counts: ServiceCounts,
  mark: string | null,
  hint: string,
  aisle: number,
  door?: [protocol: "mcp" | "openapi-3.0" | "openapi-3.1" | "graphql", address: string, reaches?: string],
];
export declare const AISLES: string[];
export declare const SERVICES: ServiceRow[];
