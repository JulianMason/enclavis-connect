const STATUS_ACTION = JSON.stringify({
  schema: "connect.control.v1",
  actionId: "product.status",
  operation: "query",
  input: {},
});

export const controlRequest = ({ requestText, socketPath, label, path, method = "GET", body }) => {
  const status = path === "/v1/control/status";
  const requestPath = status ? "/v1/control/action" : path;
  const requestMethod = status ? "POST" : method;
  const requestBody = status ? STATUS_ACTION : body;
  return requestText({
    label,
    timeoutMs: 2_000,
    requestOptions: {
      socketPath,
      path: requestPath,
      method: requestMethod,
      headers: requestBody === undefined ? undefined : { "content-type": "application/json", "content-length": Buffer.byteLength(requestBody) },
    },
    body: requestBody,
  });
};
