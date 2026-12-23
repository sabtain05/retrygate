import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const tscPath = resolve(root, "node_modules", "typescript", "bin", "tsc");
const checkOnly = process.argv.includes("--check");

function runTsc(args) {
  execFileSync(process.execPath, [tscPath, ...args], {
    cwd: root,
    stdio: "inherit"
  });
}

if (checkOnly) {
  runTsc(["-p", "tsconfig.json", "--noEmit"]);
  process.exit(0);
}

rmSync(resolve(root, "dist"), { recursive: true, force: true });
mkdirSync(resolve(root, "dist", "esm"), { recursive: true });
mkdirSync(resolve(root, "dist", "cjs"), { recursive: true });

runTsc([
  "-p",
  "tsconfig.json",
  "--module",
  "ESNext",
  "--moduleResolution",
  "Bundler",
  "--outDir",
  "dist/esm"
]);

runTsc([
  "-p",
  "tsconfig.json",
  "--module",
  "CommonJS",
  "--moduleResolution",
  "Node",
  "--outDir",
  "dist/cjs"
]);

const cjsDir = resolve(root, "dist", "cjs");
for (const entry of readdirSync(cjsDir)) {
  const fullPath = join(cjsDir, entry);
  if (entry.endsWith(".js")) {
    const content = readFileSync(fullPath, "utf8").replace(
      /require\("(\.[^"]+)\.js"\)/g,
      'require("$1.cjs")'
    );
    const nextPath = join(cjsDir, entry.slice(0, -3) + ".cjs");
    writeFileSync(nextPath, content, "utf8");
    rmSync(fullPath);
  } else if (entry.endsWith(".d.ts")) {
    const content = readFileSync(fullPath, "utf8").replace(
      /from "(\.[^"]+)\.js"/g,
      'from "$1.cjs"'
    );
    const nextPath = join(cjsDir, entry.slice(0, -5) + ".d.cts");
    writeFileSync(nextPath, content, "utf8");
    rmSync(fullPath);
  }
}

const esmDir = resolve(root, "dist", "esm");
const jsBuffers = readdirSync(esmDir)
  .filter((f) => f.endsWith(".js"))
  .map((f) => readFileSync(join(esmDir, f)));
const combined = Buffer.concat(jsBuffers);
const gzipBytes = gzipSync(combined, { level: 9 }).length;
const brotliBytes = brotliCompressSync(combined).length;

console.log(
  `Built retrygate (ESM + CJS + types): raw=${combined.length}B gzip=${gzipBytes}B brotli=${brotliBytes}B`
);
