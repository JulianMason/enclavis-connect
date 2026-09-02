const valueTag = (value) => Object.prototype.toString.call(value);
const isText = (value) => valueTag(value) === "[object String]";
export const isJsonRecord = (value) => value !== null && !Array.isArray(value) && valueTag(value) === "[object Object]";
const isArtifactId = (value) => isText(value) && /^[0-9a-f-]{36}$/.test(value);
const isDigest = (value) => isText(value) && /^[0-9a-f]{64}$/.test(value);
const isArtifactIdList = (value) => Array.isArray(value) && value.every(isArtifactId);
const validMcpAppUrl = (value) => /^http:\/\/127\.0\.0\.1:\d+\/v1\/apps\/[A-Za-z0-9_-]{43}$/.test(value);

export const mcpAppReadRequest = (value) => {
  if (!isJsonRecord(value) || value.schema !== "EnclavisMcpAppBridgeV1" || value.operation !== "read_artifact" || !isText(value.requestId) || value.requestId.length === 0 || value.requestId.length > 128 || !isArtifactId(value.artifactId)) return undefined;
  return { requestId: value.requestId, artifactId: value.artifactId };
};

export const validMcpAppArtifact = (value, artifactId) => isJsonRecord(value) && value.schema === "McpAppArtifactReadV1" && value.artifactId === artifactId && isDigest(value.sha256) && isText(value.mediaType) && isText(value.contentBase64);

export const validMcpApp = (value, artifactId) => isJsonRecord(value) && value.schema === "McpAppOpenV1" && value.artifactId === artifactId && isDigest(value.sha256) && isArtifactIdList(value.declaredArtifactIds) && isText(value.bridgeToken) && /^[A-Za-z0-9_-]{43}$/.test(value.bridgeToken) && isText(value.url) && validMcpAppUrl(value.url);
