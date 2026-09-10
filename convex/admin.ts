import { v } from "convex/values";
import { internalQuery } from "./_generated/server";

// CLI-only sanity check that never prints budget contents:
//   npx convex run admin:budgetStats --prod
export const budgetStats = internalQuery({
  args: {},
  returns: v.object({
    budgets: v.array(
      v.object({ email: v.string(), updatedAt: v.string(), bytes: v.number(), months: v.array(v.string()) }),
    ),
    sessions: v.number(),
  }),
  handler: async (ctx) => {
    const rows = await ctx.db.query("budgets").take(100);
    const sessions = (await ctx.db.query("sessions").take(1000)).length;
    const budgets = rows.map((r) => {
      let months: string[] = [];
      try { months = Object.keys(JSON.parse(r.data).months || {}).sort(); } catch {}
      return { email: r.email, updatedAt: new Date(r.updatedAt).toISOString(), bytes: r.data.length, months };
    });
    return { budgets, sessions };
  },
});
