// Bundles src/index.ts into <name>.js the way Sunbird bundles its own plugins: one IIFE for
// ES2023, opened by the `// @` lines Sunbird reads from manifest.ts.
import { build } from "esbuild";
import { readFileSync } from "node:fs";

const { name } = JSON.parse(readFileSync("package.json", "utf8"));
const { default: manifest } = await import("./manifest.ts");
const banner = [
  `// @description ${manifest.description}`,
  `// @version ${manifest.version}`,
  `// @author ${manifest.author}`,
  manifest.minSunbird && `// @min-sunbird ${manifest.minSunbird}`,
  manifest.permissions?.length > 0 && `// @permissions ${manifest.permissions.join(" ")}`,
]
  .filter(Boolean)
  .join("\n");

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "iife",
  target: "es2023",
  logLevel: "warning",
  banner: { js: banner },
  outfile: `${name}.js`,
});
console.log(`built ${name}.js`);
