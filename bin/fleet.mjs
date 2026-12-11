#!/usr/bin/env -S node --no-warnings
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectFleetInventory } from '../lib/adapters/index.mjs';
import { probeCdpStatus } from '../lib/cdp-chat-injector.mjs';
import { Cerebellum } from '../lib/cerebellum.mjs';
import {
  DEFAULT_BRIDGE_PORT,
  controlGeminiWebBridge,
  ensureBridgeToken,
  probeGeminiWebBridge,
  resolveGeminiWebDirs
} from '../lib/gemini-web-bridge.mjs';
import { MemoryNest } from '../lib/memory-nest.mjs';
import { renderDocument } from '../lib/multimodal-engine.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import {
  getAgyPowertoolsModStatus,
  installAgyPowertoolsMod,
  uninstallAgyPowertoolsMod
} from '../lib/powertools-companion.mjs';
import { ensureInitializedSettings } from '../lib/settings.mjs';
import { startStandaloneServer } from '../sidecars/console/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function parseFlags(args) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

async function main() {
  const [cmd = 'status', ...rest] = process.argv.slice(2);
  const { flags, pos } = parseFlags(rest);
  const paths = resolveFleetPaths(process.env);
  const settings = ensureInitializedSettings(paths);

  if (cmd === 'status' || cmd === 'models') {
    const cerebellum = new Cerebellum(paths);
    try {
      const [inventory, cdpStatus] = await Promise.all([
        collectFleetInventory({ settings, paths, force: Boolean(flags.refresh) }),
        probeCdpStatus({ settings, home: paths.home }).catch(() => null)
      ]);
      console.log(
        JSON.stringify(
          {
            ok: true,
            version: '1.2.0',
            paths,
            inventory,
            roleRoutes: settings.roleRoutes,
            mixPolicy: settings.mixPolicy,
            modelHealth: cerebellum.db.getModelHealthMap(),
            powertoolsMod: getAgyPowertoolsModStatus({ homeDir: paths.home }),
            cdpStatus
          },
          null,
          2
        )
      );
    } finally {
      cerebellum.close();
    }
    return;
  }

  if (cmd === 'dispatch') {
    const cerebellum = new Cerebellum(paths);
    try {
      const res = await cerebellum.dispatchTask({
        role: flags.role || 'scaffold',
        target: flags.target || '',
        prompt: flags.prompt || pos.join(' '),
        cwd: resolve(flags.cwd || process.cwd()),
        verifyCmd: flags.verify || '',
        permission: flags.permission || 'workspace-write',
        isolation: flags.isolation || 'shared',
        reviewBeforeMerge: Boolean(flags['review-before-merge']),
        mergeStrategy: flags['merge-strategy'] || ''
      });
      console.log(JSON.stringify(res, null, 2));
      process.exitCode = res.ok ? 0 : 1;
    } finally {
      cerebellum.close();
    }
    return;
  }

  if (cmd === 'review') {
    const cerebellum = new Cerebellum(paths);
    try {
      const targets = flags.targets
        ? String(flags.targets)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const res = await cerebellum.parallelReview({
        prompt: flags.prompt || pos.join(' '),
        targets,
        quorum: flags.quorum ? parseInt(flags.quorum, 10) : 0,
        effort: flags.effort || '',
        includeReasoning: Boolean(flags.reasoning)
      });
      console.log(JSON.stringify(res, null, 2));
      process.exitCode = res.ok ? 0 : 1;
    } finally {
      cerebellum.close();
    }
    return;
  }

  if (cmd === 'health') {
    const cerebellum = new Cerebellum(paths);
    try {
      if (flags.reset) {
        const target = typeof flags.reset === 'string' ? flags.reset : '';
        console.log(JSON.stringify(cerebellum.db.resetModelHealth(target), null, 2));
      } else {
        console.log(JSON.stringify({ ok: true, modelHealth: cerebellum.db.getModelHealthMap() }, null, 2));
      }
    } finally {
      cerebellum.close();
    }
    return;
  }

  if (cmd === 'companion') {
    const sub = pos[0] || 'status';
    if (sub === 'install') {
      console.log(JSON.stringify(installAgyPowertoolsMod({ fleetRoot: PLUGIN_ROOT, homeDir: paths.home }), null, 2));
    } else if (sub === 'uninstall') {
      console.log(JSON.stringify(uninstallAgyPowertoolsMod({ homeDir: paths.home }), null, 2));
    } else {
      console.log(JSON.stringify(getAgyPowertoolsModStatus({ homeDir: paths.home }), null, 2));
    }
    return;
  }

  if (cmd === 'dag') {
    const specPath = flags.file || pos[0];
    if (!specPath) {
      console.error('Usage: fleet dag --file <dag.json>');
      process.exitCode = 2;
      return;
    }
    const spec = JSON.parse(readFileSync(resolve(specPath), 'utf8'));
    const cerebellum = new Cerebellum(paths);
    try {
      const res = await cerebellum.runDag(spec);
      console.log(JSON.stringify(res, null, 2));
      process.exitCode = res.ok ? 0 : 1;
    } finally {
      cerebellum.close();
    }
    return;
  }

  if (cmd === 'memory') {
    const sub = pos[0] || 'sync';
    const mem = new MemoryNest(paths, settings);
    mem.ensureInitialized();
    if (sub === 'sync') {
      console.log(JSON.stringify(await mem.syncMemory({ pullOnly: Boolean(flags['pull-only']) }), null, 2));
    } else if (sub === 'search') {
      console.log(JSON.stringify(mem.searchMemory(flags.query || pos.slice(1).join(' ')), null, 2));
    } else if (sub === 'check') {
      console.log(JSON.stringify(mem.checkMemoryLayout(), null, 2));
    } else if (sub === 'resident') {
      console.log(JSON.stringify(mem.loadResidentBundle(), null, 2));
    } else {
      console.error('Usage: fleet memory <sync|search|check|resident>');
      process.exitCode = 2;
    }
    return;
  }

  if (cmd === 'doc') {
    const res = await renderDocument({
      inputPath: flags.input || pos[0] || '',
      outDocx: flags.docx || pos[1] || 'output.docx',
      outPdf: flags.pdf || '',
      title: flags.title || '',
      subtitle: flags.subtitle || '',
      baseDir: flags['base-dir'] || process.cwd(),
      settings
    });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'gweb') {
    const sub = String(pos[0] || 'status').toLowerCase();
    const actionMap = {
      status: 'status',
      start: 'start',
      stop: 'stop',
      show: 'show_browser',
      hide: 'hide_browser',
      'new-chat': 'new_chat',
      reload: 'reload_extension'
    };

    if (sub === 'agy-env') {
      const probe = await probeGeminiWebBridge({ paths, settings });
      const port = Number(probe.port) || Number(settings?.providers?.gemini_web?.port) || DEFAULT_BRIDGE_PORT;
      const baseUrl = `http://127.0.0.1:${port}`;
      const token =
        String(settings?.providers?.gemini_web?.token || '').trim() ||
        ensureBridgeToken(resolveGeminiWebDirs(paths));
      const powershell = [
        `$env:GOOGLE_GEMINI_BASE_URL = "${baseUrl}"`,
        `$env:GEMINI_API_KEY = "${token}"`
      ].join('\n');
      const bash = [
        `export GOOGLE_GEMINI_BASE_URL="${baseUrl}"`,
        `export GEMINI_API_KEY="${token}"`
      ].join('\n');
      console.log(
        JSON.stringify(
          {
            ok: true,
            baseUrl,
            port,
            running: probe.running,
            source: probe.source,
            extensionConnected: probe.extensionConnected,
            powershell,
            bash
          },
          null,
          2
        )
      );
      return;
    }

    const action = actionMap[sub];
    if (!action) {
      console.error(
        'Usage: fleet gweb [status|start|stop|show|hide|new-chat|reload|agy-env] [--no-browser] [--hidden] [--stop-browser]'
      );
      process.exitCode = 2;
      return;
    }

    const payload =
      action === 'start'
        ? { launchBrowser: !flags['no-browser'], hidden: Boolean(flags.hidden) }
        : action === 'stop'
          ? { stopBrowser: Boolean(flags['stop-browser']) }
          : {};

    const res = await controlGeminiWebBridge({ paths, settings, action, payload });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'ui') {
    const port = parseInt(flags.port || '47890', 10);
    const srv = await startStandaloneServer({ port, env: process.env });
    console.log(`Fleet standalone console listening at ${srv.url}`);
    return;
  }

  console.log(`Fleet CLI v1.2.0
Usage:
  fleet status [--refresh]
  fleet dispatch --role <role> --cwd <dir> --prompt <text> [--target <provider::model>] [--verify <cmd>] [--review-before-merge]
  fleet review --prompt <text> [--targets <t1,t2,t3>] [--quorum 2]
  fleet health [--reset [target]]
  fleet companion <status|install|uninstall>
  fleet dag --file <dag.json>
  fleet memory <sync|search|check|resident>
  fleet doc --input <file.md> --docx <out.docx> [--pdf <out.pdf>] [--title <title>]
  fleet gweb <status|start|stop|show|hide|new-chat|reload|agy-env> [--no-browser] [--hidden] [--stop-browser]
  fleet ui [--port 47890]`);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
