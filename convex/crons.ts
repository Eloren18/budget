import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Expiry is otherwise only enforced at read time; this makes it physical (and reactive).
crons.cron("cleanup expired sessions and codes", "0 4 * * *", internal.auth.cleanup, {});

export default crons;
