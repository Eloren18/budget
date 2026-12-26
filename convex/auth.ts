import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import {
  ADMIN_EMAIL,
  OTP_DAILY_CAP,
  OTP_GLOBAL_DAILY_CAP,
  OTP_RESEND_COOLDOWN_MS,
  OTP_TTL_MS,
  SESSION_MAX_AGE_MS,
  isEmail,
  norm,
  randomToken,
  sessionOf,
  sha256Hex,
} from "./lib";

/* ===== sign-in: email a 6-digit code (invite-only, throttled) ===== */

export const requestCode = action({
  args: { email: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.email.length > 400) throw new ConvexError("Enter a valid email address.");
    const email = norm(args.email);
    if (!isEmail(email)) throw new ConvexError("Enter a valid email address.");
    const allowed = await ctx.runQuery(internal.auth.checkAllowed, { email });
    // Uninvited addresses get the same outward result as invited ones, so the
    // response never reveals who is on the access list. The real reason is logged.
    if (!allowed) {
      console.log("requestCode ignored — not on the access list:", email);
      return null;
    }

    // 6-digit code from a CSPRNG (rejection sampling — no modulo bias).
    const a = new Uint32Array(1);
    let n: number;
    do {
      crypto.getRandomValues(a);
      n = a[0];
    } while (n >= 4_294_800_000); // largest multiple of 900000 that fits in 32 bits
    const code = String(100000 + (n % 900000));
    const codeHash = await sha256Hex(email + ":" + code);
    await ctx.runMutation(internal.auth.storeCode, { email, codeHash }); // throws when throttled

    let sent = false;
    let detail = "";
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        },
        body: JSON.stringify({
          // Set RESEND_FROM (an address on a domain verified in Resend) to send to
          // invited addresses; the resend.dev test sender only reaches the owner.
          from: process.env.RESEND_FROM || "Budget <onboarding@resend.dev>",
          to: [email],
          subject: `${code} is your Budget sign-in code`,
          text: `Your sign-in code is ${code}\n\nIt expires in 10 minutes. If you didn't request it, you can ignore this email.`,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      sent = r.ok;
      if (!r.ok) detail = r.status + " " + (await r.text());
    } catch (e) {
      detail = String(e);
    }
    if (!sent) {
      console.error("Resend error", detail);
      // A code that never went out must not burn the cooldown or the daily cap.
      await ctx.runMutation(internal.auth.discardCode, { email, codeHash });
      throw new ConvexError("Couldn't send the email — try again in a minute.");
    }
    return null;
  },
});

export const checkAllowed = internalQuery({
  args: { email: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { email }) => {
    if (email === ADMIN_EMAIL) return true;
    const row = await ctx.db
      .query("access")
      .withIndex("by_email", (q) => q.eq("email", email))
      .first();
    return !!row;
  },
});

export const storeCode = internalMutation({
  args: { email: v.string(), codeHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { email, codeHash }) => {
    const now = Date.now();
    const existing = await ctx.db
      .query("otps")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    const recent = existing.filter((o) => now - o.sentAt < 24 * 60 * 60 * 1000);
    if (recent.some((o) => now - o.sentAt < OTP_RESEND_COOLDOWN_MS))
      throw new ConvexError("A code was just sent — check your inbox (and spam) first.");
    if (recent.length >= OTP_DAILY_CAP)
      throw new ConvexError("Too many codes requested today — try again tomorrow.");
    // One ceiling for all addresses together, so nobody can use the app to send mail in bulk.
    const all = await ctx.db.query("otps").take(500);
    if (all.filter((o) => now - o.sentAt < 24 * 60 * 60 * 1000).length >= OTP_GLOBAL_DAILY_CAP)
      throw new ConvexError("Too many codes requested today — try again tomorrow.");
    // Prune rows older than the 24h counting window.
    for (const o of existing) if (now - o.sentAt >= 24 * 60 * 60 * 1000) await ctx.db.delete(o._id);
    await ctx.db.insert("otps", { email, codeHash, expiresAt: now + OTP_TTL_MS, attempts: 0, sentAt: now });
    return null;
  },
});

