/**
 * CLI-assisted password reset (Phase 4 default; no email provider yet).
 * Operator-only: requires shell access + DATABASE_URL. Never exposed via HTTP.
 *
 *   # 1. Issue a single-use token (30 min) — prints it ONCE for the operator
 *   #    to hand to the account owner through a trusted channel:
 *   DATABASE_URL=... node apps/api/dist/reset-password-cli.js issue user@example.com
 *   # 2. Owner redeems it (or operator does with owner present):
 *   DATABASE_URL=... node apps/api/dist/reset-password-cli.js redeem <token> '<new-password-12+>'
 * Redeem revokes ALL sessions for the account. Tokens are stored SHA-256 hashed.
 */
import { createStore } from "./store.js";
import { hashPassword, hashToken, newSessionToken } from "./crypto.js";

const [cmd, arg1, arg2] = process.argv.slice(2);
const store = createStore();
try {
  if (cmd === "issue" && arg1) {
    const user = await store.getUserByEmail(arg1.toLowerCase());
    // Generic output shape whether or not the account exists.
    if (user) {
      const token = newSessionToken();
      await store.createPasswordReset(user.id, hashToken(token), new Date(Date.now() + 30 * 60_000));
      await store.audit(user.id, "auth.password_reset.issued", { reason: "cli" });
      console.log(token);
    } else {
      console.log("If the account exists, a reset token was issued.");
    }
  } else if (cmd === "redeem" && arg1 && arg2) {
    if (arg2.length < 12 || arg2.length > 128) throw new Error("password must be 12-128 chars");
    const userId = await store.consumePasswordReset(hashToken(arg1), hashPassword(arg2));
    if (!userId) throw new Error("invalid or expired reset token");
    await store.audit(userId, "auth.password_reset", { reason: "cli" });
    console.log("Password reset complete; all sessions revoked.");
  } else {
    console.error("Usage: reset-password-cli.js issue <email> | redeem <token> <new-password>");
    process.exitCode = 2;
  }
} finally {
  await store.close();
}
