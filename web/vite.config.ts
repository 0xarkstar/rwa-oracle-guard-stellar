import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  // Only these folders outside web/ are served. The repository root holds .keys/.
  server: { fs: { allow: [".", "../deployments", "../runs", "../shared"] } },
});
