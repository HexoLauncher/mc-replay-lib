import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve('.');
const cli = resolve(root, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs');
const input = resolve(root, 'src', 'lib', 'styles', 'theme.css');
const output = resolve(root, 'dist-lib', 'styles.css');

execFileSync(process.execPath, [cli, '-i', input, '-o', output], {
  cwd: root,
  stdio: 'inherit',
});

let css = await readFile(output, 'utf8');

// Scope any Tailwind-emitted :root/:host theme block or universal fallback to .mcr-editor
css = css.replace(/:root,\s*:host\s*\{/g, '.mcr-editor {');
css = css.replace(
  /(\*, ::before, ::after, ::backdrop\s*\{)/g,
  '.mcr-editor, .mcr-editor *, .mcr-editor ::before, .mcr-editor ::after, .mcr-editor ::backdrop {',
);

await writeFile(output, css, 'utf8');

// Point packaged ReplayEditor.svelte at the compiled dist-lib/styles.css
const packagedEditor = resolve(root, 'dist-lib', 'components', 'ReplayEditor.svelte');
const editorSource = await readFile(packagedEditor, 'utf8');
await writeFile(
  packagedEditor,
  editorSource.replace("import '../styles/theme.css';", "import '../styles.css';"),
  'utf8',
);

await rm(resolve(root, 'dist-lib', 'styles'), { recursive: true, force: true });
console.log('Built scoped dist-lib/styles.css');
