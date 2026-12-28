/**
 * Bundles the sandbox custom tools run in (tools/custom/sandbox/worker.ts, with QuickJS inside) into
 * one file. Used by the VS Code and JetBrains builds and by the tests.
 */
const path = require("path");

const SANDBOX_FILE = "customToolSandbox.js"; // the name sandbox.ts looks for

async function buildToolSandbox(outDir) {
  const outfile = path.join(outDir, SANDBOX_FILE);
  await require("esbuild").build({
    entryPoints: [path.join(__dirname, "../tools/custom/sandbox/worker.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    minify: true,
    logLevel: "error",
  });
  return outfile;
}

module.exports = { buildToolSandbox, SANDBOX_FILE };

// node buildToolSandbox.cjs <directory>
if (require.main === module) void buildToolSandbox(process.argv[2]);
