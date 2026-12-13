// The static site, plus the server part (server/app.ts) inside `npm run dev`. Its settings come from .env.local there;
// with SIGNIN_DEV=on the developer sign-in needs no Google and no central sign-in.
import { defineConfig, loadEnv, type Plugin } from "vite";
import { nodeHandler } from "./server/app.ts";
import { connect } from "./server/database.ts";

const api = (env: NodeJS.ProcessEnv): Plugin => ({
  name: "resourcegraph-api",
  configureServer(server) {
    const handle = nodeHandler({ env, query: connect(env.ARRANGE_SITE_DATABASE_URL) });
    server.middlewares.use((req, res, next) => (req.url?.startsWith("/api/") ? void handle(req, res) : next()));
  },
});

export default defineConfig(({ mode }) => ({
  plugins: [api({ ...loadEnv(mode, process.cwd(), ""), ...process.env })],
  server: { port: 5291, strictPort: true },
  build: { target: "es2022", outDir: "dist", chunkSizeWarningLimit: 900 },
}));
