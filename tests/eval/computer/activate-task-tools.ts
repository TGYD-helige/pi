// Loaded only by the desktop evaluation CLI. Reused core/lazy profiles can
// defer tools even when Pi's --tools flag includes them in the registry.
export default function activateTaskTools(pi: {
  on(event: 'before_agent_start', handler: () => void): void;
  setActiveTools(names: string[]): void;
}) {
  const flag = process.argv.indexOf('--tools');
  const names = flag < 0 ? [] : (process.argv[flag + 1] ?? '').split(',');
  pi.on('before_agent_start', () => pi.setActiveTools(names));
}