// Removes a code whose email never went out, refunding the cooldown and daily cap.
export const discardCode = internalMutation({
  args: { email: v.string(), codeHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { email, codeHash }) => {
    const rows = await ctx.db
      .query("otps")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    for (const o of rows) if (o.codeHash === codeHash) await ctx.db.delete(o._id);
    return null;
  },
});

/* ===== verify the code → session token ===== */

export const verifyCode = action({
  args: { email: v.string(), code: v.string() },
  returns: v.object({ token: v.string(), email: v.string() }),
  handler: async (ctx, args): Promise<{ token: string; email: string }> => {
    const email = args.email.length > 400 ? "" : norm(args.email);
    const code = args.code.length > 20 ? "" : args.code.trim();
    // Malformed input gets the same answer as a wrong code, without touching the database.
    if (!isEmail(email) || !/^\d{6}$/.test(code)) throw new ConvexError("That code didn't work — check it and try again.");
    const codeHash = await sha256Hex(email + ":" + code);
    const token = randomToken();
    await ctx.runMutation(internal.auth.consumeCode, { email, codeHash, token }); // throws on mismatch
    return { token, email };
  },
});

export const consumeCode = internalMutation({
  args: { email: v.string(), codeHash: v.string(), token: v.string() },
  returns: v.null(),
  handler: async (ctx, { email, codeHash, token }) => {
    // Re-check the invite list — access may have been revoked while the code was pending.
    const stillAllowed =
      email === ADMIN_EMAIL ||
      !!(await ctx.db
        .query("access")
        .withIndex("by_email", (q) => q.eq("email", email))
        .first());
    // Same answer as a wrong code, so guessing here can't reveal who is on the access list.
    if (!stillAllowed) throw new ConvexError("That code didn't work — check it and try again.");
    const otp = await ctx.db
      .query("otps")
      .withIndex("by_email", (q) => q.eq("email", email))
      .order("desc")
      .first(); // newest code wins
    // Same message as a wrong code, so probing an address can't reveal whether a code is pending.
    if (!otp) throw new ConvexError("That code didn't work — check it and try again.");
    if (Date.now() > otp.expiresAt) {
      await ctx.db.delete(otp._id);
      throw new ConvexError("That code expired — request a new one.");
    }
    if (otp.attempts >= 5) {
      await ctx.db.delete(otp._id);
      throw new ConvexError("Too many wrong tries — request a new code.");
    }
    if (otp.codeHash !== codeHash) {
      await ctx.db.patch(otp._id, { attempts: otp.attempts + 1 });
      throw new ConvexError("That code didn't work — check it and try again.");
    }
    await ctx.db.delete(otp._id);
    await ctx.db.insert("sessions", { token, email, createdAt: Date.now() });
    // Keep at most 10 sessions per user (drop the oldest).
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    if (sessions.length > 10) {
      sessions.sort((x, y) => x.createdAt - y.createdAt);
      for (const s of sessions.slice(0, sessions.length - 10)) await ctx.db.delete(s._id);
    }
    return null;
  },
});

/* ===== session state ===== */

// Who am I? Null when the token is missing/expired/revoked.
export const me = query({
  args: { token: v.string() },
  returns: v.union(v.null(), v.object({ email: v.string(), isAdmin: v.boolean() })),
  handler: async (ctx, { token }) => {
    const s = await sessionOf(ctx, token);
    return s ? { email: s.email, isAdmin: s.email === ADMIN_EMAIL } : null;
  },
});

export const signOut = mutation({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, { token }) => {
    const s = await ctx.db
      .query("sessions")
      .withIndex("by_token", (q) => q.eq("token", token))
      .first();
    if (s) await ctx.db.delete(s._id);
    return null;
  },
});

/* ===== housekeeping (runs from crons.ts) ===== */

// Physically drop expired rows. Deleting a session row also reactively signs out
// any device still holding a live subscription on it — read-time expiry alone can't.
export const cleanup = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    for await (const s of ctx.db.query("sessions")) {
      if (now - s.createdAt > SESSION_MAX_AGE_MS) await ctx.db.delete(s._id);
    }
    for await (const o of ctx.db.query("otps")) {
      if (now > o.expiresAt) await ctx.db.delete(o._id);
    }
    return null;
  },
});
