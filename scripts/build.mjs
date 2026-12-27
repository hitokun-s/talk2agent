// Bundles everything into one file so that installing the plugin needs no `npm install`.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  loader: { '.html': 'text', '.js': 'text' },
  // `ws` is CommonJS and calls require() for Node built-ins.
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module';\nconst require = __cr(import.meta.url);",
  },
  // The Discord libraries have native parts and are optional: they stay in node_modules.
  external: ['bufferutil', 'utf-8-validate', 'discord.js', '@discordjs/voice', '@discordjs/opus', 'opusscript'],
  legalComments: 'eof',
  plugins: [
    {
      // Only our own web assets are inlined as text; library .js files stay code.
      name: 'code-outside-web',
      setup(b) {
        b.onLoad({ filter: /node_modules.*\.js$/ }, async (a) => ({
          contents: await (await import('node:fs/promises')).readFile(a.path, 'utf8'),
          loader: 'js',
        }));
      },
    },
  ],
});
