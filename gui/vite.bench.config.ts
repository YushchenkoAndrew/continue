import react from "@vitejs/plugin-react-swc";
import { resolve } from "path";
import tailwindcss from "tailwindcss";
import { defineConfig } from "vite";

// Builds the rendering benchmark page (gui/bench) with the same plugins as the extension's GUI.
//   npx vite build -c vite.bench.config.ts   ->  gui/dist-bench/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    // React's profiling build, so <Profiler> reports render times in a production build
    alias: [
      { find: /^react-dom$/, replacement: "react-dom/profiling" },
      { find: /^react-dom\/client$/, replacement: "react-dom/profiling" },
    ],
  },
  root: resolve(__dirname, "bench"),
  publicDir: resolve(__dirname, "public"),
  build: {
    outDir: resolve(__dirname, "dist-bench"),
    emptyOutDir: true,
    sourcemap: false,
    minify: true,
  },
});
