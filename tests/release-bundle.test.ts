import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { getBackendBundleOptions, writeTieredAgents } from '../scripts/build-release.mjs';
import { resolveDirectorAgents, resolveDirectorSubagentTypes, resolvePlotPlannerConfig } from '../src/core/types.js';

it('packages every routed model without changing the agent prompts or permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-agent-tiers-'));
  try {
    const source = path.resolve('plugin', 'agents');
    fs.cpSync(source, dir, { recursive: true });
    writeTieredAgents(dir);
    const expected = new Set(fs.readdirSync(source));
    for (const directorSubagentType of ['story-writer', 'story-writer-enhanced'] as const) {
      const base = resolveDirectorSubagentTypes(directorSubagentType);
      for (const model of ['inherit', 'flash_lite', 'flash', 'pro'] as const) {
        const plotPlanner = resolvePlotPlannerConfig({ subagentModel: model });
        const routed = resolveDirectorAgents({ directorSubagentType, writerModel: model, plotPlanner }, model);
        for (const role of ['writerType', 'plannerType', 'analyzerType'] as const) {
          const name = routed[role];
          expect(name).toMatch(/^[a-z0-9-]+$/);
          expected.add(`${name}.md`);
          const original = fs.readFileSync(path.join(source, `${base[role]}.md`), 'utf8');
          expect(fs.readFileSync(path.join(dir, `${name}.md`), 'utf8')).toBe(
            original.replace(`name: ${base[role]}`, `name: ${name}`).replace('model: inherit', `model: ${model}`),
          );
        }
      }
    }
    expect(fs.readdirSync(dir).sort()).toEqual([...expected].sort());
    expect(fs.readFileSync(path.join(dir, 'story-director.md'))).toEqual(fs.readFileSync(path.join(source, 'story-director.md')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('self-contained backend bundle (no node_modules)', () => {
  it(
    'bundles EJS engine + QuickJS wasm and renders templates in a clean directory',
    async () => {
      const projectRoot = process.cwd();
      const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-ejs-pkg-test-'));
      try {
        const outAgy = path.join(outRoot, 'dist', 'agy');
        const entryPath = path.join(outRoot, 'smoke-entry.ts');
        const engineUrl = path.join(projectRoot, 'src', 'core', 'ejs-engine.ts').replaceAll('\\', '/');
        fs.writeFileSync(
          entryPath,
          [
            `import { initEjsSandbox, renderEjsTemplate, disposeEjsSandbox } from ${JSON.stringify(engineUrl)};`,
            'await initEjsSandbox();',
            "const vars = {};",
            "const out = renderEjsTemplate(\"<% setvar('mood', 'calm'); %><%= variables.mood %>|<%= getvar('mood') %>|<%= 1 + 2 %>\", { statData: {}, vars });",
            'console.log("EJS_RESULT=" + out);',
            'disposeEjsSandbox();',
          ].join('\n'),
          'utf8',
        );

        const esbuild = await import('esbuild');
        await esbuild.build({
          ...getBackendBundleOptions(projectRoot),
          entryPoints: [entryPath],
          outdir: outAgy,
          outbase: outRoot,
          entryNames: '[name]',
          logLevel: 'error',
        });

        fs.mkdirSync(path.join(outAgy, 'chunks'), { recursive: true });
        fs.copyFileSync(
          path.join(projectRoot, 'node_modules', '@jitl', 'quickjs-wasmfile-release-sync', 'dist', 'emscripten-module.wasm'),
          path.join(outAgy, 'chunks', 'emscripten-module.wasm'),
        );

        // Execute from an isolated temp directory (not under the project repo) so Node
        // cannot accidentally resolve any package from the repo's node_modules.
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-ejs-run-cwd-'));
        try {
          const env = { ...process.env };
          delete env.NODE_PATH;
          const run = spawnSync(process.execPath, [path.join(outAgy, 'smoke-entry.js')], {
            cwd,
            env,
            encoding: 'utf8',
            timeout: 60_000,
          });
          expect(run.status, `stderr: ${run.stderr}`).toBe(0);
          expect(run.stdout).toContain('EJS_RESULT=calm|calm|3');
        } finally {
          fs.rmSync(cwd, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(outRoot, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
