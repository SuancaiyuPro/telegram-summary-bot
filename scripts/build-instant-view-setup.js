import { build } from "esbuild";

await build({
  entryPoints: ["src/setup/authorize.js"],
  outfile: ".wrangler/instant-view-setup.txt",
  bundle: true,
  minify: true,
  charset: "utf8",
  format: "iife",
  platform: "browser",
  legalComments: "eof",
  loader: { ".wasm": "binary" },
});
