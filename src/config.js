// Shared guardian policy config from environment (buyer + MCP server).
export function guardianConfigFromEnv(env = process.env, targetUrl = null) {
  const endpointBudgets = env.ENDPOINT_BUDGETS
    ? JSON.parse(env.ENDPOINT_BUDGETS)
    : env.ENDPOINT_BUDGET_USDC && targetUrl
      ? { [new URL(targetUrl).host]: Number(env.ENDPOINT_BUDGET_USDC) }
      : {};
  const anomaly = {};
  if (env.ANOMALY_PRICE_SPIKE_FACTOR) anomaly.priceSpikeFactor = Number(env.ANOMALY_PRICE_SPIKE_FACTOR);
  if (env.ANOMALY_VELOCITY_MAX_USDC) anomaly.velocityMaxUsdc = Number(env.ANOMALY_VELOCITY_MAX_USDC);
  if (env.ANOMALY_VELOCITY_WINDOW_MINUTES) anomaly.velocityWindowMinutes = Number(env.ANOMALY_VELOCITY_WINDOW_MINUTES);
  if (env.QUARANTINE_NEW_ENDPOINTS === "1") anomaly.quarantineNewEndpoints = true;
  if (env.QUARANTINE_NEW_PAYEES === "1") anomaly.quarantineNewPayees = true;
  return {
    anomaly: Object.keys(anomaly).length ? anomaly : null,
    dailyBudgetUsdc: Number(env.DAILY_BUDGET_USDC ?? "0.05"),
    allowlist: (env.ALLOWLIST ?? "localhost:3001").split(",").map((s) => s.trim()).filter(Boolean),
    endpointBudgets,
    approvalThresholdUsdc: env.APPROVAL_THRESHOLD_USDC ? Number(env.APPROVAL_THRESHOLD_USDC) : null,
  };
}
