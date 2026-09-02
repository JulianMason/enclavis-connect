const STATUS_ACTION = JSON.stringify({
  schema: "connect.control.v1",
  actionId: "product.status",
  operation: "query",
  input: {},
});

export const productStatus = ({ requestText, socketPath, label, timeoutMs }) => {
  return requestText({
    label,
    timeoutMs,
    requestOptions: {
      socketPath,
      path: "/v1/control/action",
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(STATUS_ACTION) },
    },
    body: STATUS_ACTION,
  });
};
