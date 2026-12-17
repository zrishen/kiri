/**
 * 决定 GUI 启动后是否显示主窗口。
 * 默认显示；开机自启/后台启动通过 --hidden 静默驻留托盘，--show 可强制显示。
 */
export function shouldShowMainWindowOnStartup(argv: string[]): boolean {
  if (argv.includes('--show')) return true;
  return !argv.includes('--hidden');
}
