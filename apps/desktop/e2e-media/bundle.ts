import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';

/** The page bundle: the renderer modules as the app ships them, minus platform / i18n / log. */
export async function bundle(entry: string): Promise<string> {
  const stubs: Record<string, string> = {
    platform: 'export const platform = { kind: "web" };',
    i18n: 'export const t = (k) => k; export const plural = (k) => k; export const getLocale = () => "ru"; export const numberFormat = () => new Intl.NumberFormat("ru");',
    log: 'export const log = { info: console.info, warn: console.warn, error: console.error, debug: console.debug };',
  };
  const stub: Plugin = {
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /\/(platform|i18n|log)$/ }, (a) => {
        const name = /\/(platform|i18n|log)$/.exec(a.path)?.[1] ?? '';
        return { path: name, namespace: 'stub' };
      });
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path] ?? '', loader: 'js' }));
    },
  };
  const out = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    define: { 'import.meta.env': '{}' },
    plugins: [stub],
    logLevel: 'silent',
  });
  return out.outputFiles[0]?.text ?? '';
}
