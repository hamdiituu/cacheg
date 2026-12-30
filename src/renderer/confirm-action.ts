export function confirmAction(message: string): Promise<boolean> {
  return window.cacheg.window.confirm(message);
}
