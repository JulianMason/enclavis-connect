// Both generic readers require a known tool address. CASE keeps malformed
// historical JSON away from json_extract; unknown schemas stay private.
export const toolResult = `i.model_attempt_format = 'legacy' AND i.route_id IS NULL
  AND CASE WHEN json_valid(i.resource_address) THEN coalesce(json_extract(i.resource_address, '$.schema')
    IN ('ResourceAddressV1', 'ConductorAddressV1', 'ConductorCallbackAddressV1', 'HarnessToolAddressV1'), 0) ELSE 0 END`;
