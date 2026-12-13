// The one Vercel function, behind /api/* (scripts/build-vercel.mjs).
import { nodeHandler } from "./app.ts";
import { connect } from "./database.ts";

export default nodeHandler({ query: connect(process.env.ARRANGE_SITE_DATABASE_URL) });
