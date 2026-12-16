// Shared guardian policy config from environment (buyer + MCP server).
export function guardianConfigFromEnv(env = process.env, targetUrl = null) {
  const endpointBudgets = env.ENDPOINT_BUDGETS
    ? JSON.parse(env.ENDPOINT_BUDGETS)
    : env.ENDPOINT_BUDGET_USDC && targetUrl
      ? { [new URL(targetUrl).host]: Number(env.ENDPOINT_BUDGET_USDC) }
      : {};
  return {
    dailyBudgetUsdc: Number(env.DAILY_BUDGET_USDC ?? "0.05"),
    allowlist: (env.ALLOWLIST ?? "localhost:3001").split(",").map((s) => s.trim()).filter(Boolean),
    endpointBudgets,
    approvalThresholdUsdc: env.APPROVAL_THRESHOLD_USDC ? Number(env.APPROVAL_THRESHOLD_USDC) : null,
  };
}
