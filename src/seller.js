// Local entrypoint. On Vercel, api/index.js serves the same app serverless.
import app, { PORT, PRICE, NETWORK, PAY_TO } from "./app.js";

app.listen(PORT, () => {
  console.log(`Seller listening on http://localhost:${PORT}`);
  console.log(`Paid endpoints: GET /api/premium-signal (x402), GET /api/premium-signal-mpp (MPP) — ${PRICE} on ${NETWORK}, payTo ${PAY_TO}`);
  console.log(`Dashboard: http://localhost:${PORT}/`);
});
