#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { findSourceMaps, uploadSourceMaps } from './sourcemaps.ts';

const HELP = `moooni-cli — Moooni command line

Usage:
  moooni-cli sourcemaps upload <dir> --release <version> [options]

Options:
  --release <v>       Release the maps belong to (must match the SDK's \`release\`)   [required]
  --url-prefix <p>    URL prefix of the deployed files in <dir> (default "~/", e.g. "~/assets")
  --project <id>      Project id                                    (env MOOONI_PROJECT)
  --url <url>         Moooni base URL                               (env MOOONI_URL)
  --api-key <key>     Admin API key (mk_adm_…)                      (env MOOONI_API_KEY)
  --delete-after      Delete each .map after a successful upload (so it is not deployed publicly)
  --dry-run           List what would be uploaded
`;

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, out = console): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      release: { type: 'string' },
      'url-prefix': { type: 'string', default: '~/' },
      project: { type: 'string' },
      url: { type: 'string' },
      'api-key': { type: 'string' },
      'delete-after': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [group, command, dir] = positionals;
  if (values.help || group !== 'sourcemaps' || command !== 'upload' || !dir) {
    out.log(HELP);
    return values.help ? 0 : 2;
  }
  const endpoint = values.url ?? env.MOOONI_URL;
  const apiKey = values['api-key'] ?? env.MOOONI_API_KEY;
  const projectId = values.project ?? env.MOOONI_PROJECT;
  const missing = [!values.release && '--release', !endpoint && '--url', !apiKey && '--api-key', !projectId && '--project'].filter(Boolean);
  if (missing.length) {
    out.error(`Missing ${missing.join(', ')}\n\n${HELP}`);
    return 2;
  }
  const maps = await findSourceMaps(dir, values['url-prefix']!);
  if (maps.length === 0) {
    out.error(`No .map files found in ${dir}`);
    return 1;
  }
  if (values['dry-run']) {
    for (const m of maps) out.log(`${m.name}  ←  ${m.path}`);
    return 0;
  }
  const r = await uploadSourceMaps({
    endpoint: endpoint!,
    apiKey: apiKey!,
    projectId: projectId!,
    release: values.release!,
    maps,
    deleteAfter: values['delete-after'],
    log: (l) => out.log(l),
  });
  out.log(`${r.uploaded} uploaded, ${r.failed.length} failed (release ${values.release})`);
  return r.failed.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/moooni-cli')) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
