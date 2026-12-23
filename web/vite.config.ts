import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  // The Stellar SDK is most of it. The whole script is about 200 kB compressed.
  // The notices of the bundled packages are published with the page and linked in its footer.
  build: { chunkSizeWarningLimit: 1000, license: { fileName: "licenses.md" } },
  // Only these folders outside web/ are served. The repository root holds .keys/.
  server: { fs: { allow: [".", "../deployments", "../runs", "../shared"] } },
});
