// Download the official OpenCV.js build into public/vendor/ and verify its checksum.
// docs.opencv.org sends no CORS headers, so the app must serve the file itself.
// Runs before `npm run dev` and `npm run build`; does nothing if the file is already there.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "4.12.0";
const URL = `https://docs.opencv.org/${VERSION}/opencv.js`;
const SHA256 = "c7d6967284acc7eb50897eeb4186690444396bbe834aeb7caf7a565285976829";
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "vendor", `opencv-${VERSION}.js`);

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

if (existsSync(out) && sha(readFileSync(out)) === SHA256) process.exit(0);
console.log(`Downloading ${URL} ...`);
const res = await fetch(URL);
if (!res.ok) throw new Error(`${URL}: HTTP ${res.status}`);
const buf = Buffer.from(await res.arrayBuffer());
const got = sha(buf);
if (got !== SHA256) throw new Error(`Checksum mismatch for ${URL}: got ${got}, expected ${SHA256}`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, buf);
console.log(`Saved ${out} (${(buf.length / 1e6).toFixed(1)} MB)`);
