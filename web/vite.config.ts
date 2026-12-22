import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  // The Stellar SDK alone is about 600 kB before compression.
  // The notices of the bundled packages are published with the page and linked in its footer.
  build: { chunkSizeWarningLimit: 800, license: { fileName: "licenses.md" } },
  // Only these folders outside web/ are served. The repository root holds .keys/.
  server: { fs: { allow: [".", "../deployments", "../runs", "../shared"] } },
});
