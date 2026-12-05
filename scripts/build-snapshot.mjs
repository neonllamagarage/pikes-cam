import fs from 'node:fs';

const FILES = [
  'AGENTS.md',
  'public/manifest.json',
  'public/sw.js',
  'public/index.html',
  'wrangler.toml',
  'worker/index.js',
  '.github/workflows/sync-drive-snapshot.yml'
];

let out = `// ==========================================\n`;
out += `// UNIVERSAL MANIFEST: LlamaCam\n`;
out += `// EXPORT DATE: ${new Date().toISOString()}\n`;
out += `// ==========================================\n\n`;

for (const rel of FILES) {
  if (fs.existsSync(rel)) {
    out += `// --- FILE: ${rel} ---\n`;
    out += fs.readFileSync(rel, 'utf8') + '\n\n';
  }
}
out += `// END OF CODEBASE SECURE LINE\n`;
fs.writeFileSync('LLAMACAM_SNAPSHOT.txt', out, 'utf8');
console.log('Built LLAMACAM_SNAPSHOT.txt');
